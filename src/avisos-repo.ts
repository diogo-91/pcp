import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { inTransaction } from "./db";

export type CampoAviso = "prazo" | "status";
export type SituacaoAviso = "na_fila" | "segurado" | "enviado" | "descartado" | "falhou";

/** As mudanças ainda não tratadas de um campo de um pedido, já resumidas: de onde saiu e onde parou. */
export interface Mudanca {
  nomusId: number;
  numero: number;
  campo: CampoAviso;
  valorAntigo: string | null;
  valorNovo: string | null;
  primeiraProgramacao: boolean;
  /** Hora da última mudança. */
  em: string;
  ultimoEventoId: number;
}

export interface Aviso {
  id: number;
  nomusId: number;
  numero: number;
  campo: CampoAviso;
  valorAntigo: string | null;
  valorNovo: string | null;
  alteradoEm: string;
  situacao: SituacaoAviso;
  motivo: string | null;
  detalhe: string | null;
  /** Identifica o envio no CRM: repetir a mesma chave não manda duas vezes. */
  chave: string;
  /** Primeira tentativa que o CRM pode ter recebido. Vazio = com certeza ainda não foi enviado. */
  tentativaEm: string | null;
}

type Linha = Record<string, unknown>;

const paraAviso = (l: Linha): Aviso => ({
  id: l.id as number,
  nomusId: l.nomus_id as number,
  numero: l.numero as number,
  campo: l.campo as CampoAviso,
  valorAntigo: (l.valor_antigo as string | null) ?? null,
  valorNovo: (l.valor_novo as string | null) ?? null,
  alteradoEm: l.alterado_em as string,
  situacao: l.situacao as SituacaoAviso,
  motivo: (l.motivo as string | null) ?? null,
  detalhe: (l.detalhe as string | null) ?? null,
  chave: l.chave as string,
  tentativaEm: (l.tentativa_em as string | null) ?? null,
});

/** Acesso a pedido_evento (gravado pelos gatilhos do banco), pedido_aviso e aviso_estado. */
export class AvisosRepo {
  constructor(private readonly db: DatabaseSync) {}

  transacao<T>(fn: () => T): T {
    return inTransaction(this.db, fn);
  }

  /** Mudanças sem novidade desde `ate`: quem mexeu de novo depois disso continua esperando. */
  mudancasAssentadas(ate: string): Mudanca[] {
    const grupos = this.db
      .prepare(
        `SELECT nomus_id, campo, MIN(id) AS primeiro, MAX(id) AS ultimo, MAX(em) AS em, MAX(primeira_programacao) AS primeira
           FROM pedido_evento WHERE aviso_id IS NULL GROUP BY nomus_id, campo HAVING MAX(em) <= ? ORDER BY MAX(id)`
      )
      .all(ate) as Linha[];
    const evento = this.db.prepare("SELECT numero, valor_antigo, valor_novo FROM pedido_evento WHERE id = ?");
    return grupos.map((g) => {
      const fim = evento.get(g.ultimo as number) as Linha;
      return {
        nomusId: g.nomus_id as number,
        numero: fim.numero as number,
        campo: g.campo as CampoAviso,
        valorAntigo: ((evento.get(g.primeiro as number) as Linha).valor_antigo as string | null) ?? null,
        valorNovo: (fim.valor_novo as string | null) ?? null,
        primeiraProgramacao: g.primeira === 1,
        em: g.em as string,
        ultimoEventoId: g.ultimo as number,
      };
    });
  }

  temMudancaPendente(nomusId: number, campo: CampoAviso): boolean {
    return this.db.prepare("SELECT 1 FROM pedido_evento WHERE aviso_id IS NULL AND nomus_id = ? AND campo = ? LIMIT 1").get(nomusId, campo) !== undefined;
  }

  /** Quantos pedidos tiveram, entre `de` e `ate`, uma mudança desse campo que interessa ao cliente. */
  pedidosAlterados(campo: CampoAviso, de: string, ate: string, statusAvisados: readonly string[]): number {
    const interessa =
      campo === "prazo"
        ? "primeira_programacao = 0 AND valor_antigo IS NOT NULL AND valor_novo IS NOT NULL"
        : `valor_novo IN (${statusAvisados.map(() => "?").join(", ")})`;
    const r = this.db
      .prepare(`SELECT COUNT(DISTINCT nomus_id) AS n FROM pedido_evento WHERE campo = ? AND em BETWEEN ? AND ? AND ${interessa}`)
      .get(campo, de, ate, ...(campo === "status" ? statusAvisados : [])) as { n: number };
    return r.n;
  }

  /** Registra o destino da mudança e dá baixa nos eventos dela. */
  criar(m: Mudanca, valorAntigo: string | null, situacao: SituacaoAviso, motivo: string | null, agora: string): void {
    const r = this.db
      .prepare(
        `INSERT INTO pedido_aviso (nomus_id, numero, campo, valor_antigo, valor_novo, alterado_em, situacao, motivo, chave, criado_em, atualizado_em)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(m.nomusId, m.numero, m.campo, valorAntigo, m.valorNovo, m.em, situacao, motivo, randomUUID(), agora, agora);
    this.db
      .prepare("UPDATE pedido_evento SET aviso_id = ? WHERE aviso_id IS NULL AND nomus_id = ? AND campo = ? AND id <= ?")
      .run(Number(r.lastInsertRowid), m.nomusId, m.campo, m.ultimoEventoId);
  }

  /** Aviso deste campo do pedido que ainda não saiu (na fila ou segurado). */
  emEspera(nomusId: number, campo: CampoAviso): Aviso | null {
    const l = this.db
      .prepare("SELECT * FROM pedido_aviso WHERE nomus_id = ? AND campo = ? AND situacao IN ('na_fila', 'segurado') ORDER BY id DESC LIMIT 1")
      .get(nomusId, campo) as Linha | undefined;
    return l ? paraAviso(l) : null;
  }

  /** Último valor desse campo que o cliente recebeu. undefined = nunca recebeu nenhum. */
  ultimoComunicado(nomusId: number, campo: CampoAviso): string | null | undefined {
    const l = this.db
      .prepare("SELECT valor_novo FROM pedido_aviso WHERE nomus_id = ? AND campo = ? AND situacao = 'enviado' ORDER BY id DESC LIMIT 1")
      .get(nomusId, campo) as Linha | undefined;
    return l ? (l.valor_novo as string | null) : undefined;
  }

  jaComunicado(nomusId: number, campo: CampoAviso, valor: string | null): boolean {
    return (
      this.db.prepare("SELECT 1 FROM pedido_aviso WHERE nomus_id = ? AND campo = ? AND valor_novo IS ? AND situacao = 'enviado' LIMIT 1").get(nomusId, campo, valor) !== undefined
    );
  }

  naSituacao(situacoes: SituacaoAviso[], limite: number): Aviso[] {
    return (
      this.db
        .prepare(`SELECT * FROM pedido_aviso WHERE situacao IN (${situacoes.map(() => "?").join(", ")}) ORDER BY alterado_em, id LIMIT ?`)
        .all(...situacoes, limite) as Linha[]
    ).map(paraAviso);
  }

  mudar(id: number, situacao: SituacaoAviso, motivo: string | null, agora: string, detalhe: string | null = null): void {
    this.db.prepare("UPDATE pedido_aviso SET situacao = ?, motivo = ?, detalhe = ?, atualizado_em = ? WHERE id = ?").run(situacao, motivo, detalhe, agora, id);
  }

  marcarTentativa(id: number, em: string | null): void {
    this.db.prepare("UPDATE pedido_aviso SET tentativa_em = ? WHERE id = ?").run(em, id);
  }

  marcarEnviado(id: number, mensagemCrm: string, agora: string): void {
    this.db.prepare("UPDATE pedido_aviso SET situacao = 'enviado', motivo = NULL, detalhe = NULL, crm_mensagem = ?, atualizado_em = ? WHERE id = ?").run(mensagemCrm, agora, id);
  }

  /** Decisão da equipe sobre avisos segurados. Os que já não estão segurados são ignorados. Devolve quantos mudaram. */
  decidirSegurados(ids: number[], situacao: "na_fila" | "descartado", motivo: string | null, agora: string): number {
    const mudar = this.db.prepare("UPDATE pedido_aviso SET situacao = ?, motivo = ?, atualizado_em = ? WHERE id = ? AND situacao = 'segurado'");
    return this.transacao(() => ids.reduce((n, id) => n + Number(mudar.run(situacao, motivo, agora, id).changes), 0));
  }

  contagem(): Record<SituacaoAviso, number> {
    const total: Record<SituacaoAviso, number> = { na_fila: 0, segurado: 0, enviado: 0, descartado: 0, falhou: 0 };
    for (const l of this.db.prepare("SELECT situacao, COUNT(*) AS n FROM pedido_aviso GROUP BY situacao").all() as Linha[]) {
      total[l.situacao as SituacaoAviso] = l.n as number;
    }
    return total;
  }

  /** Para a tela: todos os segurados e os mais recentes dos demais, com o nome do cliente. */
  listar(limite: number): Array<Aviso & { clienteNome: string; atualizadoEm: string }> {
    return (
      this.db
        .prepare(
          `SELECT a.*, p.cliente_nome FROM pedido_aviso a LEFT JOIN pedidos p ON p.nomus_id = a.nomus_id
            WHERE a.situacao = 'segurado' OR a.id IN (SELECT id FROM pedido_aviso ORDER BY id DESC LIMIT ?)
            ORDER BY a.situacao = 'segurado' DESC, a.id DESC`
        )
        .all(limite) as Linha[]
    ).map((l) => ({ ...paraAviso(l), clienteNome: (l.cliente_nome as string | null) ?? "", atualizadoEm: l.atualizado_em as string }));
  }

  /** Desde quando o envio está ligado; ligar de novo depois de desligado recomeça a contar. null = desligado. */
  envioLigadoDesde(ligado: boolean, agora: string): string | null {
    if (!ligado) {
      this.db.prepare("DELETE FROM aviso_estado WHERE chave = 'envio_ligado_desde'").run();
      return null;
    }
    this.db.prepare("INSERT OR IGNORE INTO aviso_estado (chave, valor) VALUES ('envio_ligado_desde', ?)").run(agora);
    return (this.db.prepare("SELECT valor FROM aviso_estado WHERE chave = 'envio_ligado_desde'").get() as { valor: string }).valor;
  }
}
