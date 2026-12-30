/**
 * Entrega de uma mensagem de WhatsApp pelo CRM (DeskcommCRM): POST /api/v1/messages, por telefone. Só transporte: o que
 * enviar e quando é com `avisos.ts`. A chave (CRM_TOKEN) precisa da permissão mcp:write no CRM.
 */

/**
 * O que fazer com a falha:
 *  - "parar": endereço, chave ou canal do CRM com problema; nenhum outro aviso passaria, a rodada termina.
 *  - "rede": CRM fora do ar; vale tentar de novo na próxima rodada.
 *  - "limite": o CRM pediu para esperar (`esperarMs`).
 *  - "recusado": só esta mensagem foi recusada, e tentar de novo não adianta.
 */
export type TipoErroCrm = "parar" | "rede" | "limite" | "recusado";

export class ErroCrm extends Error {
  constructor(
    mensagem: string,
    public readonly tipo: TipoErroCrm,
    /** true = o CRM pode ter recebido o pedido e enviado a mensagem mesmo assim. */
    public readonly talvezEnviada = false,
    public readonly esperarMs = 0
  ) {
    super(mensagem);
  }
}

export interface MensagemCrm {
  /** Repetir a mesma chave em até 24 h devolve o recibo da primeira, sem enviar de novo. */
  chave: string;
  telefone: string;
  texto: string;
  metadados: Record<string, unknown>;
}

export interface CrmMensagensOptions {
  /** Endereço do CRM. Vazio ou inválido = desligado. */
  url: string;
  token: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/** Falhas em que a conexão nem chegou a abrir: com certeza nada foi enviado. */
const SEM_CONEXAO = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

/**
 * Telefone como o CRM aceita (+5515999998888), ou null se não der para ter certeza do número: mandar para um número
 * incompleto poderia chegar em outra pessoa.
 */
export function telefoneInternacional(bruto: string): string | null {
  const limpo = bruto.trim();
  // "(15) 99999-888": celular digitado com um dígito a menos.
  if (/\d{5}-\d{3}$/.test(limpo)) return null;
  const digitos = limpo.replace(/\D/g, "");
  if (limpo.startsWith("+") && !digitos.startsWith("55")) return digitos.length >= 8 && digitos.length <= 15 ? `+${digitos}` : null;
  const local = digitos.replace(/^0+/, "");
  if (!limpo.startsWith("+") && (local.length === 10 || local.length === 11)) return `+55${local}`;
  return (local.length === 12 || local.length === 13) && local.startsWith("55") ? `+${local}` : null;
}

export class CrmMensagens {
  private readonly base: string | null;

  constructor(private readonly opcoes: CrmMensagensOptions) {
    const limpo = opcoes.url.trim().replace(/\/+$/, "");
    this.base = /^https?:\/\//i.test(limpo) && URL.canParse(limpo) ? limpo : null;
  }

  configurado(): boolean {
    return this.base !== null && this.opcoes.token !== "";
  }

  /** Devolve o id da mensagem no CRM. Lança ErroCrm. */
  async enviar(m: MensagemCrm): Promise<string> {
    const timeoutMs = this.opcoes.timeoutMs ?? 20_000;
    let resposta: Response;
    let texto: string;
    try {
      resposta = await (this.opcoes.fetchImpl ?? fetch)(`${this.base}/api/v1/messages`, {
        method: "POST",
        redirect: "manual",
        headers: { Authorization: `Bearer ${this.opcoes.token}`, "Content-Type": "application/json", Accept: "application/json", "Idempotency-Key": m.chave },
        body: JSON.stringify({ phone_number: m.telefone, body: m.texto, metadata: m.metadados }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      texto = await resposta.text();
    } catch (erro) {
      if (erro instanceof Error && erro.name === "TimeoutError") throw new ErroCrm(`O CRM não respondeu em ${Math.round(timeoutMs / 1000)} s.`, "rede", true);
      const codigo = (erro as { cause?: { code?: string } }).cause?.code ?? "";
      throw new ErroCrm(`Não foi possível conectar ao CRM (${codigo || "falha de rede"}).`, "rede", !SEM_CONEXAO.has(codigo));
    }

    let json: { data?: { id?: unknown; status?: unknown; error_message?: unknown }; error?: { code?: unknown; message?: unknown } } | null = null;
    try {
      json = JSON.parse(texto);
    } catch {
      // Tratado abaixo: sem JSON não há recibo nem código de erro.
    }
    if (!resposta.ok) throw erroDaResposta(resposta, json?.error ?? {});
    if (typeof json?.data?.id !== "string") throw new ErroCrm("O endereço em CRM_URL não respondeu como o CRM.", "parar", true);
    if (json.data.status === "failed") throw new ErroCrm(`O CRM não conseguiu entregar: ${String(json.data.error_message ?? "sem explicação").slice(0, 200)}`, "recusado");
    return json.data.id;
  }
}

function erroDaResposta(resposta: Response, erro: { code?: unknown; message?: unknown }): ErroCrm {
  const { status } = resposta;
  const explicacao = String(erro.message ?? erro.code ?? "sem explicação").slice(0, 200);
  if (status >= 500) return new ErroCrm(`O CRM respondeu com erro (${status}).`, "rede", true);
  if (status === 401) return new ErroCrm("O CRM recusou a chave de acesso (inválida, vencida ou revogada).", "parar");
  if (status === 403) {
    // O mesmo 403 serve para "esta pessoa pediu para não receber" e para "a chave não tem permissão".
    if (/bloque|pessoal/i.test(explicacao)) return new ErroCrm(explicacao, "recusado");
    return new ErroCrm("A chave de acesso não tem permissão para enviar mensagens no CRM (mcp:write).", "parar");
  }
  if (status === 404) return new ErroCrm("O CRM não tem WhatsApp conectado para enviar.", "parar");
  if (status === 429) {
    const segundos = Number(resposta.headers.get("retry-after"));
    return new ErroCrm("O CRM pediu para esperar (limite de envios).", "limite", false, (segundos > 0 && segundos <= 86_400 ? segundos : 60) * 1000);
  }
  if (erro.code === "idempotency_in_progress") return new ErroCrm("O CRM ainda está processando este envio.", "rede", true);
  if (erro.code === "state_conflict") return new ErroCrm(`O WhatsApp do CRM está fora do ar: ${explicacao}`, "rede");
  if (status === 422 && erro.code === "janela_fechada") {
    return new ErroCrm("O canal oficial da Meta só aceita modelo aprovado para quem não escreveu nas últimas 24 horas.", "recusado");
  }
  if (status >= 300 && status < 400) return new ErroCrm("O endereço em CRM_URL redireciona para outro lugar: use o endereço final do CRM.", "parar");
  return new ErroCrm(`O CRM recusou a mensagem (${status}): ${explicacao}`, "recusado");
}
