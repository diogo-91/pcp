import { STATUS_PCP, STATUS_PCP_FINAIS, FUSO_HORARIO } from "./constants";
import { ErroCrm, telefoneInternacional, type CrmMensagens } from "./avisos-crm";
import type { Aviso, AvisosRepo, CampoAviso, Mudanca, SituacaoAviso } from "./avisos-repo";
import { hojeEmSaoPaulo, somarDias } from "./prazo";
import { somarDiasUteis } from "./programacao-pcp";
import { isoParaBr } from "./publico";
import type { PcpRepository } from "./repository";
import type { Logger } from "./sync";

/**
 * Aviso ao cliente quando o prazo de entrega ou o status do pedido muda.
 *
 * O banco dispara o evento (avisos-schema.ts). Aqui, a cada minuto: a mudança que ficou parada por ESPERA_MS vira um
 * aviso, as travas decidem se ele pode ir ao cliente, e o que pode é enviado pelo CRM em horário comercial. Com o envio
 * desligado (o padrão) tudo é registrado do mesmo jeito, mas nada sai, nem depois de ligar.
 */

/** Tempo para corrigir um clique errado: conta da última mudança, e só o valor final interessa. */
export const ESPERA_MS = 30 * 60_000;
/** Mais pedidos que isto mudando juntos é reprogramação ou engano em massa: a equipe libera antes. */
export const LIMITE_DE_UMA_VEZ = 10;
/** "Juntos" = até 10 minutos antes ou depois, o intervalo entre duas leituras da fábrica e da Programação PCP. */
const JANELA_JUNTOS_MS = 10 * 60_000;
/** Aviso que não saiu neste prazo já não interessa ao cliente. */
const VALIDADE_MS = 5 * 24 * 60 * 60_000;
/** O CRM lembra da chave de um envio por 24 h; depois disso, repetir poderia mandar duas vezes. */
const CHAVE_VALE_MS = 23 * 60 * 60_000;
const HORA_INICIO = 8;
const HORA_FIM = 18;
const MAXIMO_POR_RODADA = 20;

const TEXTO_DO_STATUS: Record<string, string> = {
  "EM PRODUÇÃO": "entrou em produção",
  "EXPEDIÇÃO": "ficou pronto e está na expedição",
  "ROTA DE ENTREGA": "saiu para entrega",
};
/** ENCERRADO fica de fora de propósito: também é usado quando a Nomus registra devolução. */
export const STATUS_AVISADOS = Object.keys(TEXTO_DO_STATUS);

export const MOTIVOS: Record<string, string> = {
  envio_desligado: "O envio estava desligado",
  desfeito: "Voltou ao valor anterior",
  superado: "Mudou de novo antes de enviar",
  repetido: "O cliente já recebeu este aviso",
  status_sem_aviso: "Este status não é avisado ao cliente",
  voltou: "O status voltou para uma etapa anterior",
  sem_prazo: "O pedido ficou sem prazo",
  primeiro_prazo: "É o primeiro prazo do pedido",
  primeira_programacao: "É a primeira programação do pedido",
  prazo_passado: "O prazo novo já passou",
  pedido_finalizado: "O pedido já foi encerrado ou cancelado",
  sem_telefone: "Pedido sem telefone válido",
  vencido: "Ficou parado por mais de 5 dias",
  muitos_de_uma_vez: `Mais de ${LIMITE_DE_UMA_VEZ} pedidos mudaram juntos: a equipe precisa liberar`,
  descartado_pela_equipe: "A equipe decidiu não enviar",
  recusado: "O CRM recusou a mensagem",
  sem_confirmacao: "Não deu para confirmar se o CRM enviou",
};

export function textoDoAviso(a: { numero: number; campo: CampoAviso; valorNovo: string | null }): string | null {
  const inicio = "Olá! Aqui é da Gferro.";
  if (a.campo === "prazo") return a.valorNovo ? `${inicio} O prazo de entrega do seu pedido ${a.numero} mudou para ${isoParaBr(a.valorNovo)}.` : null;
  const situacao = TEXTO_DO_STATUS[a.valorNovo ?? ""];
  return situacao ? `${inicio} Seu pedido ${a.numero} ${situacao}.` : null;
}

/** Dia útil, das 8h às 18h de São Paulo. */
export function dentroDoHorario(agora: Date, feriados: ReadonlySet<string> = new Set()): boolean {
  const hoje = hojeEmSaoPaulo(agora);
  if (somarDiasUteis(somarDias(hoje, -1) as string, 1, feriados) !== hoje) return false;
  const hora = Number(new Intl.DateTimeFormat("en-GB", { timeZone: FUSO_HORARIO, hour: "2-digit", hourCycle: "h23" }).format(agora));
  return hora >= HORA_INICIO && hora < HORA_FIM;
}

export interface AvisosOptions {
  /** AVISOS_ATIVO=true. */
  ativo: boolean;
  /** A tela do PCP pede código de acesso (ACCESS_TOKEN). Sem isso, um estranho mudaria um status e dispararia mensagens. */
  protegido: boolean;
  pausaEntreEnviosMs?: number;
  agora?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  log?: Logger;
}

type Destino = { situacao: SituacaoAviso; motivo: string | null };
const descartar = (motivo: string): Destino => ({ situacao: "descartado", motivo });

export class AvisosService {
  private emAndamento: Promise<void> | null = null;
  private esperarAte = 0;
  private erro: string | null = null;
  private ultimaRodada: string | null = null;

  constructor(
    private readonly repo: PcpRepository,
    private readonly avisos: AvisosRepo,
    private readonly crm: CrmMensagens,
    private readonly opcoes: AvisosOptions
  ) {}

  /** null = ligado. */
  porQueDesligado(): string | null {
    if (!this.opcoes.ativo) return "AVISOS_ATIVO não está ligado.";
    if (!this.crm.configurado()) return "Faltam CRM_URL e CRM_TOKEN.";
    if (!this.opcoes.protegido) return "O PCP está sem senha: defina ACCESS_TOKEN antes de ligar os avisos.";
    return null;
  }

  status() {
    const desligado = this.porQueDesligado();
    return {
      ligado: desligado === null,
      porQueDesligado: desligado,
      dentroDoHorario: dentroDoHorario(this.agora(), this.repo.datasDeFeriado()),
      ultimaRodada: this.ultimaRodada,
      erro: this.erro,
      contagem: this.avisos.contagem(),
    };
  }

  listar(limite = 100) {
    return this.avisos.listar(limite).map(({ chave: _chave, tentativaEm: _tentativa, ...a }) => ({
      ...a,
      motivoTexto: a.motivo ? (MOTIVOS[a.motivo] ?? a.motivo) : null,
      mensagem: textoDoAviso(a),
    }));
  }

  /** A liberação só devolve à fila: na hora de enviar, prazo, status e horário são conferidos de novo. */
  liberar(ids: number[]): number {
    return this.avisos.decidirSegurados(ids, "na_fila", null, this.agora().toISOString());
  }

  naoEnviar(ids: number[]): number {
    return this.avisos.decidirSegurados(ids, "descartado", "descartado_pela_equipe", this.agora().toISOString());
  }

  /** Uma rodada por vez. Nunca lança: o problema fica em `status()` e a próxima rodada tenta de novo. */
  executar(): Promise<void> {
    this.emAndamento ??= this.rodada()
      .catch((erro) => {
        this.erro = (erro instanceof Error ? erro.message : String(erro)).slice(0, 300);
        this.opcoes.log?.warn(`Rodada interrompida: ${this.erro}`);
      })
      .finally(() => {
        this.emAndamento = null;
      });
    return this.emAndamento;
  }

  private agora(): Date {
    return this.opcoes.agora?.() ?? new Date();
  }

  private async rodada(): Promise<void> {
    const agora = this.agora();
    const iso = agora.toISOString();
    const ligado = this.porQueDesligado() === null;
    this.ultimaRodada = iso;

    this.avisos.transacao(() => {
      const ligadoDesde = this.avisos.envioLigadoDesde(ligado, iso);
      this.limparFila(ligado, agora);
      for (const m of this.avisos.mudancasAssentadas(new Date(agora.getTime() - ESPERA_MS).toISOString())) this.registrar(m, ligadoDesde, agora);
    });

    if (!ligado) {
      this.erro = null;
      return;
    }
    if (agora.getTime() < this.esperarAte || !dentroDoHorario(agora, this.repo.datasDeFeriado())) return;
    await this.enviarFila();
  }

  /** Quem ficou parado demais, ou estava na fila quando o envio foi desligado, não sai mais. */
  private limparFila(ligado: boolean, agora: Date): void {
    const limite = new Date(agora.getTime() - VALIDADE_MS).toISOString();
    for (const a of this.avisos.naSituacao(["na_fila", "segurado"], 10_000)) {
      if (!ligado) this.avisos.mudar(a.id, "descartado", "envio_desligado", agora.toISOString());
      else if (a.alteradoEm < limite) this.avisos.mudar(a.id, "descartado", "vencido", agora.toISOString());
    }
  }

  private registrar(m: Mudanca, ligadoDesde: string | null, agora: Date): void {
    const espera = this.avisos.emEspera(m.nomusId, m.campo);
    let antigo = m.valorAntigo;
    if (espera) {
      this.avisos.mudar(espera.id, "descartado", "superado", agora.toISOString());
      // O cliente não soube daquele valor: para ele, a mudança começa no valor de antes. Se o CRM pode ter enviado, soube.
      if (!espera.tentativaEm) antigo = espera.valorAntigo;
    }
    const { situacao, motivo } = this.destino(m, antigo, ligadoDesde, agora);
    this.avisos.criar(m, antigo, situacao, motivo, agora.toISOString());
  }

  /** As travas, na ordem em que explicam melhor por que o cliente não recebeu. */
  private destino(m: Mudanca, antigo: string | null, ligadoDesde: string | null, agora: Date): Destino {
    if (antigo === m.valorNovo) return descartar("desfeito");
    const pedido = this.repo.buscar(m.nomusId);
    if (!pedido) return descartar("pedido_finalizado");

    if (m.campo === "status") {
      if (!STATUS_AVISADOS.includes(m.valorNovo ?? "")) return descartar("status_sem_aviso");
      if (etapa(m.valorNovo) <= etapa(antigo)) return descartar("voltou");
      if (this.avisos.jaComunicado(m.nomusId, "status", m.valorNovo)) return descartar("repetido");
    } else {
      const comunicado = this.avisos.ultimoComunicado(m.nomusId, "prazo");
      if (!m.valorNovo) return descartar("sem_prazo");
      if (STATUS_PCP_FINAIS.includes(pedido.statusPcp)) return descartar("pedido_finalizado");
      if (comunicado === m.valorNovo) return descartar("repetido");
      if (comunicado === undefined && !antigo) return descartar("primeiro_prazo");
      if (comunicado === undefined && m.primeiraProgramacao) return descartar("primeira_programacao");
      if (m.valorNovo < hojeEmSaoPaulo(agora)) return descartar("prazo_passado");
    }

    if (!telefoneInternacional(pedido.telefone)) return descartar("sem_telefone");
    if (!ligadoDesde || m.em < ligadoDesde) return descartar("envio_desligado");

    const quando = new Date(m.em).getTime();
    const juntos = this.avisos.pedidosAlterados(
      m.campo,
      new Date(quando - JANELA_JUNTOS_MS).toISOString(),
      new Date(quando + JANELA_JUNTOS_MS).toISOString(),
      STATUS_AVISADOS
    );
    return juntos > LIMITE_DE_UMA_VEZ ? { situacao: "segurado", motivo: "muitos_de_uma_vez" } : { situacao: "na_fila", motivo: null };
  }

  private async enviarFila(): Promise<void> {
    let enviados = 0;
    for (const a of this.avisos.naSituacao(["na_fila"], MAXIMO_POR_RODADA)) {
      // O valor pode ter mudado enquanto o aviso esperava (à noite, por exemplo): a mudança nova decide.
      if (this.avisos.temMudancaPendente(a.nomusId, a.campo)) continue;
      const pronto = this.conferir(a);
      if (!pronto) continue;
      if (enviados > 0) await (this.opcoes.sleep ?? dormir)(this.opcoes.pausaEntreEnviosMs ?? 5_000);
      if (!(await this.enviar(a, pronto))) return;
      enviados++;
    }
    this.erro = null;
    if (enviados > 0) this.opcoes.log?.info(`${enviados} aviso(s) enviado(s) pelo CRM.`);
  }

  private conferir(a: Aviso): { telefone: string; texto: string } | null {
    const agora = this.agora();
    const sair = (situacao: SituacaoAviso, motivo: string) => {
      this.avisos.mudar(a.id, situacao, motivo, agora.toISOString());
      return null;
    };
    if (a.tentativaEm && agora.getTime() - new Date(a.tentativaEm).getTime() > CHAVE_VALE_MS) return sair("falhou", "sem_confirmacao");
    const pedido = this.repo.buscar(a.nomusId);
    if (!pedido) return sair("descartado", "pedido_finalizado");
    if ((a.campo === "prazo" ? pedido.prazoEntrega : pedido.statusPcp) !== a.valorNovo) return sair("descartado", "superado");
    if (a.campo === "prazo" && STATUS_PCP_FINAIS.includes(pedido.statusPcp)) return sair("descartado", "pedido_finalizado");
    if (a.campo === "prazo" && (a.valorNovo ?? "") < hojeEmSaoPaulo(agora)) return sair("descartado", "prazo_passado");
    const telefone = telefoneInternacional(pedido.telefone);
    const texto = textoDoAviso(a);
    return telefone && texto ? { telefone, texto } : sair("descartado", "sem_telefone");
  }

  /** false = para a rodada: os próximos teriam o mesmo problema. */
  private async enviar(a: Aviso, { telefone, texto }: { telefone: string; texto: string }): Promise<boolean> {
    // Gravado ANTES: se o servidor cair no meio, a próxima rodada repete a mesma chave e o CRM não manda duas vezes.
    if (!a.tentativaEm) this.avisos.marcarTentativa(a.id, this.agora().toISOString());
    try {
      const mensagem = await this.crm.enviar({ chave: a.chave, telefone, texto, metadados: { origem: "pcp", pedido: a.numero, aviso: a.id } });
      this.avisos.marcarEnviado(a.id, mensagem, this.agora().toISOString());
      return true;
    } catch (erro) {
      if (!(erro instanceof ErroCrm)) throw erro;
      if (!erro.talvezEnviada && !a.tentativaEm) this.avisos.marcarTentativa(a.id, null);
      if (erro.tipo === "recusado") {
        this.avisos.mudar(a.id, "falhou", "recusado", this.agora().toISOString(), erro.message);
        return true;
      }
      if (erro.tipo === "limite") this.esperarAte = this.agora().getTime() + erro.esperarMs;
      this.erro = erro.message;
      this.opcoes.log?.warn(`${erro.message} Os avisos continuam na fila.`);
      return false;
    }
  }
}

const etapa = (status: string | null) => STATUS_PCP.indexOf(status as (typeof STATUS_PCP)[number]);
const dormir = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
