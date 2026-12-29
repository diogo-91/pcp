import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "../src/app";
import { loadConfig, problemasDeConfiguracao } from "../src/config";
import { CAMINHO_CONSULTA_IA, chaveDoTelefone } from "../src/consulta-ia";
import { openDatabase } from "../src/db";
import { PcpRepository } from "../src/repository";
import { SyncService } from "../src/sync";
import type { PedidoNomus } from "../src/types";

const T = "2026-12-29T15:00:00.000Z";
const TOKEN = "codigo-da-ia-com-16+";

const pedido = (numero: number, telefone: string, prazoEntrega: string | null = "2027-01-20"): PedidoNomus => ({
  nomusId: numero,
  numero,
  codigoPedido: `PD ${String(numero).padStart(5, "0")}`,
  clienteId: numero,
  clienteNome: `Cliente Sigiloso ${numero}`,
  telefone,
  prazoEntrega,
});

async function montar(pedidos: PedidoNomus[], consultaIaToken = TOKEN) {
  const repo = new PcpRepository(openDatabase(":memory:"));
  repo.inserirNovos(pedidos, T);
  const sync = new SyncService({ get: async () => [] as never }, repo, { statusLiberado: 2 });
  const app = await buildApp({ repo, sync, accessToken: "codigo-da-tela", consultaIaToken, agora: () => new Date(T) });
  const chamar = (corpo: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method: "POST", url: CAMINHO_CONSULTA_IA, headers: { authorization: `Bearer ${TOKEN}`, ...headers }, payload: corpo as object });
  /** Texto que a IA recebe. `telefone` é o cabeçalho que o CRM monta. */
  const consultar = async (args: Record<string, unknown>, telefone?: string) => {
    const r = await chamar({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "consultar_pedido", arguments: args } }, telefone ? { "x-deskcomm-contato-telefone": telefone } : {});
    assert.equal(r.statusCode, 200);
    return r.json().result.content[0].text as string;
  };
  return { repo, app, chamar, consultar };
}

test("telefone: 55, nono dígito e máscara não impedem de reconhecer o cliente", () => {
  for (const t of ["5515999990001", "(15) 99999-0001", "015 9999-0001", "551599990001", "+55 15 99999-0001"]) assert.equal(chaveDoTelefone(t), "1599990001", t);
  for (const t of ["", "99999-0001", "351912345678", "(15) 99999-0001 / (15) 3333-0001"]) assert.equal(chaveDoTelefone(t), null, t);
});

test("pelo telefone do cadastro: só os pedidos dele, abertos primeiro, sem nome nem dado interno", async () => {
  const { repo, consultar } = await montar([pedido(10, "(15) 99999-0001"), pedido(11, "5515999990001"), pedido(12, "(15) 98888-0002"), pedido(13, "")]);
  repo.atualizarTratativa(11, { statusPcp: "ENCERRADO" }, T);
  repo.atualizarTratativa(10, { statusPcp: "EM PRODUÇÃO", atendimento: "nota interna", responsavel: "Fulano", acao: "plano interno" }, T);

  const texto = await consultar({}, "5515999990001");
  assert.equal(texto, "Pedido 10: EM PRODUÇÃO. Prazo de entrega: 20/01/2027.\nPedido 11: ENCERRADO. Prazo de entrega: 20/01/2027.");
});

test("telefone escrito na conversa é ignorado: só vale o cabeçalho do CRM", async () => {
  const { consultar } = await montar([pedido(10, "(15) 99999-0001"), pedido(13, "")]);
  assert.match(await consultar({ telefone: "5515999990001" }, "5511911112222"), /^Nenhum pedido ligado ao telefone/);
  assert.match(await consultar({ telefone: "5515999990001" }), /^Nenhum pedido ligado ao telefone/);
  assert.match(await consultar({}, "abc"), /^Nenhum pedido ligado ao telefone/, "telefone inválido não casa com pedido sem telefone");
});

test("pelo número: o mesmo que o site público mostra, inclusive pedido antigo do histórico", async () => {
  const { repo, consultar } = await montar([pedido(1978, "")]);
  repo.restaurarHistorico({ numero: 55, statusPcp: "ENCERRADO", prazoEntrega: "2026-03-01", origem: "planilha", importadoEm: T });
  assert.equal(await consultar({ numero: "PD 01978" }), "Pedido 1978: PEDIDO LIBERADO. Prazo de entrega: 20/01/2027.");
  assert.equal(await consultar({ numero: 1978 }), "Pedido 1978: PEDIDO LIBERADO. Prazo de entrega: 20/01/2027.");
  assert.equal(await consultar({ numero: "55" }), "Pedido 55: ENCERRADO. Prazo de entrega: 01/03/2026.");
  assert.match(await consultar({ numero: "999" }), /^Nenhum pedido encontrado/);
});

test("prazo vencido avisa para não prometer data; vence hoje ainda não venceu; sem prazo diz que não há", async () => {
  const { consultar } = await montar([pedido(1, "(15) 99999-0001", "2026-12-28"), pedido(2, "(15) 99999-0002", "2026-12-29"), pedido(3, "(15) 99999-0003", null)]);
  assert.match(await consultar({}, "5515999990001"), /28\/12\/2026 \(já passou: não prometa outra data, chame a equipe\)/);
  assert.match(await consultar({ numero: "1" }), /já passou/);
  assert.match(await consultar({}, "5515999990002"), /29\/12\/2026\.$/);
  assert.match(await consultar({}, "5515999990003"), /ainda não definido/);
});

test("muitos pedidos no mesmo telefone: mostra 10 e avisa que há mais", async () => {
  const { consultar } = await montar(Array.from({ length: 12 }, (_, i) => pedido(100 + i, "(15) 99999-0001")));
  const linhas = (await consultar({}, "5515999990001")).split("\n");
  assert.equal(linhas.length, 11);
  assert.match(linhas[0], /^Pedido 111:/);
  assert.match(linhas[10], /Há mais 2 pedido/);
});

test("segurança: código próprio, separado do da tela, e desativada sem código", async () => {
  const { app, chamar } = await montar([pedido(1, "")]);
  const lista = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  assert.equal((await chamar(lista, { authorization: "" })).statusCode, 401);
  assert.equal((await chamar(lista, { authorization: "Bearer codigo-da-tela" })).statusCode, 401);
  assert.equal((await app.inject({ method: "GET", url: "/api/pedidos", headers: { authorization: `Bearer ${TOKEN}`, "x-pcp-token": TOKEN } })).statusCode, 401, "o código da IA não abre o resto");
  assert.equal((await app.inject({ method: "GET", url: `${CAMINHO_CONSULTA_IA}/../../pedidos` })).statusCode, 401);

  const desligada = await montar([pedido(1, "")], "");
  assert.equal((await desligada.chamar(lista, { authorization: "Bearer " })).statusCode, 503);

  const env = { NODE_ENV: "production", NOMUS_BASE_URL: "https://n", NOMUS_TOKEN: "x", ACCESS_TOKEN: "codigo-de-acesso", IA_CONSULTA_TOKEN: "curto" };
  assert.match(problemasDeConfiguracao(loadConfig(env), env)[0], /IA_CONSULTA_TOKEN muito curto/);
});

test("protocolo: apresentação, avisos, lista marcada como consulta e erros", async () => {
  const { app, chamar } = await montar([]);
  const inicio = (await chamar({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18" } })).json();
  assert.equal(inicio.id, 0);
  assert.equal(inicio.result.protocolVersion, "2025-06-18");
  assert.equal((await chamar({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "1999-01-01" } })).json().result.protocolVersion, "2025-11-25");

  const aviso = await chamar({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.deepEqual([aviso.statusCode, aviso.body], [202, ""]);

  const { tools } = (await chamar({ jsonrpc: "2.0", id: 2, method: "tools/list" })).json().result;
  assert.deepEqual(tools.map((t: { name: string }) => t.name), ["consultar_pedido"]);
  assert.equal(tools[0].annotations.readOnlyHint, true, "sem isto o CRM trata como alteração e bloqueia");

  assert.equal((await chamar({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "apagar_tudo" } })).json().error.code, -32602);
  assert.equal((await chamar({ jsonrpc: "2.0", id: 4, method: "resources/list" })).json().error.code, -32601);
  assert.equal((await chamar([])).json().error.code, -32600);
  assert.equal((await app.inject({ method: "GET", url: CAMINHO_CONSULTA_IA })).statusCode, 405);
});
