import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { STATUS_PCP_FINAIS } from "./constants";
import { hojeEmSaoPaulo } from "./prazo";
import { consultarPedidoPublico, isoParaBr } from "./publico";
import type { PcpRepository } from "./repository";
import type { PedidoRow } from "./types";

/**
 * Porta de consulta da IA do CRM: durante o atendimento, ela pergunta aqui, na hora, como estão os pedidos do cliente.
 * Nada é copiado para o CRM e nada pode ser alterado por aqui.
 *
 * Fala o protocolo MCP (JSON-RPC por HTTP, sem sessão), que é o que o CRM aceita em "Servidor MCP externo". São só
 * quatro mensagens, então não compensa trazer a biblioteca do protocolo para o PCP.
 *
 * Quem é o cliente vem do cabeçalho que o CRM monta a partir do cadastro dele, NUNCA do que foi escrito na conversa:
 * sem isso, bastaria alguém dizer "meu telefone é tal" para ver os pedidos de outra pessoa. Pelo número do pedido a
 * resposta é a mesma da consulta pública do site (número, status e prazo).
 */

export const CAMINHO_CONSULTA_IA = "/api/ia/mcp";

const CABECALHO_TELEFONE = "x-deskcomm-contato-telefone";
const VERSOES_DO_PROTOCOLO = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const MAXIMO_DE_PEDIDOS = 10;

const FERRAMENTA = {
  name: "consultar_pedido",
  title: "Consultar pedido no PCP",
  description:
    "Consulta agora, no sistema de produção da empresa, a situação e o prazo de entrega dos pedidos do cliente desta conversa. " +
    "Sem argumentos, devolve os pedidos ligados ao telefone do cliente. Se ele informar o número de um pedido, passe só o número em `numero`. " +
    "Responda apenas com o que vier daqui: não estime prazo nem etapa. Se um prazo já passou, não prometa outra data e chame a equipe.",
  inputSchema: {
    type: "object",
    properties: { numero: { type: "string", description: "Número do pedido informado pelo cliente, ex.: 1978. Omita para buscar pelo telefone." } },
    additionalProperties: false,
  },
  // O CRM só trata a ferramenta como consulta (e não como alteração) com esta marca.
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

/**
 * DDD + 8 últimos dígitos. O WhatsApp e o cadastro divergem no 55 e no nono dígito, então comparar o número inteiro
 * deixaria de achar cliente que existe. null = não dá para ter certeza do número.
 */
export function chaveDoTelefone(bruto: string): string | null {
  let digitos = bruto.replace(/\D/g, "").replace(/^0+/, "");
  if ((digitos.length === 12 || digitos.length === 13) && digitos.startsWith("55")) digitos = digitos.slice(2);
  return digitos.length === 10 || digitos.length === 11 ? digitos.slice(0, 2) + digitos.slice(-8) : null;
}

const aberto = (p: PedidoRow) => !STATUS_PCP_FINAIS.includes(p.statusPcp);

function linha(numero: string, status: string, prazo: string, vencido: boolean): string {
  const quando = prazo ? `Prazo de entrega: ${prazo}${vencido ? " (já passou: não prometa outra data, chame a equipe)" : ""}.` : "Prazo de entrega ainda não definido.";
  return `Pedido ${numero}: ${status}. ${quando}`;
}

function porNumero(repo: PcpRepository, numero: string, hoje: string): string {
  const r = consultarPedidoPublico(repo, numero);
  if (!r.success) return `Nenhum pedido encontrado com o número informado. Confira o número com o cliente.`;
  const prazoIso = (r.prazo ?? "").split("/").reverse().join("-");
  return linha(r.pedido ?? "", r.status ?? "", r.prazo ?? "", prazoIso !== "" && prazoIso < hoje && !STATUS_PCP_FINAIS.includes(r.status ?? ""));
}

function porTelefone(repo: PcpRepository, telefone: string, hoje: string): string {
  const chave = chaveDoTelefone(telefone);
  const pedidos = chave ? repo.listar({ incluirFinalizados: true }).filter((p) => chaveDoTelefone(p.telefone) === chave) : [];
  if (pedidos.length === 0) return "Nenhum pedido ligado ao telefone deste cliente. Peça o número do pedido e consulte de novo.";
  pedidos.sort((a, b) => Number(aberto(b)) - Number(aberto(a)) || b.numero - a.numero);
  const linhas = pedidos
    .slice(0, MAXIMO_DE_PEDIDOS)
    .map((p) => linha(String(p.numero), p.statusPcp, isoParaBr(p.prazoEntrega), aberto(p) && p.prazoEntrega !== null && p.prazoEntrega < hoje));
  if (pedidos.length > MAXIMO_DE_PEDIDOS) linhas.push(`Há mais ${pedidos.length - MAXIMO_DE_PEDIDOS} pedido(s) antigos: peça o número para consultar.`);
  return linhas.join("\n");
}

const hash = (valor: string) => createHash("sha256").update(valor).digest();

/** `token` vazio = porta desativada. */
export function registrarConsultaIa(app: FastifyInstance, repo: PcpRepository, token: string, agora: () => Date): void {
  const esperado = token ? hash(token) : null;

  app.post(CAMINHO_CONSULTA_IA, async (request, reply) => {
    if (!esperado) return reply.code(503).send({ erro: "A consulta da IA não está configurada (IA_CONSULTA_TOKEN)." });
    const recebido = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1] ?? "";
    if (!timingSafeEqual(hash(recebido), esperado)) return reply.code(401).send({ erro: "Não autorizado." });
    reply.header("Cache-Control", "no-store");

    const msg = (request.body ?? {}) as { id?: unknown; method?: unknown; params?: Record<string, unknown> };
    // Aviso (sem id) não tem resposta: o protocolo pede só a confirmação de recebimento.
    if (typeof msg.method === "string" && msg.id === undefined) return reply.code(202).send();
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
    const falha = (code: number, message: string) => ({ jsonrpc: "2.0", id: msg.id ?? null, error: { code, message } });

    switch (msg.method) {
      case "initialize": {
        const pedida = msg.params?.protocolVersion;
        return ok({
          protocolVersion: VERSOES_DO_PROTOCOLO.find((v) => v === pedida) ?? VERSOES_DO_PROTOCOLO[0],
          capabilities: { tools: {} },
          serverInfo: { name: "gferro-pcp", version: "1.0.0" },
        });
      }
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools: [FERRAMENTA] });
      case "tools/call": {
        if (msg.params?.name !== FERRAMENTA.name) return falha(-32602, "Ferramenta desconhecida.");
        const numero = String((msg.params.arguments as { numero?: unknown } | undefined)?.numero ?? "").trim();
        const telefone = request.headers[CABECALHO_TELEFONE];
        const hoje = hojeEmSaoPaulo(agora());
        const texto = numero ? porNumero(repo, numero, hoje) : porTelefone(repo, typeof telefone === "string" ? telefone : "", hoje);
        return ok({ content: [{ type: "text", text: texto }] });
      }
      default:
        return falha(typeof msg.method === "string" ? -32601 : -32600, "Mensagem não suportada.");
    }
  });

  // O protocolo permite abrir um canal de avisos por GET; aqui não há o que avisar, e 405 é a resposta prevista.
  app.get(CAMINHO_CONSULTA_IA, async (_request, reply) => reply.code(405).header("Allow", "POST").send({ erro: "Use POST." }));
}
