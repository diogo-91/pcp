import type { PcpRepository } from "./repository";
import type { Logger } from "./sync";

/**
 * Andamento na fábrica: lê o quadro (kanban) do sistema de apontamento (GET /api/kanban?etapas=1) e grava, em cada
 * pedido, em que setor ele está (Corte, Pintura, Colagem, Expedição...). Também adianta o status do PCP quando a
 * produção avança. É só leitura: nada é escrito de volta no apontamento.
 */

export type SituacaoFabrica = "pronto" | "produzindo" | "parado";

export interface AndamentoFabrica {
  situacao: SituacaoFabrica;
  /** Texto para a tabela: "Pintura", "Corte · Pintura (em andamento)", "Expedição", "Não iniciado"... */
  onde: string;
}

/** "Onde está" de quem teve todas as etapas apontadas: o pedido sai da lista da tela (continua no banco). */
export const ONDE_CONCLUIDO = "Concluído";
export const ONDE_ENTREGUE = "Entregue";

/** Ordem física do fluxo: serve para listar os setores na sequência certa. */
const ORDEM_SETORES = ["CORTE", "CORTE/DOBRA", "CORTE/FORRO", "PINTURA", "COLAGEM", "EXPEDIÇÃO", "LOGÍSTICA"];

const NOMES: Record<string, string> = {
  CORTE: "Corte",
  "CORTE/DOBRA": "Corte/Dobra",
  "CORTE/FORRO": "Corte/Forro",
  PINTURA: "Pintura",
  COLAGEM: "Colagem",
  "EXPEDIÇÃO": "Expedição",
  "LOGÍSTICA": "Logística",
};

interface Card {
  numero: number;
  coluna: string;
  status: string;
  etapasConcluidas: number;
}

const texto = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** A coluna é a PRÓXIMA etapa da ordem; chegar na expedição (ou na logística) quer dizer que a produção acabou. */
const chegouNaExpedicao = (c: Card) => c.status === "CONCLUIDO" || c.coluna === "EXPEDIÇÃO" || c.coluna === "LOGÍSTICA";
const comecou = (c: Card) => c.status !== "AGUARDANDO" || c.etapasConcluidas > 0;

function ordenarSetores(setores: Iterable<string>): string[] {
  const rank = (s: string) => {
    const i = ORDEM_SETORES.indexOf(s);
    return i === -1 ? ORDEM_SETORES.length : i;
  };
  return [...new Set(setores)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

const nomeDoSetor = (s: string) => NOMES[s] ?? s.charAt(0) + s.slice(1).toLowerCase();

/**
 * Resume o andamento de um pedido a partir das ordens dele no quadro. Um pedido pode ter várias ordens:
 * só fica "pronto" quando todas chegam na expedição.
 */
export function andamentoDoPedido(cards: Card[]): AndamentoFabrica {
  if (!cards.some(comecou)) return { situacao: "parado", onde: "Não iniciado" };

  const faltam = cards.filter((c) => !chegouNaExpedicao(c));
  if (faltam.length === 0) {
    const setores = ordenarSetores(cards.filter((c) => c.status !== "CONCLUIDO").map((c) => c.coluna));
    return { situacao: "pronto", onde: setores.length > 0 ? nomeDoSetor(setores[0]) : ONDE_CONCLUIDO };
  }

  const emAndamento = new Set(faltam.filter((c) => c.status === "EM_PRODUCAO").map((c) => c.coluna));
  const onde = ordenarSetores(faltam.map((c) => c.coluna))
    .map((s) => nomeDoSetor(s) + (emAndamento.has(s) ? " (em andamento)" : ""))
    .join(" · ");
  return { situacao: "produzindo", onde };
}

/**
 * Valida a resposta do quadro e resume o andamento por número de pedido ("PD 02674" → 2674). Card sem número de
 * pedido é descartado; resposta que nem tem o formato do quadro é, isso sim, um erro.
 */
export function lerKanban(corpo: unknown): Map<number, AndamentoFabrica> {
  const k = corpo as { colunas?: unknown; filaAguardando?: unknown; concluidos?: unknown } | null;
  if (!k || typeof k !== "object" || !Array.isArray(k.colunas)) throw new Error("O quadro do apontamento veio em formato inesperado.");

  const brutos: unknown[] = [
    ...k.colunas.flatMap((c) => (Array.isArray((c as { cards?: unknown })?.cards) ? ((c as { cards: unknown[] }).cards) : [])),
    ...(Array.isArray(k.filaAguardando) ? k.filaAguardando : []),
    ...(Array.isArray(k.concluidos) ? k.concluidos : []),
  ];

  const porPedido = new Map<number, Card[]>();
  for (const bruto of brutos) {
    const x = (typeof bruto === "object" && bruto !== null ? bruto : {}) as Record<string, unknown>;
    const digitos = texto(x.pedido).replace(/\D/g, "");
    const numero = digitos !== "" && digitos.length <= 9 ? Number(digitos) : 0;
    if (!numero) continue;
    const card: Card = {
      numero,
      coluna: texto(x.coluna).toUpperCase(),
      status: texto(x.status).toUpperCase(),
      etapasConcluidas: typeof x.etapasConcluidas === "number" ? x.etapasConcluidas : 0,
    };
    porPedido.set(numero, [...(porPedido.get(numero) ?? []), card]);
  }

  return new Map([...porPedido].map(([numero, cards]) => [numero, andamentoDoPedido(cards)]));
}

/**
 * Entregas lançadas no apontamento (GET /api/entregas), por número de pedido. O quadro só sabe do que foi apontado:
 * pedido entregue sem apontamento continuaria como "Não iniciado". Quem está produzindo fica como no quadro, porque a
 * entrega pode ser parcial.
 */
export function aplicarEntregas(andamento: Map<number, AndamentoFabrica>, corpo: unknown): number {
  let aplicadas = 0;
  const vistos = new Set<number>();
  for (const bruto of Array.isArray(corpo) ? corpo : []) {
    const digitos = texto((bruto as { pedido?: unknown } | null)?.pedido).replace(/\D/g, "");
    const numero = digitos !== "" && digitos.length <= 9 ? Number(digitos) : 0;
    if (!numero || vistos.has(numero) || andamento.get(numero)?.situacao === "produzindo") continue;
    vistos.add(numero);
    andamento.set(numero, { situacao: "pronto", onde: ONDE_ENTREGUE });
    aplicadas++;
  }
  return aplicadas;
}

/**
 * Novo status do PCP quando a fábrica avança, ou null para deixar como está. Só anda para frente e só mexe em
 * "Pedido liberado" e "Em produção": Aguardando medida, Expedição, Rota de entrega, Encerrado e Cancelado são decisão
 * de quem acompanha o pedido.
 */
export function statusPelaFabrica(atual: string, situacao: SituacaoFabrica): string | null {
  if (situacao === "pronto" && (atual === "PEDIDO LIBERADO" || atual === "EM PRODUÇÃO")) return "EXPEDIÇÃO";
  if (situacao === "produzindo" && atual === "PEDIDO LIBERADO") return "EM PRODUÇÃO";
  return null;
}

export interface FabricaStatus {
  configurado: boolean;
  ultimaTentativa: string | null;
  ultimoSucesso: string | null;
  erro: string | null;
}

export interface FabricaOptions {
  /** Endereço do sistema de apontamento ou o caminho do Planejamento (mesmo valor de PLANEJAMENTO_URL). Vazio = desligado. */
  url: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  agora?: () => Date;
  log?: Logger;
}

const semLog: Logger = { info() {}, warn() {} };

/** Do endereço do apontamento (ou do /api/planejamento) para o do quadro. Inválido = desligado. */
export function montarEnderecoKanban(url: string): string | null {
  const limpo = url.trim().replace(/\/+$/, "");
  if (!limpo) return null;
  let analisada: URL;
  try {
    analisada = new URL(limpo);
  } catch {
    return null;
  }
  if (analisada.protocol !== "http:" && analisada.protocol !== "https:") return null;
  const base = limpo.replace(/\/api\/(planejamento|kanban)$/, "");
  return `${base}/api/kanban?etapas=1`;
}

export class FabricaService {
  private readonly endpoint: string | null;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly agora: () => Date;
  private readonly log: Logger;
  private emAndamento: Promise<void> | null = null;
  private ultimaTentativa: string | null = null;
  private ultimoSucesso: string | null = null;
  private erro: string | null = null;

  constructor(private readonly repo: PcpRepository, opcoes: FabricaOptions) {
    this.endpoint = montarEnderecoKanban(opcoes.url);
    this.timeoutMs = opcoes.timeoutMs ?? 60_000;
    this.fetchImpl = opcoes.fetchImpl ?? fetch;
    this.agora = opcoes.agora ?? (() => new Date());
    this.log = opcoes.log ?? semLog;
  }

  configurado(): boolean {
    return this.endpoint !== null;
  }

  status(): FabricaStatus {
    return { configurado: this.configurado(), ultimaTentativa: this.ultimaTentativa, ultimoSucesso: this.ultimoSucesso, erro: this.erro };
  }

  /** Uma leitura por vez. Nunca lança: o resultado fica em `status()`, e os dados anteriores só mudam se der certo. */
  executar(): Promise<void> {
    if (!this.endpoint) return Promise.resolve();
    if (this.emAndamento) return this.emAndamento;
    this.emAndamento = this.ler().finally(() => {
      this.emAndamento = null;
    });
    return this.emAndamento;
  }

  private async ler(): Promise<void> {
    this.ultimaTentativa = this.agora().toISOString();
    try {
      const andamento = lerKanban(await this.buscar(this.endpoint as string));
      // Quadro vazio com pedidos já conhecidos = apontamento fora do ar ou lendo arquivo vazio: não apaga nada.
      if (andamento.size === 0 && this.repo.contarComAndamentoFabrica() > 0) {
        throw new Error("O quadro do apontamento veio sem pedidos. Nada foi alterado.");
      }
      const entregues = aplicarEntregas(andamento, await this.buscar((this.endpoint as string).replace(/\/api\/kanban\?etapas=1$/, "/api/entregas")));
      const { gravados, status } = this.repo.aplicarFabrica(andamento, this.agora().toISOString(), statusPelaFabrica);
      this.ultimoSucesso = this.agora().toISOString();
      this.erro = null;
      this.log.info(`Fábrica: ${andamento.size} pedidos no quadro ou entregues (${entregues} entregues), ${gravados} mudaram de setor, ${status} tiveram o status adiantado.`);
    } catch (erro) {
      this.erro = (erro instanceof Error ? erro.message : String(erro)).slice(0, 300);
      this.log.warn(`Fábrica: falhou (${this.erro}); mantendo o andamento anterior.`);
    }
  }

  private async buscar(endereco: string): Promise<unknown> {
    const controle = new AbortController();
    const timer = setTimeout(() => controle.abort(), this.timeoutMs);
    try {
      const resposta = await this.fetchImpl(endereco, { headers: { Accept: "application/json" }, signal: controle.signal });
      if (!resposta.ok) throw new Error(`O quadro do apontamento respondeu HTTP ${resposta.status}.`);
      const corpo = await resposta.text();
      try {
        return JSON.parse(corpo) as unknown;
      } catch {
        throw new Error("O quadro do apontamento devolveu algo que não é JSON.");
      }
    } catch (erro) {
      if (controle.signal.aborted) throw new Error(`O quadro do apontamento não respondeu em ${Math.round(this.timeoutMs / 1000)} s.`);
      if (erro instanceof Error && !erro.message.startsWith("O quadro")) {
        const motivo = (erro as { cause?: { code?: string } }).cause?.code ?? erro.message;
        throw new Error(`Não foi possível conectar ao apontamento (${motivo}).`);
      }
      throw erro;
    } finally {
      clearTimeout(timer);
    }
  }
}
