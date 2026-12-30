import { createHash, timingSafeEqual } from "node:crypto";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance } from "fastify";
import { fileURLToPath } from "node:url";
import { montarPedido, montarResumo, separarMuitoAtrasados } from "./apresentacao";
import { ACAO_STATUS, ATENDIMENTO_OPCOES, JANELA_EMISSAO_DASHBOARD_DIAS, STATUS_PCP, STATUS_PCP_FINAIS } from "./constants";
import { CAMINHO_CONSULTA_IA, registrarConsultaIa } from "./consulta-ia";
import { LimitadorPorJanela } from "./limite";
import { paginaInicial } from "./pagina";
import type { AvisosService } from "./avisos";
import { registrarAvisos } from "./avisos-http";
import { registrarProgramacao } from "./programacao/http";
import type { ProgramacaoService } from "./programacao/service";
import { registrarProblematicos } from "./problematicos-http";
import type { ProblematicosService } from "./problematicos";
import type { PlanejamentoService } from "./planejamento";
import { ONDE_CONCLUIDO, type FabricaService } from "./fabrica";
import type { ProgramacaoPcpService } from "./programacao-pcp";
import type { RecebiveisService } from "./recebiveis";
import { hojeEmSaoPaulo, somarDias } from "./prazo";
import { consultarPedidoPublico } from "./publico";
import type { PcpRepository } from "./repository";
import type { SyncService } from "./sync";
import type { TratativaPatch } from "./types";
import { validarPatch } from "./validation";

export interface AppDeps {
  repo: PcpRepository;
  sync: SyncService;
  /** Leitura da programação da produção (Planejamento do apontamento). Opcional: sem ele a coluna fica "não programado". */
  planejamento?: PlanejamentoService;
  /** Andamento na fábrica (setor de cada pedido) pelo quadro do apontamento. Opcional. */
  fabrica?: FabricaService;
  /** Prazo de entrega pela Programação PCP (serviço de pedidos). Opcional. */
  programacaoPcp?: ProgramacaoPcpService;
  /** Contas a receber dos pedidos abertos (relação mensal do dashboard). Opcional. */
  recebiveis?: RecebiveisService;
  /** Módulo Programação de Produção (opcional). */
  programacao?: ProgramacaoService;
  /** "Sincronizar este pedido" na gaveta da Programação: busca o pedido na Nomus e atualiza só ele. */
  sincronizarPedidoProgramacao?: (nomusPedidoId: number) => Promise<unknown>;
  /** Importação do histórico da planilha (upload do .xlsx na tela de configurações). */
  importarPlanilhaProgramacao?: (arquivo: Buffer, opcoes: { gravar: boolean; forcar: boolean }) => unknown;
  /** Agenda, painel, compras de terceiros, parafusos e calculadora (módulo Programação). */
  extrasProgramacao?: import("./programacao/extras").ExtrasService;
  /** Preenche observações vazias com as do pedido de venda da Nomus (rodada em segundo plano). */
  observacoesNomusProgramacao?: (iniciar: boolean) => unknown;
  /** Botão "Pedidos Problemáticos": pedidos urgentes, devoluções e clientes/defeitos. */
  problematicos?: ProblematicosService;
  /** Avisos de prazo e status ao cliente (tela "Avisos ao cliente"). Opcional. */
  avisos?: AvisosService;
  /** Vazio = sem autenticação (uso local). */
  accessToken: string;
  /** Segundo código, de perfil "consulta": só lê a Programação, sem telefone de clientes e sem editar. Vazio = não existe. */
  accessTokenConsulta?: string;
  /** Código da automação (n8n): protege só as rotas /api/problematicos/automacao/*. Vazio = desativada. */
  automacaoToken?: string;
  /** Código da IA do CRM: abre só a consulta de pedidos dela (ver consulta-ia.ts). Vazio = desativada. */
  consultaIaToken?: string;
  logger?: boolean;
  /** Relógio injetável para os testes. */
  agora?: () => Date;
  /** Consulta pública (site dos clientes). */
  publico?: {
    /** Origens autorizadas a chamar do navegador (CORS). Vazio = qualquer origem (o dado é público e sem credenciais). */
    origens?: string[];
    /** Consultas por visitante numa janela (padrão: 60 por minuto). */
    limite?: { maximo: number; janelaMs: number };
  };
  /**
   * Quantos proxies confiáveis ficam na frente do app (0 = nenhum). Só o IP anotado por eles vale para o limite de
   * consultas; o que o visitante escreve em X-Forwarded-For é ignorado (ele pode inventar esse valor).
   */
  trustProxyHops?: number;
}

/**
 * Confia nos primeiros `hops` servidores da cadeia (o que está colado no app é o de índice 0): o IP do visitante é o
 * primeiro endereço que NÃO é de um proxy confiável, ou seja, o que o último proxy confiável anotou. Endereços que o
 * visitante escreve em X-Forwarded-For ficam para trás e nunca são usados.
 */
const confiarNosProxies = (hops: number) => (hops > 0 ? (_endereco: string, indice: number) => indice < hops : false);

const hash = (valor: string) => createHash("sha256").update(valor).digest();

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { repo, sync, planejamento, fabrica, programacaoPcp, recebiveis, accessToken } = deps;
  const agora = deps.agora ?? (() => new Date());
  const app = Fastify({ logger: deps.logger ?? false, trustProxy: confiarNosProxies(deps.trustProxyHops ?? 0) });

  // Os dados têm nome e telefone de clientes: com ACCESS_TOKEN definido, toda a API (menos o health) exige o token.
  // Um segundo código (ACCESS_TOKEN_CONSULTA) dá o perfil "consulta": só lê a Programação, sem telefone e sem editar.
  if (accessToken) {
    const esperado = hash(accessToken);
    const esperadoConsulta = deps.accessTokenConsulta ? hash(deps.accessTokenConsulta) : null;
    app.addHook("onRequest", async (request, reply) => {
      const caminho = request.url.split("?")[0];
      // A consulta pública fica fora da senha de propósito: é o que o site dos clientes chama.
      if (!caminho.startsWith("/api/") || caminho === "/api/health" || caminho.startsWith("/api/publico/")) return;
      // A automação tem código próprio, conferido na própria rota (o n8n não usa o código de acesso da tela).
      if (caminho.startsWith("/api/problematicos/automacao/")) return;
      // A IA do CRM também: código próprio, conferido na rota.
      if (caminho === CAMINHO_CONSULTA_IA) return;

      const recebido = request.headers["x-pcp-token"];
      if (typeof recebido === "string" && timingSafeEqual(hash(recebido), esperado)) return;

      if (esperadoConsulta && typeof recebido === "string" && timingSafeEqual(hash(recebido), esperadoConsulta)) {
        request.perfil = "consulta";
        if (request.method !== "GET" || !caminho.startsWith("/api/programacao")) {
          return reply.code(403).send({ erro: "Seu acesso é somente leitura (Programação)." });
        }
        return;
      }
      return reply.code(401).send({ erro: "Não autorizado." });
    });
  }

  if (deps.problematicos) registrarProblematicos(app, deps.problematicos, deps.automacaoToken ?? "");
  if (deps.programacao) registrarProgramacao(app, deps.programacao, deps.sincronizarPedidoProgramacao, deps.importarPlanilhaProgramacao, deps.extrasProgramacao, deps.observacoesNomusProgramacao);
  else app.decorateRequest("perfil", "completo");

  if (deps.avisos) registrarAvisos(app, deps.avisos);
  registrarConsultaIa(app, repo, deps.consultaIaToken ?? "", agora);

  app.get("/api/health", async () => ({ ok: true }));

  // ---- Consulta pública: o site dos clientes chama esta rota (no lugar do Google Apps Script) ----
  const origensPublicas = deps.publico?.origens ?? [];
  const limitador = new LimitadorPorJanela(
    deps.publico?.limite?.maximo ?? 60,
    deps.publico?.limite?.janelaMs ?? 60_000,
    () => agora().getTime()
  );

  const permitirOrigem = (origem: string | undefined): string | null => {
    if (origensPublicas.length === 0) return "*";
    return origem && origensPublicas.includes(origem) ? origem : null;
  };

  app.options("/api/publico/pedido", async (request, reply) => {
    const origem = permitirOrigem(request.headers.origin);
    if (origem) {
      reply.header("Access-Control-Allow-Origin", origem).header("Access-Control-Allow-Methods", "GET, OPTIONS").header("Vary", "Origin");
    }
    return reply.code(204).send();
  });

  app.get("/api/publico/pedido", async (request, reply) => {
    const origem = permitirOrigem(request.headers.origin);
    if (origem) reply.header("Access-Control-Allow-Origin", origem).header("Vary", "Origin");

    if (!limitador.permitir(request.ip)) {
      return reply
        .code(429)
        .header("Retry-After", "60")
        .send({ success: false, message: "Muitas consultas seguidas. Tente novamente em instantes." });
    }

    // Resultado lógico (encontrou ou não) sempre com HTTP 200, como o script antigo: o site decide a mensagem pelo `success`.
    const { pedido } = request.query as { pedido?: string };
    reply.header("Cache-Control", "no-store");
    return consultarPedidoPublico(repo, pedido);
  });

  app.get("/api/pedidos", async (request) => {
    const { finalizados, antigos } = request.query as { finalizados?: string; antigos?: string };
    const hoje = hojeEmSaoPaulo(agora());
    const listados = repo.listar({ incluirFinalizados: finalizados === "1" }).map((row) => montarPedido(row, hoje));
    // Produção concluída sai da lista (o status não muda: se o apontamento reabrir uma etapa, o pedido volta).
    const todos = finalizados === "1" ? listados : listados.filter((p) => p.fabricaOnde !== ONDE_CONCLUIDO);

    // Por padrão, pedido muito atrasado (90+ dias) some do painel: ?antigos=1 traz de volta pra quem precisar.
    const { visiveis, ocultos } = separarMuitoAtrasados(todos);
    const pedidos = antigos === "1" ? todos : visiveis;

    return {
      hoje,
      pedidos,
      // Fora do objeto do pedido: assim a resposta de uma edição não apaga a data na tela.
      emissao: repo.datasDeEmissao(),
      ocultosMuitoAtrasados: ocultos.length,
      ocultosConcluidos: listados.length - todos.length,
      resumo: montarResumo(pedidos),
      opcoes: {
        statusPcp: STATUS_PCP,
        atendimento: ATENDIMENTO_OPCOES,
        acaoStatus: ACAO_STATUS,
        finais: STATUS_PCP_FINAIS,
      },
      sync: sync.status(),
      planejamento: planejamento?.status() ?? { configurado: false, ultimaTentativa: null, ultimoSucesso: null, erro: null, pedidosProgramados: 0 },
      fabrica: fabrica?.status() ?? { configurado: false, ultimaTentativa: null, ultimoSucesso: null, erro: null },
      programacaoPcp: programacaoPcp?.status() ?? { configurado: false, ultimaTentativa: null, ultimoSucesso: null, erro: null },
    };
  });

  /**
   * Edição em massa (tudo ou nada). Dois formatos:
   *  - { ids: [..], patch: {..}, somarDias?: n }  -> o mesmo patch em todos (e/ou desloca o prazo de entrega de cada um);
   *  - { itens: [{ id, patch }] }                  -> um patch por pedido (é o que o "Desfazer" usa).
   */
  app.post("/api/pedidos/lote", async (request, reply) => {
    const corpo = request.body as Record<string, unknown> | null;
    if (typeof corpo !== "object" || corpo === null || Array.isArray(corpo)) return reply.code(400).send({ erro: "O corpo deve ser um objeto JSON." });

    const idValido = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;
    const itens: Array<{ nomusId: number; patch: TratativaPatch }> = [];
    let deslocamento: number | null = null;

    if (corpo.somarDias !== undefined) {
      const d = corpo.somarDias;
      if (typeof d !== "number" || !Number.isInteger(d) || d === 0 || Math.abs(d) > 365) {
        return reply.code(400).send({ erro: "somarDias deve ser um número inteiro, diferente de zero, entre -365 e 365." });
      }
      deslocamento = d;
    }

    if (Array.isArray(corpo.itens)) {
      if (corpo.itens.length === 0 || corpo.itens.length > 1000) return reply.code(400).send({ erro: "Informe de 1 a 1000 pedidos." });
      for (const x of corpo.itens as Array<{ id?: unknown; patch?: unknown }>) {
        if (!idValido(x?.id)) return reply.code(400).send({ erro: "Id de pedido inválido." });
        const v = validarPatch(x.patch);
        if (!v.ok) return reply.code(400).send({ erro: `Pedido ${x.id}: ${v.erro}` });
        itens.push({ nomusId: x.id, patch: v.patch });
      }
    } else {
      const ids = corpo.ids;
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > 1000 || !ids.every(idValido)) {
        return reply.code(400).send({ erro: "Informe de 1 a 1000 ids de pedido." });
      }
      let patch: TratativaPatch = {};
      if (corpo.patch !== undefined) {
        const v = validarPatch(corpo.patch);
        if (!v.ok) return reply.code(400).send({ erro: v.erro });
        patch = v.patch;
      } else if (deslocamento === null) {
        return reply.code(400).send({ erro: "Informe o que alterar (patch ou somarDias)." });
      }
      if (deslocamento !== null && "prazoEntrega" in patch) {
        return reply.code(400).send({ erro: "Use prazoEntrega OU somarDias, não os dois." });
      }
      for (const id of new Set(ids as number[])) itens.push({ nomusId: id, patch });
    }

    const r = repo.atualizarEmLote(itens, deslocamento, agora().toISOString());
    if ("faltando" in r) return reply.code(404).send({ erro: `Pedido ${r.faltando} não encontrado: nada foi alterado.` });

    const hoje = hojeEmSaoPaulo(agora());
    return { atualizados: r.pedidos.length, semPrazo: r.semPrazo, pedidos: r.pedidos.map((row) => montarPedido(row, hoje)) };
  });

  // Relação dos pedidos abertos por mês de emissão, com prazo e contas a receber (dashboard).
  app.get("/api/pedidos/mensal", async () => ({
    dias: JANELA_EMISSAO_DASHBOARD_DIAS,
    pedidos: repo.pedidosPorEmissao(somarDias(hojeEmSaoPaulo(agora()), -JANELA_EMISSAO_DASHBOARD_DIAS) ?? undefined),
    recebiveis: recebiveis?.status() ?? { executando: false, ultimoSucesso: null, erro: null },
  }));

  app.patch("/api/pedidos/:id", async (request, reply) => {
    const id = Number((request.params as { id: string }).id);
    if (!Number.isInteger(id)) return reply.code(400).send({ erro: "Id inválido." });

    const validacao = validarPatch(request.body);
    if (!validacao.ok) return reply.code(400).send({ erro: validacao.erro });

    const atualizado = repo.atualizarTratativa(id, validacao.patch, agora().toISOString());
    if (!atualizado) return reply.code(404).send({ erro: "Pedido não encontrado." });

    return montarPedido(atualizado, hojeEmSaoPaulo(agora()));
  });

  app.get("/api/sync", async () => sync.status());

  // Dispara a sincronização em segundo plano (pode levar minutos por causa do rate limit da Nomus).
  app.post("/api/sync", async (_request, reply) => {
    const jaExecutando = sync.executando();
    if (!jaExecutando) void sync.executar("manual");
    void fabrica?.executar();
    void programacaoPcp?.executar();
    void recebiveis?.executar();
    void planejamento?.executar(); // roda em segundo plano (~13 s): o clique também atualiza as datas de produção
    return reply.code(202).send({ executando: true, jaEstavaExecutando: jaExecutando });
  });

  const pastaPublica = fileURLToPath(new URL("../public", import.meta.url));

  // A página inicial sai por aqui (não pelo servidor de arquivos) para pedir cada arquivo da tela com um código de
  // versão: ver pagina.ts. `no-cache` obriga o navegador a revalidar o HTML, então ele nunca fica preso a uma versão velha.
  const enviarPagina = async (_request: unknown, reply: import("fastify").FastifyReply) =>
    reply.header("Cache-Control", "no-cache").type("text/html; charset=utf-8").send(paginaInicial(pastaPublica));
  app.get("/", enviarPagina);
  app.get("/index.html", enviarPagina);

  await app.register(fastifyStatic, { root: pastaPublica, index: false });

  return app;
}
