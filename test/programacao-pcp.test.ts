import assert from "node:assert/strict";
import { test } from "node:test";
import { openDatabase } from "../src/db";
import { ProgramacaoPcpService, lerProgramacao, somarDiasUteis } from "../src/programacao-pcp";
import { PcpRepository } from "../src/repository";
import type { PedidoNomus } from "../src/types";

const agora = () => new Date("2026-12-17T12:00:00Z");
const pedido = (nomusId: number, numero: number): PedidoNomus => ({
  nomusId, numero, codigoPedido: `PD ${numero}`, clienteId: 1, clienteNome: `Cliente ${numero}`, telefone: "", prazoEntrega: "2026-12-21",
});
const semana = (dia: string, ...numeros: number[]) => ({ semanas: [{ dias: [{ dia, pedidos: numeros.map((numero) => ({ numero })) }] }] });
const fetchCom = (porMes: Record<string, unknown>, chamadas: string[] = []) =>
  (async (url: string | URL | Request, init?: RequestInit) => {
    chamadas.push(`${url} ${(init?.headers as Record<string, string>)["X-Pedidos-Token"]}`);
    return new Response(JSON.stringify(porMes[String(url).slice(-7)] ?? { semanas: [] }));
  }) as typeof fetch;

test("5 dias úteis pulam fim de semana, feriado nacional, Sexta-feira Santa e feriado cadastrado", () => {
  assert.equal(somarDiasUteis("2026-12-14", 5), "2026-12-21");
  assert.equal(somarDiasUteis("2026-12-21", 5), "2026-12-29"); // Natal
  assert.equal(somarDiasUteis("2026-04-01", 5), "2026-04-09"); // Sexta-feira Santa em 03/04
  assert.equal(somarDiasUteis("2026-12-14", 5, new Set(["2026-12-16"])), "2026-12-22");
});

test("pedido dividido vale o último dia; quem saiu da carteira não entra", () => {
  const corpo = { semanas: [{ dias: [
    { dia: "2026-12-18", pedidos: [{ numero: 10 }, { numero: 11, foraDaCarteira: true }] },
    { dia: "2026-12-21", pedidos: [{ numero: 10 }] },
  ] }] };
  assert.deepEqual([...lerProgramacao(corpo)], [[10, "2026-12-21"]]);
});

test("prazo de entrega segue o dia programado nos 3 meses; sem programação o prazo fica", async () => {
  const repo = new PcpRepository(openDatabase(":memory:"));
  for (const [id, n] of [[1, 10], [2, 11], [3, 12]]) repo.inserirNovos([pedido(id, n)], agora().toISOString());
  const chamadas: string[] = [];
  const porMes: Record<string, unknown> = { "2026-12": semana("2026-12-18", 10), "2027-01": semana("2027-01-04", 11) };
  const servico = new ProgramacaoPcpService(repo, { url: "http://pedidos-pcp:3300/", token: "t", fetchImpl: fetchCom(porMes, chamadas), agora });

  await servico.executar();
  assert.equal(servico.status().erro, null);
  assert.deepEqual(chamadas.map((c) => c.split("mes=")[1]), ["2026-12 t", "2027-01 t", "2027-02 t"]);
  const ler = (id: number) => [repo.buscar(id)?.programadoPcp, repo.buscar(id)?.prazoEntrega];
  assert.deepEqual(ler(1), ["2026-12-18", "2026-12-28"]);
  assert.deepEqual(ler(2), ["2027-01-04", "2027-01-11"]);
  assert.deepEqual(ler(3), [null, "2026-12-21"]);

  // Saiu da programação: mantém o último prazo, mas volta a ser editável.
  delete porMes["2027-01"];
  await servico.executar();
  assert.deepEqual(ler(2), [null, "2027-01-11"]);
});

test("falha ou programação vazia não mexe nos prazos", async () => {
  const repo = new PcpRepository(openDatabase(":memory:"));
  repo.inserirNovos([pedido(1, 10)], agora().toISOString());
  for (const fetchImpl of [fetchCom({}), (async () => new Response("", { status: 401 })) as typeof fetch]) {
    const servico = new ProgramacaoPcpService(repo, { url: "http://x", fetchImpl, agora });
    await servico.executar();
    assert.ok(servico.status().erro);
    assert.equal(repo.buscar(1)?.prazoEntrega, "2026-12-21");
  }
  assert.equal(new ProgramacaoPcpService(repo, { url: "" }).configurado(), false);
});

test("prazo digitado à mão vale sobre a programação; limpar volta ao automático", async () => {
  const repo = new PcpRepository(openDatabase(":memory:"));
  repo.inserirNovos([pedido(1, 10)], agora().toISOString());
  const servico = new ProgramacaoPcpService(repo, { url: "http://x", fetchImpl: fetchCom({ "2026-12": semana("2026-12-07", 10) }), agora });

  repo.atualizarTratativa(1, { prazoEntrega: "2026-12-21" }, agora().toISOString());
  await servico.executar();
  assert.deepEqual([repo.buscar(1)?.prazoEntrega, repo.buscar(1)?.prazoFixo], ["2026-12-21", true]);

  repo.atualizarTratativa(1, { prazoEntrega: null }, agora().toISOString());
  await servico.executar();
  assert.deepEqual([repo.buscar(1)?.prazoEntrega, repo.buscar(1)?.prazoFixo], ["2026-12-14", false]);
});
