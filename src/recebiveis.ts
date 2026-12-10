import { brParaIso } from "./prazo";
import type { PcpRepository, RecebivelDoPedido } from "./repository";
import type { Logger, NomusLeitor } from "./sync";

/**
 * Contas a receber dos pedidos abertos, lidas na Nomus (GET /contasReceber, só leitura). Cada parcela se liga ao pedido
 * pela descrição "Pedido PD nnnnn - Parcela x de y".
 */

/** A instância da Nomus é dividida com outra empresa: só as contas da GFERRO. */
const ID_EMPRESA_GFERRO = 3;
const PEDIDOS_POR_CONSULTA = 20;

export interface ContaNomus {
  descricaoLancamento?: string;
  valorReceber?: string | number;
  saldoReceber?: string | number;
  valorRecebido?: string | number;
  dataVencimento?: string;
  status?: boolean;
  idEmpresa?: number;
}

/** "3.490,00" (formato da Nomus) → centavos. Vazio ou lixo = 0. */
export function centavos(valor: unknown): number {
  const n = typeof valor === "number" ? valor : Number(String(valor ?? "").replace(/\./g, "").replace(",", "."));
  return Number.isFinite(n) ? Math.round(Math.abs(n) * 100) : 0;
}

/** Soma as parcelas de cada pedido. `hoje` (AAAA-MM-DD) define o que está vencido. */
export function somarPorPedido(numeros: number[], contas: ContaNomus[], hoje: string): RecebivelDoPedido[] {
  const porNumero = new Map<number, RecebivelDoPedido>(
    numeros.map((numero) => [numero, { numero, previsto: 0, recebido: 0, saldo: 0, vencido: 0, proximoVencimento: null, parcelas: 0 }])
  );
  for (const conta of contas) {
    if (conta.idEmpresa !== undefined && conta.idEmpresa !== ID_EMPRESA_GFERRO) continue;
    const numero = Number(/PD\s*0*(\d+)/i.exec(conta.descricaoLancamento ?? "")?.[1]);
    const r = porNumero.get(numero);
    if (!r) continue;
    const saldo = conta.status === true ? 0 : centavos(conta.saldoReceber);
    r.parcelas += 1;
    r.previsto += centavos(conta.valorReceber);
    r.recebido += centavos(conta.valorRecebido);
    r.saldo += saldo;
    const vencimento = brParaIso((conta.dataVencimento ?? "").split(" ")[0]);
    if (saldo > 0 && vencimento) {
      if (vencimento < hoje) r.vencido += saldo;
      if (!r.proximoVencimento || vencimento < r.proximoVencimento) r.proximoVencimento = vencimento;
    }
  }
  return [...porNumero.values()];
}

export interface RecebiveisStatus {
  executando: boolean;
  ultimoSucesso: string | null;
  erro: string | null;
}

export interface RecebiveisOptions {
  pausaMs?: number;
  agora?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  log?: Logger;
}

const semLog: Logger = { info() {}, warn() {} };

export class RecebiveisService {
  private emAndamento: Promise<void> | null = null;
  private ultimoSucesso: string | null = null;
  private erro: string | null = null;
  private readonly agora: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: Logger;

  constructor(
    private readonly nomus: NomusLeitor,
    private readonly repo: PcpRepository,
    private readonly opcoes: RecebiveisOptions = {}
  ) {
    this.agora = opcoes.agora ?? (() => new Date());
    this.sleep = opcoes.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
    this.log = opcoes.log ?? semLog;
  }

  status(): RecebiveisStatus {
    return { executando: this.emAndamento !== null, ultimoSucesso: this.ultimoSucesso, erro: this.erro };
  }

  /** Uma leitura por vez. Nunca lança: o que falhar mantém os valores anteriores e aparece em `status()`. */
  executar(): Promise<void> {
    if (this.emAndamento) return this.emAndamento;
    this.emAndamento = this.ler().finally(() => {
      this.emAndamento = null;
    });
    return this.emAndamento;
  }

  private async ler(): Promise<void> {
    const numeros = this.repo.numerosAbertos();
    const hoje = this.agora().toISOString().slice(0, 10);
    const pausa = this.opcoes.pausaMs ?? 1500;
    let falhas = 0;
    let chamadas = 0;
    let ultimaFalha = "";

    for (let i = 0; i < numeros.length; i += PEDIDOS_POR_CONSULTA) {
      const lote = numeros.slice(i, i + PEDIDOS_POR_CONSULTA);
      const query = lote.map((n) => `descricaoLancamento=="Pedido PD ${String(n).padStart(5, "0")}*"`).join(",");
      try {
        const contas: ContaNomus[] = [];
        for (let pagina = 1; ; pagina++) {
          if (chamadas++ > 0) await this.sleep(pausa);
          const registros = await this.nomus.get<ContaNomus[]>(`/contasReceber?query=${encodeURIComponent(query)}&pagina=${pagina}`);
          if (!Array.isArray(registros)) throw new Error("A Nomus devolveu algo que não é uma lista.");
          contas.push(...registros);
          if (registros.length < 50) break;
        }
        this.repo.gravarRecebiveis(somarPorPedido(lote, contas, hoje), this.agora().toISOString());
      } catch (erro) {
        falhas++;
        ultimaFalha = erro instanceof Error ? erro.message : String(erro);
      }
    }

    if (falhas > 0) {
      this.erro = `${falhas} consulta(s) falharam: ${ultimaFalha}`.slice(0, 300);
      this.log.warn(`Recebíveis: ${this.erro}; os valores anteriores desses pedidos foram mantidos.`);
    } else {
      this.erro = null;
      this.ultimoSucesso = this.agora().toISOString();
      this.log.info(`Recebíveis: ${numeros.length} pedidos conferidos.`);
    }
  }
}
