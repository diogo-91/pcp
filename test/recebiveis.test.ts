import assert from "node:assert/strict";
import { test } from "node:test";
import { openDatabase } from "../src/db";
import { RecebiveisService, centavos, somarPorPedido } from "../src/recebiveis";
import { PcpRepository } from "../src/repository";
import type { NomusLeitor } from "../src/sync";

const conta = (pedido: string, valor: string, saldo: string, vencimento: string, quitada = false, empresa = 3) => ({
  descricaoLancamento: `Pedido ${pedido} - Parcela 1 de 2`,
  valorReceber: valor,
  saldoReceber: saldo,
  valorRecebido: quitada ? valor : "0,00",
  dataVencimento: vencimento,
  status: quitada,
  idEmpresa: empresa,
});

const novo = (nomusId: number, numero: number) => ({ nomusId, numero, codigoPedido: `PD ${numero}`, clienteId: 1, clienteNome: "X", telefone: "", prazoEntrega: "2026-12-20" });

test("valor da Nomus vira centavos", () => {
  assert.equal(centavos("3.490,00"), 349000);
  assert.equal(centavos("0,50"), 50);
  assert.equal(centavos(undefined), 0);
});

test("soma as parcelas por pedido, separa o vencido e ignora outra empresa e outros pedidos", () => {
  const [a, b] = somarPorPedido(
    [2262, 2350],
    [
      conta("PD 02262", "1.320,00", "0,00", "27/10/2026", true),
      conta("PD 02262", "3.080,00", "3.080,00", "27/11/2026"),
      conta("PD 02262", "100,00", "100,00", "27/12/2026"),
      conta("PD 02262", "999,00", "999,00", "01/01/2026", false, 1),
      conta("PD 09999", "999,00", "999,00", "01/01/2026"),
    ],
    "2026-12-10"
  );
  assert.deepEqual(a, { numero: 2262, previsto: 450000, recebido: 132000, saldo: 318000, vencido: 308000, proximoVencimento: "2026-11-27", parcelas: 3 });
  assert.deepEqual(b, { numero: 2350, previsto: 0, recebido: 0, saldo: 0, vencido: 0, proximoVencimento: null, parcelas: 0 });
});

test("o serviço lê só os pedidos abertos, grava, e uma falha mantém o valor anterior", async () => {
  const repo = new PcpRepository(openDatabase(":memory:"));
  repo.inserirNovos([novo(1, 2262), novo(2, 2350)], "2026-12-01T00:00:00Z");
  repo.atualizarTratativa(2, { statusPcp: "ENCERRADO" }, "2026-12-01T00:00:00Z");
  let falhar = false;
  const chamadas: string[] = [];
  const nomus: NomusLeitor = {
    async get<T>(caminho: string) {
      chamadas.push(decodeURIComponent(caminho));
      if (falhar) throw new Error("fora do ar");
      return [conta("PD 02262", "10,00", "10,00", "20/12/2026")] as T;
    },
  };
  const servico = new RecebiveisService(nomus, repo, { agora: () => new Date("2026-12-10T12:00:00Z"), sleep: async () => {} });
  await servico.executar();
  assert.match(chamadas[0], /Pedido PD 02262\*/);
  assert.doesNotMatch(chamadas[0], /02350/);
  assert.equal(repo.pedidosPorEmissao()[0].recebivel?.saldo, 1000);

  falhar = true;
  await servico.executar();
  assert.match(servico.status().erro ?? "", /fora do ar/);
  assert.equal(repo.pedidosPorEmissao()[0].recebivel?.saldo, 1000);
});

test("relação mensal: com data de corte entram só os emitidos a partir dela; sem emissão fica de fora", () => {
  const db = openDatabase(":memory:");
  const repo = new PcpRepository(db);
  repo.inserirNovos([novo(1, 100), novo(2, 200), novo(3, 300)], "2026-12-01T00:00:00Z");
  const emitir = db.prepare("INSERT INTO pcp_pedido (nomus_pedido_id, numero_pedido, data_pedido, created_at, updated_at) VALUES (?, ?, ?, 'x', 'x')");
  emitir.run(1, 100, "2026-09-10");
  emitir.run(2, 200, "2026-09-11");
  assert.deepEqual(repo.pedidosPorEmissao("2026-09-11").map((p) => p.numero), [200]);
  assert.equal(repo.pedidosPorEmissao().length, 3);
});
