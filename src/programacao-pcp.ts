import { isDataPlausivel, hojeEmSaoPaulo, somarDias } from "./prazo";
import type { PcpRepository } from "./repository";
import type { Logger } from "./sync";

/**
 * Prazo de entrega pela "Programação PCP" (a tela da intranet). Lê do serviço de pedidos (nomus-local, rota
 * /api/programacao) o dia em que cada pedido está programado e grava aqui: prazo de entrega = dia programado + 5 dias
 * úteis. É só leitura: nada é escrito de volta no serviço.
 */

export const DIAS_UTEIS_APOS_PROGRAMADO = 5;
/** O serviço programa o mês atual e os 2 seguintes. */
const MESES = 3;

const FERIADOS_FIXOS = ["01-01", "04-21", "05-01", "09-07", "10-12", "11-02", "11-15", "11-20", "12-25"];

/** Sexta-feira Santa: 2 dias antes do domingo de Páscoa (algoritmo de Meeus). */
function sextaSanta(ano: number): string {
  const a = ano % 19, b = Math.floor(ano / 100), c = ano % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const mes = Math.floor((h + l - 7 * m + 114) / 31), dia = ((h + l - 7 * m + 114) % 31) + 1;
  return somarDias(`${ano}-${String(mes).padStart(2, "0")}-${String(dia).padStart(2, "0")}`, -2) as string;
}

/** `dias` dias úteis depois de `data`: pula sábado, domingo, feriado nacional e os feriados cadastrados em `extras`. */
export function somarDiasUteis(data: string, dias: number, extras: ReadonlySet<string> = new Set()): string {
  let d = data;
  for (let faltam = dias; faltam > 0; ) {
    d = somarDias(d, 1) as string;
    const semana = new Date(`${d}T12:00:00Z`).getUTCDay();
    const feriado = extras.has(d) || FERIADOS_FIXOS.includes(d.slice(5)) || d === sextaSanta(Number(d.slice(0, 4)));
    if (semana !== 0 && semana !== 6 && !feriado) faltam--;
  }
  return d;
}

/**
 * Dia programado de cada pedido (por número) em uma resposta de /api/programacao. Pedido dividido em vários dias vale o
 * último (é quando fica pronto). Pedido que já saiu da carteira não entra.
 */
export function lerProgramacao(corpo: unknown, destino: Map<number, string> = new Map()): Map<number, string> {
  const semanas = (corpo as { semanas?: unknown } | null)?.semanas;
  if (!Array.isArray(semanas)) throw new Error("A Programação PCP veio em formato inesperado.");

  for (const semana of semanas) {
    for (const dia of (semana as { dias?: Array<{ dia?: unknown; pedidos?: unknown }> })?.dias ?? []) {
      const data = typeof dia?.dia === "string" ? dia.dia : "";
      if (!isDataPlausivel(data) || !Array.isArray(dia.pedidos)) continue;
      for (const p of dia.pedidos as Array<{ numero?: unknown; foraDaCarteira?: unknown }>) {
        const numero = typeof p?.numero === "number" && Number.isInteger(p.numero) ? p.numero : 0;
        if (numero <= 0 || p.foraDaCarteira === true) continue;
        if (data > (destino.get(numero) ?? "")) destino.set(numero, data);
      }
    }
  }
  return destino;
}

export interface ProgramacaoPcpStatus {
  configurado: boolean;
  ultimaTentativa: string | null;
  ultimoSucesso: string | null;
  erro: string | null;
}

export interface ProgramacaoPcpOptions {
  /** Endereço do serviço de pedidos (o mesmo PEDIDOS_PCP_URL da intranet). Vazio = desligado. */
  url: string;
  /** Senha do serviço (o mesmo PEDIDOS_PCP_TOKEN da intranet). */
  token?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  agora?: () => Date;
  log?: Logger;
}

const semLog: Logger = { info() {}, warn() {} };

export class ProgramacaoPcpService {
  private readonly base: string | null;
  private emAndamento: Promise<void> | null = null;
  private ultimaTentativa: string | null = null;
  private ultimoSucesso: string | null = null;
  private erro: string | null = null;

  constructor(private readonly repo: PcpRepository, private readonly opcoes: ProgramacaoPcpOptions) {
    const limpo = opcoes.url.trim().replace(/\/+$/, "");
    this.base = /^https?:\/\/[^/]/.test(limpo) ? limpo : null;
  }

  configurado(): boolean {
    return this.base !== null;
  }

  status(): ProgramacaoPcpStatus {
    return { configurado: this.configurado(), ultimaTentativa: this.ultimaTentativa, ultimoSucesso: this.ultimoSucesso, erro: this.erro };
  }

  /** Uma leitura por vez. Nunca lança: o resultado fica em `status()`, e os dados anteriores só mudam se der certo. */
  executar(): Promise<void> {
    if (!this.base) return Promise.resolve();
    if (this.emAndamento) return this.emAndamento;
    this.emAndamento = this.ler().finally(() => {
      this.emAndamento = null;
    });
    return this.emAndamento;
  }

  private agora(): Date {
    return this.opcoes.agora?.() ?? new Date();
  }

  private async ler(): Promise<void> {
    const log = this.opcoes.log ?? semLog;
    this.ultimaTentativa = this.agora().toISOString();
    try {
      const [ano, mes] = hojeEmSaoPaulo(this.agora()).split("-").map(Number);
      const programados = new Map<number, string>();
      for (let i = 0; i < MESES; i++) {
        const alvo = new Date(Date.UTC(ano, mes - 1 + i, 1)).toISOString().slice(0, 7);
        lerProgramacao(await this.buscar(alvo), programados);
      }
      if (programados.size === 0) throw new Error("A Programação PCP veio sem pedidos. Nada foi alterado.");

      const extras = this.repo.datasDeFeriado();
      const { programadosAqui, prazos } = this.repo.aplicarProgramacaoPcp(programados, (d) =>
        somarDiasUteis(d, DIAS_UTEIS_APOS_PROGRAMADO, extras)
      );
      this.ultimoSucesso = this.agora().toISOString();
      this.erro = null;
      log.info(`Programação PCP: ${programados.size} pedidos programados, ${programadosAqui} na tabela, ${prazos} prazos de entrega mudaram.`);
    } catch (erro) {
      this.erro = (erro instanceof Error ? erro.message : String(erro)).slice(0, 300);
      log.warn(`Programação PCP: falhou (${this.erro}); mantendo os prazos.`);
    }
  }

  private async buscar(mes: string): Promise<unknown> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.opcoes.token) headers["X-Pedidos-Token"] = this.opcoes.token;
    let resposta: Response;
    try {
      resposta = await (this.opcoes.fetchImpl ?? fetch)(`${this.base}/api/programacao?mes=${mes}`, {
        headers,
        signal: AbortSignal.timeout(this.opcoes.timeoutMs ?? 60_000),
      });
    } catch (erro) {
      const causa = (erro as { cause?: { code?: string } }).cause?.code ?? (erro as Error).message;
      throw new Error(`Não foi possível conectar ao serviço de pedidos (${causa}).`);
    }
    if (resposta.status === 401) throw new Error("A senha do serviço de pedidos (PEDIDOS_PCP_TOKEN) não confere.");
    if (resposta.status === 403) throw new Error("O serviço de pedidos recusou o endereço: inclua-o em PEDIDOS_HOSTS_PERMITIDOS.");
    if (!resposta.ok) throw new Error(`O serviço de pedidos respondeu HTTP ${resposta.status}.`);
    return resposta.json().catch(() => {
      throw new Error("O serviço de pedidos devolveu algo que não é JSON.");
    });
  }
}
