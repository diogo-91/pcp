import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "../src/app";
import { openDatabase } from "../src/db";
import { ONDE_CONCLUIDO, statusPelaFabrica } from "../src/fabrica";
import { PcpRepository } from "../src/repository";

test("pedido com produção concluída sai da lista, fica no banco e volta se for reaberto", async () => {
  const repo = new PcpRepository(openDatabase(":memory:"));
  const pedido = (nomusId: number, numero: number) => ({ nomusId, numero, codigoPedido: `PD ${numero}`, clienteId: 1, clienteNome: "C", telefone: "", prazoEntrega: null });
  repo.inserirNovos([pedido(1, 10), pedido(2, 11)], "2026-12-17T12:00:00.000Z");
  const app = await buildApp({ repo, sync: { status: () => ({}), executando: () => false } as never, accessToken: "" });
  const listar = async (q = "") => (await app.inject(`/api/pedidos${q}`)).json() as { pedidos: Array<{ numero: number }>; ocultosConcluidos: number };
  const gravar = (onde: string) => repo.aplicarFabrica(new Map([[10, { situacao: "pronto", onde }]]), "2026-12-17T12:00:00.000Z", statusPelaFabrica);

  gravar(ONDE_CONCLUIDO);
  assert.deepEqual((await listar()).pedidos.map((p) => p.numero), [11]);
  assert.equal((await listar()).ocultosConcluidos, 1);
  assert.equal((await listar("?finalizados=1")).pedidos.length, 2);
  assert.ok(repo.buscar(1));

  gravar("Expedição");
  assert.equal((await listar()).pedidos.length, 2);
  await app.close();
});
