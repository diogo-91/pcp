import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "../src/app";
import { AvisosService, dentroDoHorario, textoDoAviso } from "../src/avisos";
import { CrmMensagens, telefoneInternacional } from "../src/avisos-crm";
import { AvisosRepo } from "../src/avisos-repo";
import { openDatabase } from "../src/db";
import { PcpRepository } from "../src/repository";
import { SyncService } from "../src/sync";

const MIN = 60_000;
const SEGUNDA_10H = "2026-11-30T13:00:00.000Z";
type Resposta = { status?: number; corpo?: unknown; cabecalhos?: Record<string, string> } | Error;

function montar({ ativo = true, protegido = true, pedidos = 1 } = {}) {
  const db = openDatabase(":memory:");
  const repo = new PcpRepository(db);
  repo.inserirNovos(
    Array.from({ length: pedidos }, (_, i) => ({
      nomusId: i + 1, numero: 100 + i, codigoPedido: `PD ${100 + i}`, clienteId: 1, clienteNome: `Cliente ${i}`, telefone: `+55 15 9999900${String(i).padStart(2, "0")}`, prazoEntrega: "2026-12-10",
    })),
    SEGUNDA_10H
  );
  const relogio = { agora: new Date(SEGUNDA_10H) };
  const chamadas: Array<{ url: string; chave: string; auth: string; corpo: { phone_number: string; body: string; metadata: unknown } }> = [];
  const respostas: Resposta[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const h = init?.headers as Record<string, string>;
    chamadas.push({ url: String(url), chave: h["Idempotency-Key"], auth: h.Authorization, corpo: JSON.parse(String(init?.body)) });
    const r = respostas.shift() ?? { status: 201, corpo: { data: { id: `m${chamadas.length}`, status: "sent" } } };
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.corpo ?? {}), { status: r.status, headers: r.cabecalhos });
  }) as typeof fetch;
  const opcoes = { ativo, protegido };
  const servico = new AvisosService(repo, new AvisosRepo(db), new CrmMensagens({ url: "https://crm.test/", token: "dsk_x", fetchImpl }), {
    get ativo() { return opcoes.ativo; },
    get protegido() { return opcoes.protegido; },
    agora: () => relogio.agora, sleep: async () => {},
  });
  const eventos = () => db.prepare("SELECT nomus_id, campo, valor_antigo, valor_novo, origem, primeira_programacao FROM pedido_evento ORDER BY id").all() as Array<Record<string, unknown>>;
  return {
    db, repo, servico, chamadas, respostas, opcoes, relogio, eventos,
    /** O gatilho grava a hora real: aqui ela passa a ser a do relógio do teste. */
    mudar(fn: () => unknown) {
      const antes = (db.prepare("SELECT COALESCE(MAX(id), 0) AS n FROM pedido_evento").get() as { n: number }).n;
      fn();
      db.prepare("UPDATE pedido_evento SET em = ? WHERE id > ?").run(relogio.agora.toISOString(), antes);
    },
    async passar(minutos: number) {
      relogio.agora = new Date(relogio.agora.getTime() + minutos * MIN);
      await servico.executar();
    },
    prazo(id: number, data: string | null) { this.mudar(() => repo.atualizarTratativa(id, { prazoEntrega: data }, relogio.agora.toISOString())); },
    situacao(id: number, st: string) { this.mudar(() => repo.atualizarTratativa(id, { statusPcp: st as never }, relogio.agora.toISOString())); },
    programar(dias: Record<number, string>, prazo: (d: string) => string = (d) => d) {
      this.mudar(() => repo.aplicarProgramacaoPcp(new Map(Object.entries(dias).map(([n, d]) => [Number(n), d])), prazo));
    },
    ultimos: () => servico.listar().map((a) => [a.numero, a.campo, a.situacao, a.motivo]),
  };
}

test("todo caminho que muda prazo ou status dispara o evento; gravar o mesmo valor, outro campo ou desfazer a gravação, não", () => {
  const m = montar({ pedidos: 3 });
  const T = "2026-11-30T14:00:00.000Z";
  m.repo.atualizarTratativa(1, { prazoEntrega: "2026-12-15" }, T); // tela
  m.repo.atualizarEmLote([{ nomusId: 1, patch: {} }, { nomusId: 2, patch: {} }], 2, "2026-11-30T14:05:00.000Z"); // lote
  m.repo.aplicarProgramacaoPcp(new Map([[102, "2026-12-20"]]), () => "2026-12-28"); // Programação PCP
  m.repo.aplicarFabrica(new Map([[101, { situacao: "produzindo", onde: "Corte" }]]), T, () => "EM PRODUÇÃO"); // fábrica
  m.repo.encerrarPeloNomus(3, "ENCERRADO"); // Nomus
  assert.deepEqual(m.eventos().map((e) => Object.values(e)), [
    [1, "prazo", "2026-12-10", "2026-12-15", "tela", 0],
    [1, "prazo", "2026-12-15", "2026-12-17", "tela", 0],
    [2, "prazo", "2026-12-10", "2026-12-12", "tela", 0],
    [3, "prazo", "2026-12-10", "2026-12-28", "automatico", 1],
    [2, "status", "PEDIDO LIBERADO", "EM PRODUÇÃO", "automatico", 0],
    [3, "status", "PEDIDO LIBERADO", "ENCERRADO", "automatico", 0],
  ]);

  m.repo.atualizarTratativa(1, { prazoEntrega: "2026-12-17", atendimento: "Em Analise" }, "2026-11-30T15:00:00.000Z");
  m.repo.atualizarTratativa(1, { responsavel: "x" }, "2026-11-30T15:01:00.000Z");
  assert.throws(() => m.repo.transacao(() => { m.repo.atualizarTratativa(1, { prazoEntrega: "2027-01-01" }, T); throw new Error("desfaz"); }));
  assert.equal(m.eventos().length, 6);
});

test("prazo e status viram mensagem depois de 30 minutos, uma vez só, sem nome do cliente", async () => {
  const m = montar();
  await m.servico.executar();
  m.prazo(1, "2026-12-21");
  m.situacao(1, "EM PRODUÇÃO");
  await m.passar(29);
  assert.equal(m.chamadas.length, 0);
  await m.passar(1);
  assert.deepEqual(m.chamadas.map((c) => c.corpo.body), [
    "Olá! Aqui é da Gferro. O prazo de entrega do seu pedido 100 mudou para 21/12/2026.",
    "Olá! Aqui é da Gferro. Seu pedido 100 entrou em produção.",
  ]);
  assert.equal(m.chamadas[0].url, "https://crm.test/api/v1/messages");
  assert.equal(m.chamadas[0].auth, "Bearer dsk_x");
  assert.equal(m.chamadas[0].corpo.phone_number, "+5515999990000");
  assert.match(m.chamadas[0].chave, /^[0-9a-f-]{36}$/);
  assert.notEqual(m.chamadas[0].chave, m.chamadas[1].chave);
  assert.doesNotMatch(JSON.stringify(m.chamadas), /Cliente/);
  await m.passar(60);
  assert.equal(m.chamadas.length, 2);
});

test("correção dentro da espera: vale o último valor; voltou ao original, não avisa", async () => {
  const m = montar({ pedidos: 2 });
  await m.servico.executar();
  m.prazo(1, "2026-12-21");
  m.prazo(2, "2026-12-21");
  await m.passar(20);
  m.prazo(1, "2026-12-22");
  m.prazo(2, "2026-12-10");
  await m.passar(20);
  assert.equal(m.chamadas.length, 0, "a espera recomeça na última mudança");
  await m.passar(10);
  assert.deepEqual(m.chamadas.map((c) => c.corpo.body.slice(-11)), ["22/12/2026."]);
  assert.deepEqual(m.ultimos(), [[101, "prazo", "descartado", "desfeito"], [100, "prazo", "enviado", null]]);
});

test("envio desligado (padrão), sem CRM ou sem senha no PCP: registra e nunca envia, nem depois de ligar", async () => {
  const m = montar({ ativo: false });
  m.prazo(1, "2026-12-21");
  await m.passar(31);
  assert.deepEqual(m.ultimos(), [[100, "prazo", "descartado", "envio_desligado"]]);
  m.prazo(1, "2026-12-22"); // assenta só depois de ligar, mas aconteceu antes
  await m.passar(5);
  m.opcoes.ativo = true;
  m.opcoes.protegido = false;
  await m.passar(5);
  assert.match(m.servico.porQueDesligado()!, /sem senha/);
  m.opcoes.protegido = true;
  await m.passar(5);
  await m.passar(40);
  assert.equal(m.servico.porQueDesligado(), null);
  assert.equal(m.chamadas.length, 0);
  m.prazo(1, "2026-12-23");
  await m.passar(30);
  assert.equal(m.chamadas.length, 1);

  // Desligar com aviso na fila também o descarta.
  m.respostas.push({ status: 503 });
  m.prazo(1, "2026-12-28");
  await m.passar(30);
  m.opcoes.ativo = false;
  await m.passar(1);
  m.opcoes.ativo = true;
  await m.passar(1);
  assert.equal(m.chamadas.length, 2, "só a tentativa que o CRM não aceitou");
  assert.match(new AvisosService(m.repo, new AvisosRepo(m.db), new CrmMensagens({ url: "", token: "" }), { ativo: true, protegido: true }).porQueDesligado()!, /CRM_URL/);
});

test("primeira programação não avisa; a reprogramação avisa, mesmo que o pedido tenha saído do calendário", async () => {
  const m = montar();
  await m.servico.executar();
  m.programar({ 100: "2026-12-18" });
  await m.passar(31);
  assert.deepEqual(m.ultimos()[0], [100, "prazo", "descartado", "primeira_programacao"]);
  m.programar({ 999: "2026-12-18" }); // saiu do calendário: o prazo fica
  await m.passar(31);
  m.programar({ 100: "2026-12-22" });
  await m.passar(31);
  assert.equal(m.chamadas.length, 1);
  assert.match(m.chamadas[0].corpo.body, /22\/12\/2026/);
});

test("prazo: primeiro prazo, prazo apagado, prazo passado e pedido encerrado não avisam", async () => {
  const m = montar({ pedidos: 4 });
  m.db.exec("UPDATE pedidos SET prazo_entrega = NULL WHERE nomus_id = 1; UPDATE pedidos SET status_pcp = 'ENCERRADO' WHERE nomus_id = 4; DELETE FROM pedido_evento");
  await m.servico.executar();
  m.prazo(1, "2026-12-21");
  m.prazo(2, null);
  m.prazo(3, "2026-11-20");
  m.prazo(4, "2026-12-21");
  await m.passar(31);
  assert.deepEqual(m.ultimos().map((a) => a[3]).sort(), ["pedido_finalizado", "prazo_passado", "primeiro_prazo", "sem_prazo"]);
  assert.equal(m.chamadas.length, 0);
});

test("status: só avança, só os três combinados e cada um uma vez", async () => {
  const m = montar();
  await m.servico.executar();
  for (const [st, motivo] of [
    ["AGUARDANDO MEDIDA", "status_sem_aviso"], ["EXPEDIÇÃO", null], ["EM PRODUÇÃO", "voltou"], ["EXPEDIÇÃO", "repetido"], ["ROTA DE ENTREGA", null], ["ENCERRADO", "status_sem_aviso"],
  ] as const) {
    m.situacao(1, st);
    await m.passar(31);
    assert.equal(m.ultimos()[0][3], motivo, st);
  }
  assert.deepEqual(m.chamadas.map((c) => c.corpo.body.slice(23)), ["Seu pedido 100 ficou pronto e está na expedição.", "Seu pedido 100 saiu para entrega."]);
  assert.equal(textoDoAviso({ numero: 1, campo: "status", valorNovo: "ENCERRADO" }), null);
});

test("mais de 10 juntos: segura todos até a equipe decidir; 10 passam", async () => {
  const m = montar({ pedidos: 21 });
  await m.servico.executar();
  m.mudar(() => m.repo.atualizarEmLote(Array.from({ length: 11 }, (_, i) => ({ nomusId: i + 1, patch: {} })), 3, m.relogio.agora.toISOString()));
  await m.passar(31);
  assert.equal(m.chamadas.length, 0);
  assert.equal(m.servico.status().contagem.segurado, 11);
  const ids = m.servico.listar().map((a) => a.id);
  assert.equal(m.servico.liberar(ids.slice(0, 2)), 2);
  assert.equal(m.servico.naoEnviar(ids.slice(1, 11)), 9, "o que já foi liberado não muda");
  await m.passar(1);
  assert.equal(m.chamadas.length, 2);
  m.mudar(() => m.repo.atualizarEmLote(Array.from({ length: 10 }, (_, i) => ({ nomusId: i + 12, patch: {} })), 3, m.relogio.agora.toISOString()));
  await m.passar(31);
  assert.equal(m.chamadas.length, 12);
});

test("fora do horário espera; se o status andou à noite, só o último vale", async () => {
  assert.equal(dentroDoHorario(new Date("2026-11-30T10:59:00Z")), false); // 7h59
  assert.equal(dentroDoHorario(new Date("2026-11-30T11:00:00Z")), true); // 8h
  assert.equal(dentroDoHorario(new Date("2026-11-30T20:59:00Z")), true); // 17h59
  assert.equal(dentroDoHorario(new Date("2026-11-30T21:00:00Z")), false); // 18h
  assert.equal(dentroDoHorario(new Date("2026-11-28T14:00:00Z")), false); // sábado
  assert.equal(dentroDoHorario(new Date("2026-12-25T14:00:00Z")), false); // Natal
  assert.equal(dentroDoHorario(new Date("2026-12-01T14:00:00Z"), new Set(["2026-12-01"])), false); // feriado cadastrado

  const m = montar();
  await m.servico.executar();
  m.relogio.agora = new Date("2026-11-30T21:30:00Z");
  m.situacao(1, "EXPEDIÇÃO");
  await m.passar(31);
  assert.deepEqual(m.ultimos()[0].slice(2), ["na_fila", null]);
  m.relogio.agora = new Date("2026-12-01T10:50:00Z");
  m.situacao(1, "ROTA DE ENTREGA");
  await m.passar(15); // 8h05: a mudança nova ainda não assentou, e a antiga já não vale
  assert.equal(m.chamadas.length, 0);
  await m.passar(20);
  assert.deepEqual(m.chamadas.map((c) => c.corpo.body.slice(-18)), ["saiu para entrega."]);
});

test("aviso que não chegou a sair não conta: voltar ao valor que o cliente conhece não avisa", async () => {
  const m = montar();
  await m.servico.executar();
  m.relogio.agora = new Date("2026-11-30T21:30:00Z");
  m.prazo(1, "2026-12-21");
  await m.passar(31);
  m.prazo(1, "2026-12-10");
  await m.passar(31);
  assert.deepEqual(m.ultimos().map((a) => a[3]), ["desfeito", "superado"]);
});

test("CRM fora do ar: fica na fila e repete com a mesma chave; sem confirmação por quase 24 h, desiste em vez de arriscar duplicar", async () => {
  const m = montar();
  await m.servico.executar();
  m.prazo(1, "2026-12-21");
  m.respostas.push(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }), { status: 502 });
  await m.passar(31);
  assert.match(m.servico.status().erro!, /ECONNREFUSED/);
  assert.equal((m.db.prepare("SELECT tentativa_em FROM pedido_aviso").get() as { tentativa_em: unknown }).tentativa_em, null, "a conexão nem abriu");
  await m.passar(1);
  await m.passar(1);
  assert.equal(m.chamadas.length, 3);
  assert.equal(new Set(m.chamadas.map((c) => c.chave)).size, 1);
  assert.deepEqual(m.ultimos()[0].slice(2), ["enviado", null]);
  assert.equal(m.servico.status().erro, null);

  m.prazo(1, "2026-12-22");
  m.respostas.push({ status: 500 });
  await m.passar(31);
  await m.passar(24 * 60);
  assert.equal(m.chamadas.length, 4);
  assert.deepEqual(m.ultimos()[0].slice(2), ["falhou", "sem_confirmacao"]);
});

test("respostas do CRM: chave errada para tudo, limite espera, contato bloqueado só afeta aquele aviso", async () => {
  const m = montar({ pedidos: 2 });
  await m.servico.executar();
  m.prazo(1, "2026-12-21");
  m.prazo(2, "2026-12-21");
  m.respostas.push(
    { status: 401, corpo: { error: { code: "unauthenticated" } } },
    { status: 429, corpo: { error: { code: "rate_limited" } }, cabecalhos: { "Retry-After": "300" } },
    { status: 403, corpo: { error: { code: "forbidden", message: "Contato bloqueou o atendimento." } } }
  );
  await m.passar(31);
  assert.equal(m.chamadas.length, 1);
  assert.match(m.servico.status().erro!, /chave de acesso/);
  await m.passar(1);
  await m.passar(4);
  assert.equal(m.chamadas.length, 2, "respeita os 5 minutos pedidos");
  await m.passar(2);
  assert.equal(m.chamadas.length, 4);
  assert.deepEqual(m.ultimos(), [[101, "prazo", "enviado", null], [100, "prazo", "falhou", "recusado"]]);
  assert.match(m.servico.listar()[1].detalhe!, /bloqueou/);
});

test("aviso parado por mais de 5 dias vence", async () => {
  const m = montar();
  await m.servico.executar();
  m.prazo(1, "2026-12-21");
  m.respostas.push({ status: 401 });
  await m.passar(31);
  await m.passar(5 * 24 * 60);
  assert.deepEqual(m.ultimos()[0].slice(2), ["descartado", "vencido"]);
});

test("telefone: só número completo; na dúvida não envia", async () => {
  assert.equal(telefoneInternacional("+55 15 999990000"), "+5515999990000");
  assert.equal(telefoneInternacional("+55 15 32220000"), "+551532220000");
  assert.equal(telefoneInternacional("(15) 999990000"), "+5515999990000");
  for (const ruim of ["", "(15) 99999-000", "(15) 9999900_", "99999-0000", "+55 999990000"]) assert.equal(telefoneInternacional(ruim), null, ruim);
  const m = montar();
  m.db.exec("UPDATE pedidos SET telefone = '(15) 99999-000'");
  await m.servico.executar();
  m.prazo(1, "2026-12-21");
  await m.passar(31);
  assert.deepEqual(m.ultimos()[0].slice(2), ["descartado", "sem_telefone"]);
});

test("rotas: exigem o código de acesso, validam a lista e não mostram telefone nem chave", async () => {
  const m = montar({ pedidos: 11 });
  await m.servico.executar();
  m.mudar(() => m.repo.atualizarEmLote(Array.from({ length: 11 }, (_, i) => ({ nomusId: i + 1, patch: {} })), 3, m.relogio.agora.toISOString()));
  await m.passar(31);
  const sync = new SyncService({ get: async () => [] as never }, m.repo, { statusLiberado: 2 });
  const app = await buildApp({ repo: m.repo, sync, accessToken: "codigo-da-tela", avisos: m.servico });
  const headers = { "x-pcp-token": "codigo-da-tela" };
  assert.equal((await app.inject({ url: "/api/avisos" })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: "/api/avisos/liberar", payload: { ids: [1] } })).statusCode, 401);
  const r = await app.inject({ url: "/api/avisos", headers });
  assert.equal(r.json().avisos.length, 11);
  assert.equal(r.json().envio.ligado, true);
  assert.doesNotMatch(r.body, /99999|"chave"/);
  for (const ids of [undefined, [], ["1"], [0], [1.5]]) {
    assert.equal((await app.inject({ method: "POST", url: "/api/avisos/liberar", headers, payload: { ids } })).statusCode, 400);
  }
  assert.deepEqual((await app.inject({ method: "POST", url: "/api/avisos/liberar", headers, payload: { ids: [1, 1, 2] } })).json(), { alterados: 2 });
  assert.deepEqual((await app.inject({ method: "POST", url: "/api/avisos/nao-enviar", headers, payload: { ids: [2, 3] } })).json(), { alterados: 1 });
  await app.close();
});
