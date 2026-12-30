import { dirname, join } from "node:path";
import { buildApp } from "./app";
import { AvisosService } from "./avisos";
import { CrmMensagens } from "./avisos-crm";
import { AvisosRepo } from "./avisos-repo";
import { loadConfigFromEnvFile, problemasDeConfiguracao } from "./config";
import { openDatabase } from "./db";
import { NomusClient } from "./nomus";
import { PlanejamentoService, montarEndpoint } from "./planejamento";
import { FabricaService } from "./fabrica";
import { ProgramacaoPcpService } from "./programacao-pcp";
import { RecebiveisService } from "./recebiveis";
import { ExtrasService } from "./programacao/extras";
import { importarDeArquivo } from "./programacao/importacao";
import { ProgramacaoRepository } from "./programacao/repo";
import { ProgramacaoService } from "./programacao/service";
import { ProgramacaoSync } from "./programacao/sync";
import { ProblematicosService } from "./problematicos";
import { PcpRepository } from "./repository";
import { SyncService, type Logger } from "./sync";

const config = loadConfigFromEnvFile();

const problemas = problemasDeConfiguracao(config);
if (problemas.length > 0) {
  console.error("O servidor não vai subir: configuração de produção incompleta.");
  for (const problema of problemas) console.error(`  - ${problema}`);
  process.exit(1);
}

const db = openDatabase(config.databaseFile);
const repo = new PcpRepository(db);
repo.encerrarSyncsOrfaos(new Date().toISOString());

const log: Logger = {
  info: (mensagem) => console.log(`[sync] ${mensagem}`),
  warn: (mensagem) => console.warn(`[sync] ${mensagem}`),
};

const nomus = new NomusClient({
  baseUrl: config.nomusBaseUrl,
  token: config.nomusToken,
  timeoutMs: config.nomusTimeoutMs,
});

const progRepo = new ProgramacaoRepository(db);
const progLog: Logger = { info: (m) => console.log(`[programacao] ${m}`), warn: (m) => console.warn(`[programacao] ${m}`) };
const progSync = new ProgramacaoSync(nomus, progRepo, {
  statusLiberado: config.nomusStatusLiberado,
  statusCancelado: config.nomusStatusCancelado,
  log: progLog,
});

const progServico = new ProgramacaoService(progRepo);

const sync = new SyncService(nomus, repo, {
  statusLiberado: config.nomusStatusLiberado,
  diasExtraEntrega: config.entregaDiasExtra,
  programacao: progSync,
  log,
});

if (config.planejamentoUrl && montarEndpoint(config.planejamentoUrl) === null) {
  console.error(`[planejamento] PLANEJAMENTO_URL inválida ("${config.planejamentoUrl}"): use um endereço http(s). A coluna "Prazo de produção" ficará vazia.`);
}
const fabrica = new FabricaService(repo, {
  url: config.planejamentoUrl,
  log: { info: (m) => console.log(`[fabrica] ${m}`), warn: (m) => console.warn(`[fabrica] ${m}`) },
});
const programacaoPcp = new ProgramacaoPcpService(repo, {
  url: config.pedidosPcpUrl,
  token: config.pedidosPcpToken,
  log: { info: (m) => console.log(`[programacao-pcp] ${m}`), warn: (m) => console.warn(`[programacao-pcp] ${m}`) },
});
const recebiveis = new RecebiveisService(nomus, repo, {
  log: { info: (m) => console.log(`[recebiveis] ${m}`), warn: (m) => console.warn(`[recebiveis] ${m}`) },
});
const planejamento = new PlanejamentoService(repo, {
  url: config.planejamentoUrl,
  log: { info: (m) => console.log(`[planejamento] ${m}`), warn: (m) => console.warn(`[planejamento] ${m}`) },
});
const avisos = new AvisosService(repo, new AvisosRepo(db), new CrmMensagens({ url: config.crmUrl, token: config.crmToken }), {
  ativo: config.avisosAtivo,
  protegido: config.accessToken !== "",
  log: { info: (m) => console.log(`[avisos] ${m}`), warn: (m) => console.warn(`[avisos] ${m}`) },
});
const obsEstado: { executando: boolean; ultimo: unknown } = { executando: false, ultimo: null };
const observacoesNomusProgramacao = (iniciar: boolean) => {
  if (iniciar && !obsEstado.executando) {
    obsEstado.executando = true;
    progSync
      .preencherObservacoesFaltantes()
      .then((r) => { obsEstado.ultimo = { ...r, concluidoEm: new Date().toISOString() }; })
      .catch((e) => { obsEstado.ultimo = { erro: e instanceof Error ? e.message : String(e) }; })
      .finally(() => { obsEstado.executando = false; });
  }
  return { executando: obsEstado.executando, ultimo: obsEstado.ultimo };
};

const app = await buildApp({
  repo,
  sync,
  planejamento,
  fabrica,
  programacaoPcp,
  recebiveis,
  programacao: progServico,
  problematicos: new ProblematicosService(db, nomus),
  avisos,
  extrasProgramacao: new ExtrasService(db, progServico, progRepo),
  observacoesNomusProgramacao,
  sincronizarPedidoProgramacao: (id) => progSync.sincronizarPedido(id),
  importarPlanilhaProgramacao: (arquivo, o) =>
    importarDeArquivo(arquivo, { db, repo: progRepo, gravar: o.gravar, forcar: o.forcar, pastaBackup: join(dirname(config.databaseFile), "backups-operacoes") }),
  accessToken: config.accessToken,
  accessTokenConsulta: config.accessTokenConsulta,
  automacaoToken: config.automacaoToken,
  consultaIaToken: config.consultaIaToken,
  logger: true,
  trustProxyHops: config.trustProxyHops,
  publico: { origens: config.publicOrigins },
});

await app.listen({ port: config.port, host: "0.0.0.0" });

console.log(`\nPCP & Entrega em http://localhost:${config.port}`);
console.log(`Banco : ${config.databaseFile}`);
console.log(`Nomus : ${config.nomusBaseUrl || "(NOMUS_BASE_URL não configurada)"} | token ${config.nomusToken ? "ok" : "AUSENTE"}`);
console.log(`Acesso: ${config.accessToken ? "protegido por ACCESS_TOKEN" : "SEM proteção (defina ACCESS_TOKEN em produção)"}`);
console.log(`Planej: ${planejamento.configurado() ? config.planejamentoUrl : "(PLANEJAMENTO_URL não configurada: sem prazo de produção)"}`);
console.log(`Avisos: ${avisos.porQueDesligado() ?? "envio LIGADO pelo CRM"}\n`);

let timer: NodeJS.Timeout | undefined;
if (config.syncEnabled) {
  setTimeout(() => void sync.executar("inicio"), 3000);
  timer = setInterval(() => void sync.executar("agendada"), config.syncIntervalMs);
  // Contas a receber: logo após subir e a cada hora (poucas consultas, em lotes).
  setTimeout(() => void recebiveis.executar(), 20_000);
  setInterval(() => void recebiveis.executar(), 60 * 60_000).unref();
}

// A programação da produção não depende da Nomus (nem do SYNC_ENABLED): lê o calendário do apontamento sozinha.
let timerPlanejamento: NodeJS.Timeout | undefined;
if (planejamento.configurado()) {
  setTimeout(() => void planejamento.executar(), 5000);
  timerPlanejamento = setInterval(() => void planejamento.executar(), config.planejamentoIntervalMs);
}
// O andamento na fábrica usa o mesmo apontamento e a mesma cadência.
let timerFabrica: NodeJS.Timeout | undefined;
if (fabrica.configurado()) {
  setTimeout(() => void fabrica.executar(), 8000);
  timerFabrica = setInterval(() => void fabrica.executar(), config.planejamentoIntervalMs);
}

// Prazo de entrega pela Programação PCP, na mesma cadência.
let timerProgramacaoPcp: NodeJS.Timeout | undefined;
if (programacaoPcp.configurado()) {
  setTimeout(() => void programacaoPcp.executar(), 11_000);
  timerProgramacaoPcp = setInterval(() => void programacaoPcp.executar(), config.planejamentoIntervalMs);
}

// Avisos de prazo e status: a mudança já está no banco; a rodada só confere o que assentou e envia, se estiver ligado.
const timerAvisos = setInterval(() => void avisos.executar(), 60_000);

const encerrar = async () => {
  clearInterval(timerAvisos);
  if (timerProgramacaoPcp) clearInterval(timerProgramacaoPcp);
  if (timer) clearInterval(timer);
  if (timerPlanejamento) clearInterval(timerPlanejamento);
  if (timerFabrica) clearInterval(timerFabrica);
  await app.close();
  db.close();
  process.exit(0);
};
process.on("SIGTERM", encerrar);
process.on("SIGINT", encerrar);
