import assert from "node:assert/strict";
import { test } from "node:test";
import { openDatabase } from "../src/db";
import { FabricaService, aplicarEntregas, andamentoDoPedido, lerKanban, montarEnderecoKanban, statusPelaFabrica } from "../src/fabrica";
import { PcpRepository } from "../src/repository";
import type { PedidoNomus } from "../src/types";

const T = "2026-12-09T12:00:00.000Z";

const pedido = (nomusId: number, numero: number): PedidoNomus => ({
  nomusId,
  numero,
  codigoPedido: `PD ${String(numero).padStart(5, "0")}`,
  clienteId: 1,
  clienteNome: `Cliente ${numero}`,
  telefone: "",
  prazoEntrega: "2026-12-20",
});

const card = (pedidoCodigo: string, coluna: string, status: string, etapasConcluidas = 0) => ({ pedido: pedidoCodigo, coluna, status, etapasConcluidas });
const quadro = (colunas: unknown[] = [], fila: unknown[] = [], concluidos: unknown[] = []) => ({ colunas: [{ nome: "x", cards: colunas }], filaAguardando: fila, concluidos });

test("pedido sem nenhuma ordem começada: não iniciado", () => {
  const r = lerKanban(quadro([], [card("PD 00010", "CORTE", "AGUARDANDO")]));
  assert.deepEqual(r.get(10), { situacao: "parado", onde: "Não iniciado" });
});

test("em produção: lista os setores na ordem do fluxo e marca o que está em andamento", () => {
  const r = lerKanban(quadro([card("PD 00011", "PINTURA", "AGUARDANDO", 1), card("PD 00011", "CORTE", "EM_PRODUCAO")]));
  assert.deepEqual(r.get(11), { situacao: "produzindo", onde: "Corte (em andamento) · Pintura" });
});

test("pronto: só quando todas as ordens chegaram na expedição; mostra o setor mais atrás", () => {
  assert.deepEqual(lerKanban(quadro([card("PD 00012", "EXPEDIÇÃO", "EM_PRODUCAO")], [], [card("PD 00012", "LOGÍSTICA", "CONCLUIDO")])).get(12), { situacao: "pronto", onde: "Expedição" });
  assert.deepEqual(lerKanban(quadro([card("PD 00013", "LOGÍSTICA", "AGUARDANDO", 3)])).get(13), { situacao: "pronto", onde: "Logística" });
  assert.deepEqual(lerKanban(quadro([], [], [card("PD 00014", "LOGÍSTICA", "CONCLUIDO")])).get(14), { situacao: "pronto", onde: "Concluído" });
});

test("duas ordens: uma na expedição e outra ainda na pintura continua em produção", () => {
  const r = lerKanban(quadro([card("PD 00015", "EXPEDIÇÃO", "AGUARDANDO", 2), card("PD 00015", "PINTURA", "AGUARDANDO", 1)]));
  assert.deepEqual(r.get(15), { situacao: "produzindo", onde: "Pintura" });
});

test("resposta fora do formato é erro; card sem número de pedido é ignorado", () => {
  assert.throws(() => lerKanban([]), /formato inesperado/);
  assert.throws(() => lerKanban(null), /formato inesperado/);
  assert.equal(lerKanban(quadro([{ coluna: "CORTE", status: "EM_PRODUCAO" }])).size, 0);
  assert.equal(andamentoDoPedido([]).situacao, "parado");
});

test("o status só anda para frente e só mexe em Pedido liberado / Em produção", () => {
  assert.equal(statusPelaFabrica("PEDIDO LIBERADO", "produzindo"), "EM PRODUÇÃO");
  assert.equal(statusPelaFabrica("PEDIDO LIBERADO", "pronto"), "EXPEDIÇÃO");
  assert.equal(statusPelaFabrica("EM PRODUÇÃO", "pronto"), "EXPEDIÇÃO");
  assert.equal(statusPelaFabrica("EM PRODUÇÃO", "produzindo"), null);
  assert.equal(statusPelaFabrica("PEDIDO LIBERADO", "parado"), null);
  for (const s of ["AGUARDANDO MEDIDA", "EXPEDIÇÃO", "ROTA DE ENTREGA", "ENCERRADO", "CANCELADO"]) assert.equal(statusPelaFabrica(s, "pronto"), null, s);
  assert.equal(statusPelaFabrica("ROTA DE ENTREGA", "produzindo"), null);
});

test("endereço do quadro vem do endereço do apontamento ou do /api/planejamento", () => {
  assert.equal(montarEnderecoKanban("https://a.com/"), "https://a.com/api/kanban?etapas=1");
  assert.equal(montarEnderecoKanban("https://a.com/api/planejamento"), "https://a.com/api/kanban?etapas=1");
  assert.equal(montarEnderecoKanban(""), null);
  assert.equal(montarEnderecoKanban("ftp://a.com"), null);
});

function montar(corpo: unknown, status = 200) {
  const repo = new PcpRepository(openDatabase(":memory:"));
  repo.inserirNovos([pedido(2001, 10), pedido(2002, 11), pedido(2003, 12), pedido(2004, 14)], T);
  const estado = { corpo, status };
  const fetchImpl = (() => Promise.resolve(new Response(JSON.stringify(estado.corpo), { status: estado.status }))) as unknown as typeof fetch;
  const servico = new FabricaService(repo, { url: "https://apontamento.exemplo.com", fetchImpl, agora: () => new Date(T) });
  return { repo, servico, estado };
}

test("a leitura grava o setor e adianta o status; pedido fora do quadro não muda", async () => {
  const { repo, servico } = montar(quadro([card("PD 00011", "PINTURA", "EM_PRODUCAO", 1), card("PD 00012", "EXPEDIÇÃO", "AGUARDANDO", 2)], [card("PD 00010", "CORTE", "AGUARDANDO")]));
  await servico.executar();
  assert.equal(servico.status().erro, null);

  const parado = repo.buscar(2001)!;
  assert.equal(parado.fabricaOnde, "Não iniciado");
  assert.equal(parado.statusPcp, "PEDIDO LIBERADO");

  const produzindo = repo.buscar(2002)!;
  assert.equal(produzindo.fabricaOnde, "Pintura (em andamento)");
  assert.equal(produzindo.fabricaSituacao, "produzindo");
  assert.equal(produzindo.statusPcp, "EM PRODUÇÃO");

  const pronto = repo.buscar(2003)!;
  assert.equal(pronto.fabricaOnde, "Expedição");
  assert.equal(pronto.statusPcp, "EXPEDIÇÃO");

  const fora = repo.buscar(2004)!;
  assert.equal(fora.fabricaOnde, null);
  assert.equal(fora.statusPcp, "PEDIDO LIBERADO");
});

test("status já mais adiantado (decisão de quem acompanha) não é refeito", async () => {
  const { repo, servico } = montar(quadro([card("PD 00011", "PINTURA", "EM_PRODUCAO", 1)]));
  repo.atualizarTratativa(2002, { statusPcp: "ROTA DE ENTREGA" }, T);
  await servico.executar();
  assert.equal(repo.buscar(2002)!.statusPcp, "ROTA DE ENTREGA");
  assert.equal(repo.buscar(2002)!.fabricaOnde, "Pintura (em andamento)");
});

test("falha do apontamento mantém o que já estava gravado e registra o erro", async () => {
  const { repo, servico, estado } = montar(quadro([card("PD 00011", "PINTURA", "EM_PRODUCAO", 1)]));
  await servico.executar();
  estado.status = 500;
  await servico.executar();
  assert.match(servico.status().erro ?? "", /HTTP 500/);
  assert.equal(repo.buscar(2002)!.fabricaOnde, "Pintura (em andamento)");

  estado.status = 200;
  estado.corpo = quadro();
  await servico.executar();
  assert.match(servico.status().erro ?? "", /sem pedidos/);
  assert.equal(repo.buscar(2002)!.fabricaOnde, "Pintura (em andamento)");
});

test("sem endereço o serviço fica desligado", async () => {
  const repo = new PcpRepository(openDatabase(":memory:"));
  const servico = new FabricaService(repo, { url: "" });
  assert.equal(servico.configurado(), false);
  await servico.executar();
  assert.equal(servico.status().ultimoSucesso, null);
});

test("pedido lançado nas entregas fica como entregue; quem ainda está produzindo não", () => {
  const andamento = lerKanban(quadro([card("PD 00020", "PINTURA", "EM_PRODUCAO")], [card("PD 00021", "CORTE", "AGUARDANDO")]));
  assert.equal(aplicarEntregas(andamento, [{ pedido: "PD 00020" }, { pedido: "PD 00021" }, { pedido: "PD 00022" }, { pedido: "PD 00022" }, {}]), 2);
  assert.equal(andamento.get(20)?.situacao, "produzindo");
  assert.deepEqual(andamento.get(21), { situacao: "pronto", onde: "Entregue" });
  assert.deepEqual(andamento.get(22), { situacao: "pronto", onde: "Entregue" });
  assert.equal(aplicarEntregas(andamento, { erro: "x" }), 0);
});
