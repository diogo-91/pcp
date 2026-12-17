// A tela só IMPRIME o que o servidor manda (alertas, contagens, opções) e salva o que o PCP edita.
// Nenhuma regra de prazo mora aqui: tudo vem calculado de GET /api/pedidos.

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtData = (iso) => (iso ? iso.split('-').reverse().join('/') : '');
const fmtHora = (iso) =>
  new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

const NOMES_FILTRO = {
  todos: 'Todos os pedidos',
  normal: 'No prazo',
  atrasado: 'Pedidos atrasados',
  ate2: 'Vencem em até 2 dias',
  de3a5: 'Vencem em 3 a 5 dias',
  semdata: 'Sem prazo definido',
};
const CLASSE_TAG = { atrasado: 'late', ate2: 'soon', de3a5: 'near', normal: 'undated', semdata: 'undated' };
const COR_STATUS = { 'PEDIDO LIBERADO': 'green', 'AGUARDANDO MEDIDA': 'gray', 'EM PRODUÇÃO': 'amber', 'EXPEDIÇÃO': 'blue', 'ROTA DE ENTREGA': 'purple', 'ENCERRADO': 'red', 'CANCELADO': 'violet' };
const COR_ATENDIMENTO = { 'Atendimento aberto': 'gray', 'Aguardando compras': 'green', 'Aguardado programação': 'amber', 'Aguardando produção': 'blue', 'Em Analise': 'purple', 'Aguardando retorno': 'red', 'Resolvido': 'gray' };

const estado = {
  pedidos: [],
  resumo: { total: 0, atrasado: 0, ate2: 0, de3a5: 0, normal: 0, semdata: 0 },
  opcoes: { statusPcp: [], atendimento: [], acaoStatus: [], finais: [] },
  sync: { executando: false, ultima: null, ultimaComSucesso: null },
  hoje: '',
  sel: new Set(), // pedidos marcados para edição em massa
  filtro: 'todos',
  busca: '',
  datas: { campo: 'emissao', mes: '', de: '', ate: '' },
  status: 'todos',
  // Pedido não finalizado com mais de 90 dias de atraso some do painel por padrão (é lixo represado, não prioridade
  // do dia a dia); `antigos` alterna pra trazê-lo de volta. `ocultosMuitoAtrasados` é sempre o total, mesmo trazido.
  antigos: false,
  ocultosMuitoAtrasados: 0,
};

// ---------------------------------------------------------------- API
const CHAVE_TOKEN = 'pcp_token';
const lerUsuario = () => { try { return localStorage.getItem('pcp_usuario') || ''; } catch { return ''; } };
const lerToken = () => { try { return localStorage.getItem(CHAVE_TOKEN) || ''; } catch { return ''; } };
const gravarToken = (t) => { try { t ? localStorage.setItem(CHAVE_TOKEN, t) : localStorage.removeItem(CHAVE_TOKEN); } catch { /* sem storage: pede de novo */ } };

async function api(caminho, opcoes = {}) {
  for (let tentativa = 0; tentativa < 2; tentativa++) {
    const headers = {
      ...(opcoes.body ? { 'Content-Type': 'application/json' } : {}),
      ...(lerToken() ? { 'x-pcp-token': lerToken() } : {}),
      // Quem editou (vai para o histórico da Programação). Codificado: nome com acento não cabe cru num cabeçalho HTTP.
      ...(lerUsuario() ? { 'x-pcp-usuario': encodeURIComponent(lerUsuario()) } : {}),
    };
    const res = await fetch(caminho, { ...opcoes, headers });

    if (res.status === 401) {
      gravarToken('');
      const digitado = prompt('Esta página é protegida. Informe o código de acesso:');
      if (!digitado) throw new Error('Acesso negado.');
      gravarToken(digitado.trim());
      continue;
    }

    if (!res.ok) {
      let msg = `Erro ${res.status}`;
      try { msg = (await res.json()).erro || msg; } catch { /* corpo não é JSON */ }
      throw new Error(msg);
    }
    return res.json();
  }
  gravarToken('');
  throw new Error('Acesso negado.');
}

/** Baixa um arquivo da API (ex.: print anexado) como Blob; manda o token como o resto das chamadas. */
async function apiBlob(caminho) {
  const headers = lerToken() ? { 'x-pcp-token': lerToken() } : {};
  const res = await fetch(caminho, { headers });
  if (!res.ok) throw new Error(`Erro ${res.status}`);
  return res.blob();
}

// ---------------------------------------------------------------- avisos
function aviso(texto, tipo = 'erro') {
  const el = $('aviso');
  if (!texto) { el.hidden = true; return; }
  el.textContent = texto;
  el.className = 'aviso' + (tipo === 'info' ? ' info' : '');
  el.hidden = false;
}

function mensagemSalvo(texto, ok = true) {
  const el = $('salvo');
  el.textContent = texto;
  el.className = ok ? 'ok' : 'err';
}

// ---------------------------------------------------------------- render: topo
function renderTopo() {
  $('data-hoje').textContent = estado.hoje ? fmtData(estado.hoje) : '';
  const { executando, ultima, ultimaComSucesso } = estado.sync;
  const chip = $('chip-sync');
  const btn = $('btn-sync');
  btn.disabled = executando;
  btn.textContent = executando ? 'Sincronizando…' : 'Sincronizar';

  if (executando) {
    const lidos = ultima?.pedidosLidos || 0;
    chip.className = 'online warn';
    chip.textContent = lidos > 0 ? `Sincronizando com a Nomus… ${lidos.toLocaleString('pt-BR')} pedidos lidos` : 'Sincronizando com a Nomus…';
  } else if (ultima && ultima.status === 'erro') {
    chip.className = 'online bad';
    chip.textContent = ultimaComSucesso ? `Falha na sincronização · última ok ${fmtHora(ultimaComSucesso.finalizadoEm)}` : 'Falha na sincronização';
    chip.title = ultima.erro || '';
  } else if (ultimaComSucesso) {
    chip.className = 'online';
    chip.textContent = `Nomus · sincronizada ${fmtHora(ultimaComSucesso.finalizadoEm)}`;
    chip.title = `${ultimaComSucesso.pedidosLidos} pedidos liberados na última leitura`;
  } else {
    chip.className = 'online warn';
    chip.textContent = 'Ainda não sincronizado';
  }

  const avisoDeSync = $('aviso').textContent.startsWith('A última sincronização');
  if (!executando && ultima && ultima.status === 'erro') {
    aviso(`A última sincronização com a Nomus falhou: ${ultima.erro || 'erro desconhecido'}. A tela mostra os dados da última sincronização bem-sucedida.`);
  } else if (avisoDeSync) {
    aviso(''); // a falha já foi superada por uma rodada boa (ou uma nova está em andamento)
  }
}

// ---------------------------------------------------------------- render: dashboard
const tagHtml = (p) => `<span class="tag ${CLASSE_TAG[p.faixa]}">${esc(p.alerta)}</span>`;

function renderDashboard() {
  const r = estado.resumo;
  for (const k of ['total', 'normal', 'atrasado', 'ate2', 'de3a5', 'semdata']) $('n-' + k).textContent = r[k].toLocaleString('pt-BR');
  for (const k of ['atrasado', 'ate2', 'de3a5', 'semdata']) $('d-' + k).textContent = r[k].toLocaleString('pt-BR');
  $('d-ate5').textContent = (r.ate2 + r.de3a5).toLocaleString('pt-BR');
  $('progress-total').textContent = `${r.total.toLocaleString('pt-BR')} pedidos`;

  const base = r.total || 1;
  const larguras = { 'p-atrasado': r.atrasado, 'p-ate2': r.ate2, 'p-de3a5': r.de3a5, 'p-outros': Math.max(0, r.total - r.atrasado - r.ate2 - r.de3a5) };
  for (const [id, n] of Object.entries(larguras)) $(id).style.width = `${(n / base) * 100}%`;

  document.querySelectorAll('.stat').forEach((el) => el.classList.toggle('active', el.dataset.filtro === estado.filtro));

  const urgentes = estado.pedidos.filter((p) => ['atrasado', 'ate2', 'de3a5'].includes(p.faixa));
  $('prioridade').innerHTML =
    urgentes
      .slice(0, 12)
      .map(
        (p) => `<div class="mini" data-abrir="${p.nomusId}" role="button" tabindex="0" aria-label="Abrir o pedido ${esc(p.codigoPedido)} na tabela"><strong>Pedido ${esc(p.codigoPedido)} · ${esc(p.clienteNome || 'Cliente não informado')}</strong>
          <small>${tagHtml(p)} · ${esc(p.statusPcp)} · ${esc(p.responsavel || 'Sem responsável')}</small>
          <small>${esc(p.acao || 'Ação ainda não registrada')}</small></div>`
      )
      .join('') || '<p class="muted">Nenhum alerta de prazo.</p>';

  for (const faixa of ['ate2', 'de3a5', 'atrasado']) {
    const lista = estado.pedidos.filter((p) => p.faixa === faixa);
    $('c-' + faixa).textContent = lista.length.toLocaleString('pt-BR');
    $('l-' + faixa).innerHTML = lista.length
      ? lista
          .map(
            (p) => `<div class="deadline-item" data-abrir="${p.nomusId}" role="button" tabindex="0" aria-label="Abrir o pedido ${esc(p.codigoPedido)} na tabela"><div>
              <strong>Pedido ${esc(p.codigoPedido)}</strong><span>${esc(p.clienteNome || 'Cliente não informado')}</span>
              <small>${esc(p.statusPcp)} · ${esc(p.atendimento || 'Sem atendimento')}</small></div>
              <div class="deadline-meta"><b>${esc(p.alerta)}</b><span>${esc(fmtData(p.prazoEntrega))}</span><small>${esc(p.responsavel || 'Sem responsável')}</small></div></div>`
          )
          .join('')
      : '<p class="empty-deadline">Nenhum pedido nesta faixa de prazo.</p>';
  }
}

// ---------------------------------------------------------------- render: tabela
const somenteLeitura = (valor, vazio = '') =>
  valor ? `<span class="cellro" title="${esc(valor)}">${esc(valor)}</span>` : `<span class="cellro vazio">${esc(vazio)}</span>`;

function selectHtml(p, campo, opcoes, cores, rotulo) {
  const atual = String(p[campo] ?? '');
  const lista = atual && !opcoes.includes(atual) ? [...opcoes, atual] : opcoes; // valor antigo/livre continua visível
  const cor = cores[atual] || 'gray';
  return `<select class="sheetcell sheetselect shade-${cor}" data-campo="${campo}" aria-label="${rotulo} do pedido ${esc(p.codigoPedido)}">
    ${campo === 'atendimento' ? '<option value="">Selecione...</option>' : ''}
    ${lista.map((o) => `<option value="${esc(o)}" ${o === atual ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
}

const inputHtml = (p, campo, tipo, rotulo) =>
  `<input class="sheetcell" type="${tipo}" data-campo="${campo}" value="${esc(p[campo] ?? '')}" aria-label="${rotulo} do pedido ${esc(p.codigoPedido)}" spellcheck="false">`;

// Pedido na Programação PCP tem o prazo calculado (dia programado + 5 dias úteis). Uma data digitada aqui vale sobre o
// cálculo; limpar o campo devolve o pedido ao automático (na próxima leitura da programação).
const prazoEntregaHtml = (p) => {
  const nota = p.prazoFixo ? 'Ajustado à mão' : p.programadoPcp ? `Programado ${fmtData(p.programadoPcp)}` : '';
  return dataHtml(p, 'prazoEntrega', 'Prazo de entrega') + (nota ? `<small class="prazo-nota">${esc(nota)}</small>` : '');
};

const dataHtml = (p, campo, rotulo) =>
  `<div class="datecell"><input class="sheetcell" type="date" data-campo="${campo}" value="${esc(p[campo] ?? '')}" aria-label="${rotulo} do pedido ${esc(p.codigoPedido)}">
    <button type="button" class="limpar" data-limpar="${campo}" title="Limpar data" aria-label="Limpar ${rotulo} do pedido ${esc(p.codigoPedido)}">×</button></div>`;

// Prazo de produção: data em que as ordens do pedido estão agendadas no Planejamento do apontamento (somente leitura).
// Com mais de uma ordem vale a mais tardia; o texto ao passar o mouse lista cada ordem com o seu dia.
function producaoHtml(p) {
  if (!p.prazoProducao) {
    return '<span class="cellro vazio" title="Nenhuma ordem deste pedido está agendada no Planejamento">Não programado</span>';
  }
  const depois = p.producaoAposEntrega;
  const itens = (p.producaoItens || []).map((i) => `${i.os}: ${fmtData(i.data)}`).join('\n');
  const titulo = (depois ? 'Produção programada DEPOIS do prazo de entrega\n' : '') + itens;
  return `<span class="cellro prod${depois ? ' depois' : ''}" title="${esc(titulo)}">${esc(fmtData(p.prazoProducao))}${depois ? ' ⚠' : ''}</span>`;
}

// Onde o pedido está na fábrica, pelo quadro do apontamento (somente leitura).
function fabricaHtml(p) {
  if (!p.fabricaOnde) return '<span class="cellro vazio" title="Este pedido ainda não apareceu no quadro do apontamento">Sem ordem</span>';
  const cls = p.fabricaSituacao === 'pronto' ? 'pronto' : p.fabricaSituacao === 'produzindo' ? 'andamento' : 'parado';
  return `<span class="cellro fab ${cls}" title="Apontamento de produção${p.fabricaEm ? ' · lido em ' + esc(fmtHora(p.fabricaEm)) : ''}">${esc(p.fabricaOnde)}</span>`;
}

function linhaHtml(p) {
  return `<tr data-id="${p.nomusId}"${estado.sel.has(p.nomusId) ? ' class="sel"' : ''}>
    <td><label class="selcell cellro"><input type="checkbox" data-sel="${p.nomusId}" aria-label="Selecionar o pedido ${esc(p.codigoPedido)}"${estado.sel.has(p.nomusId) ? ' checked' : ''}><strong>${esc(p.codigoPedido)}</strong></label></td>
    <td>${somenteLeitura(p.clienteNome, 'Sem nome')}</td>
    <td>${somenteLeitura(p.telefone, 'Sem telefone')}</td>
    <td>${somenteLeitura(estado.emissao?.[p.nomusId] ? fmtData(estado.emissao[p.nomusId]) : '', 'Sem data')}</td>
    <td>${selectHtml(p, 'statusPcp', estado.opcoes.statusPcp, COR_STATUS, 'Status')}</td>
    <td data-celula="fabrica">${fabricaHtml(p)}</td>
    <td data-celula="producao">${producaoHtml(p)}</td>
    <td>${prazoEntregaHtml(p)}</td>
    <td data-celula="alerta">${tagHtml(p)}</td>
    <td>${selectHtml(p, 'atendimento', estado.opcoes.atendimento, COR_ATENDIMENTO, 'Atendimento')}</td>
    <td>${inputHtml(p, 'responsavel', 'text', 'Responsável')}</td>
    <td>${inputHtml(p, 'acao', 'text', 'Plano de ação')}</td>
    <td>${dataHtml(p, 'prazoAcao', 'Prazo da ação')}</td>
    <td>${selectHtml(p, 'acaoStatus', estado.opcoes.acaoStatus, {}, 'Situação da ação')}</td>
  </tr>`;
}

/** Data do pedido usada pelos filtros de mês e período: emissão (Nomus) ou prazo de entrega. '' = não tem. */
const dataDoFiltro = (p) => (estado.datas.campo === 'prazo' ? p.prazoEntrega : estado.emissao?.[p.nomusId]) || '';

function dentroDasDatas(p) {
  const { mes, de, ate } = estado.datas;
  if (!mes && !de && !ate) return true;
  const d = dataDoFiltro(p);
  return d !== '' && (!mes || d.slice(0, 7) === mes) && (!de || d >= de) && (!ate || d <= ate);
}

const NOMES_MES = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];

/** Meses que existem entre os pedidos carregados, do mais antigo ao mais novo, com a contagem de cada um. */
function renderFiltroDatas() {
  const contagem = new Map();
  for (const p of estado.pedidos) {
    const mes = dataDoFiltro(p).slice(0, 7);
    if (mes) contagem.set(mes, (contagem.get(mes) ?? 0) + 1);
  }
  if (estado.datas.mes && !contagem.has(estado.datas.mes)) contagem.set(estado.datas.mes, 0);
  const opcoes = [...contagem].sort(([a], [b]) => a.localeCompare(b))
    .map(([mes, n]) => `<option value="${mes}">${NOMES_MES[Number(mes.slice(5)) - 1]}/${mes.slice(0, 4)} (${n})</option>`);
  const seletor = $('datas-mes');
  const html = '<option value="">Todos os meses</option>' + opcoes.join('');
  // Só troca as opções quando mudam, para não fechar a lista aberta numa atualização automática.
  if (seletor.dataset.html !== html) {
    seletor.innerHTML = html;
    seletor.dataset.html = html;
  }
  seletor.value = estado.datas.mes;
  $('datas-limpar').hidden = !(estado.datas.mes || estado.datas.de || estado.datas.ate);
}

function limparFiltroDatas() {
  Object.assign(estado.datas, { mes: '', de: '', ate: '' });
  $('datas-de').value = '';
  $('datas-ate').value = '';
}

function pedidosVisiveis() {
  const q = estado.busca.trim().toLowerCase();
  return estado.pedidos.filter(
    (p) =>
      (estado.filtro === 'todos' || p.faixa === estado.filtro) &&
      (estado.status === 'todos' || p.statusPcp === estado.status) &&
      dentroDasDatas(p) &&
      (!q || [p.clienteNome, p.telefone, p.codigoPedido, String(p.numero), p.statusPcp, p.atendimento, p.responsavel, p.acao].some((v) => String(v ?? '').toLowerCase().includes(q)))
  );
}

function renderFiltroStatus() {
  const usados = [...new Set(estado.pedidos.map((p) => p.statusPcp))].sort();
  const seletor = $('filtro-status');
  seletor.innerHTML = '<option value="todos">Todos os status</option>' + usados.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
  if (!usados.includes(estado.status)) estado.status = 'todos';
  seletor.value = estado.status;
}

function mensagemVazia() {
  if (estado.sync.executando) return '<b>Sincronizando com a Nomus…</b>A leitura pode levar alguns minutos (a Nomus limita as consultas). Os pedidos aparecem aqui conforme chegam.';
  if (!estado.sync.ultimaComSucesso) return '<b>Ainda não há pedidos.</b>Clique em “Sincronizar” para buscar os pedidos liberados na Nomus.';
  return '<b>Nenhum pedido encontrado.</b>Ajuste a busca ou os filtros.';
}

function renderTabela() {
  const wrap = document.querySelector('.tablewrap');
  const { scrollTop, scrollLeft } = wrap;
  const lista = pedidosVisiveis();
  renderFiltroDatas();

  $('linhas').innerHTML = lista.length ? lista.map(linhaHtml).join('') : `<tr><td colspan="14" class="vazio-tabela">${mensagemVazia()}</td></tr>`;
  $('contagem').textContent = `${lista.length.toLocaleString('pt-BR')} de ${estado.pedidos.length.toLocaleString('pt-BR')} pedidos`;
  $('chip-filtro').textContent = NOMES_FILTRO[estado.filtro] || NOMES_FILTRO.todos;
  const pl = estado.planejamento;
  const textoProducao = !pl
    ? ''
    : !pl.configurado
      ? 'Prazo de produção: Planejamento não conectado'
      : pl.erro
        ? `Prazo de produção: falha ao ler o Planejamento (${pl.erro}); mostrando a última leitura`
        : pl.ultimoSucesso
          ? `Prazo de produção lido do Planejamento em ${fmtHora(pl.ultimoSucesso)}`
          : 'Prazo de produção: ainda não lido';
  const fb = estado.fabrica;
  const textoFabrica = !fb || !fb.configurado ? '' : fb.erro ? `Onde está: falha ao ler o apontamento (${fb.erro})` : fb.ultimoSucesso ? `Onde está lido do apontamento em ${fmtHora(fb.ultimoSucesso)}` : 'Onde está: ainda não lido';
  const pp = estado.programacaoPcp;
  const textoProgramacao = !pp ? '' : !pp.configurado ? 'Prazo de entrega: Programação PCP não conectada' : pp.erro ? `Prazo de entrega: falha ao ler a Programação PCP (${pp.erro})` : pp.ultimoSucesso ? `Programação PCP lida em ${fmtHora(pp.ultimoSucesso)}` : 'Programação PCP: ainda não lida';
  $('faixa-info').textContent = [estado.hoje ? `Prazos calculados em ${fmtData(estado.hoje)}` : '', textoProgramacao, textoProducao, textoFabrica, estado.ocultosConcluidos ? `${estado.ocultosConcluidos} com produção concluída fora da lista` : ''].filter(Boolean).join(' · ');

  wrap.scrollTop = scrollTop;
  wrap.scrollLeft = scrollLeft;
  renderMassa(lista);
}

function renderTudo() {
  renderTopo();
  renderAntigos();
  renderDashboard();
  renderFiltroStatus();
  renderTabela();
}

// ---------------------------------------------------------------- render: pedidos muito atrasados ocultos
function renderAntigos() {
  const el = $('chip-antigos');
  if (estado.antigos) {
    el.hidden = false;
    el.className = 'chip-antigos ligado';
    el.textContent = 'Voltar a ocultar antigos';
  } else if (estado.ocultosMuitoAtrasados > 0) {
    el.hidden = false;
    el.className = 'chip-antigos';
    el.textContent = `${estado.ocultosMuitoAtrasados.toLocaleString('pt-BR')} pedido(s) c/ 90+ dias de atraso ocultos · Mostrar`;
  } else {
    el.hidden = true;
  }
}

$('chip-antigos').addEventListener('click', () => {
  estado.antigos = !estado.antigos;
  carregar({ silencioso: true });
});

// ---------------------------------------------------------------- carregar
async function carregar({ silencioso = false } = {}) {
  try {
    const dados = await api(`/api/pedidos${estado.antigos ? '?antigos=1' : ''}`);
    Object.assign(estado, dados);
    if ($('aviso').textContent.startsWith('Não foi possível carregar')) aviso('');
    renderTudo();
    if (estado.sync.executando) acompanharSync();
  } catch (erro) {
    if (!silencioso) aviso(`Não foi possível carregar os pedidos: ${erro.message}`);
  }
}

// ---------------------------------------------------------------- aviso com ação (ex.: Desfazer)
let temporizadorAviso;

function mostrarToast(texto, aoDesfazer) {
  const el = $('toast');
  el.replaceChildren();
  const span = document.createElement('span');
  span.textContent = texto;
  el.append(span);

  if (aoDesfazer) {
    const botao = document.createElement('button');
    botao.type = 'button';
    botao.textContent = 'Desfazer';
    botao.addEventListener('click', async () => {
      clearTimeout(temporizadorAviso);
      el.hidden = true;
      await aoDesfazer();
    });
    el.append(botao);
  }

  el.hidden = false;
  clearTimeout(temporizadorAviso);
  temporizadorAviso = setTimeout(() => { el.hidden = true; }, 12000);
}

// ---------------------------------------------------------------- salvar uma célula
let salvandoAgora = 0;

// Depois de mudar o prazo, o alerta da linha e os indicadores mudam. Atualiza só isso, sem reconstruir a
// tabela (reconstruir tiraria o cursor da célula e reordenaria a linha embaixo de quem está editando).
async function atualizarPrazoNaTela(tr, p) {
  const celula = tr.querySelector('[data-celula="alerta"]');
  if (celula) celula.innerHTML = tagHtml(p);
  // Mudar o prazo de entrega muda o aviso "produção depois da entrega" da célula vizinha.
  const celulaProducao = tr.querySelector('[data-celula="producao"]');
  if (celulaProducao) celulaProducao.innerHTML = producaoHtml(p);
  try {
    const dados = await api(`/api/pedidos${estado.antigos ? '?antigos=1' : ''}`);
    Object.assign(estado, { resumo: dados.resumo, sync: dados.sync, hoje: dados.hoje, ocultosMuitoAtrasados: dados.ocultosMuitoAtrasados });
    for (const novo of dados.pedidos) {
      const atual = estado.pedidos.find((x) => x.nomusId === novo.nomusId);
      if (atual) Object.assign(atual, novo);
    }
    if (celula) celula.innerHTML = tagHtml(p);
    renderTopo();
    renderDashboard();
    renderAntigos();
  } catch {
    /* os indicadores se acertam no próximo recarregamento */
  }
}

async function salvar(el, valor = el.value) {
  const tr = el.closest('tr');
  const p = estado.pedidos.find((x) => x.nomusId === Number(tr.dataset.id));
  if (!p) return;

  const campo = el.dataset.campo;
  const anterior = p[campo] ?? '';
  if (String(valor) === String(anterior)) return;

  el.classList.remove('erro');
  el.classList.add('salvando');
  salvandoAgora++;

  try {
    const atualizado = await api(`/api/pedidos/${p.nomusId}`, { method: 'PATCH', body: JSON.stringify({ [campo]: valor }) });
    Object.assign(p, atualizado);
    if (el.type === 'date') el.value = p[campo] ?? '';
    mensagemSalvo(`Salvo às ${new Date().toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo' })}`);

    if (campo === 'statusPcp' && estado.opcoes.finais.includes(p.statusPcp)) {
      // Encerrado/cancelado sai da tela (continua no banco); o servidor recalcula os indicadores.
      const { nomusId, codigoPedido, statusPcp: novoStatus } = p;
      estado.pedidos = estado.pedidos.filter((x) => x.nomusId !== nomusId);
      await carregar({ silencioso: true });

      // Rede de segurança: finalizar por engano faz o pedido sumir da tela, então dá para desfazer por alguns segundos.
      mostrarToast(`Pedido ${codigoPedido} ${novoStatus.toLowerCase()}: saiu da tabela e continua salvo no banco.`, async () => {
        try {
          await api(`/api/pedidos/${nomusId}`, { method: 'PATCH', body: JSON.stringify({ statusPcp: anterior }) });
          await carregar({ silencioso: true });
          abrirPedidoNaTabela(nomusId);
          mensagemSalvo(`Pedido ${codigoPedido} voltou para a tabela (${anterior}).`);
        } catch (erro) {
          aviso(`Não foi possível desfazer: ${erro.message}`);
        }
      });
    } else if (campo === 'prazoEntrega') {
      await atualizarPrazoNaTela(tr, p);
    } else if (el.classList.contains('sheetselect')) {
      const cores = campo === 'statusPcp' ? COR_STATUS : COR_ATENDIMENTO;
      el.className = `sheetcell sheetselect shade-${cores[p[campo]] || 'gray'}`;
    }
  } catch (erro) {
    // Não desfaz o que a pessoa está digitando agora: o valor só volta ao anterior quando ela sai do campo.
    if (document.activeElement !== el) el.value = anterior;
    el.classList.add('erro');
    mensagemSalvo(`Não foi possível salvar: ${erro.message}`, false);
  } finally {
    el.classList.remove('salvando');
    salvandoAgora--;
  }
}

// Campo de data dispara "change" a cada dígito do ano (0002, 0020, 0202, 2026...). Por isso a data só é
// gravada quando a pessoa para de digitar (ou sai do campo). Data incompleta (vazia) nunca grava: limpar
// é pelo botão "×", para uma pausa no meio da edição não apagar o prazo sem querer.
const ESPERA_DATA_MS = 900;

function confirmarData(el) {
  clearTimeout(el._timer);
  el._timer = null;
  if (el.value === '') {
    const p = estado.pedidos.find((x) => x.nomusId === Number(el.closest('tr').dataset.id));
    el.value = p?.[el.dataset.campo] ?? '';
    return;
  }
  salvar(el);
}

$('linhas').addEventListener('change', (e) => {
  const el = e.target.closest('[data-campo]');
  if (!el) return;
  if (el.type === 'date') {
    clearTimeout(el._timer);
    if (el.value !== '') el._timer = setTimeout(() => confirmarData(el), ESPERA_DATA_MS);
    return;
  }
  salvar(el);
});

$('linhas').addEventListener('focusout', (e) => {
  const el = e.target.closest?.('input[type="date"]');
  if (el) confirmarData(el);
});

$('linhas').addEventListener('click', (e) => {
  const botao = e.target.closest('[data-limpar]');
  if (!botao) return;
  const el = botao.parentElement.querySelector('input[type="date"]');
  clearTimeout(el._timer);
  salvar(el, '');
});

$('linhas').addEventListener('keydown', (e) => {
  const el = e.target.closest('input.sheetcell');
  if (!el) return;
  if (e.key === 'Enter') el.blur();
  if (e.key === 'Escape') {
    const p = estado.pedidos.find((x) => x.nomusId === Number(el.closest('tr').dataset.id));
    el.value = p?.[el.dataset.campo] ?? '';
    el.blur();
  }
});

// ---------------------------------------------------------------- sincronização
let acompanhando = false;

async function acompanharSync() {
  if (acompanhando) return;
  acompanhando = true;
  try {
    renderTopo();
    let jaMostrados = estado.pedidos.length;
    for (;;) {
      await dormir(4000);
      estado.sync = await api('/api/sync');
      renderTopo();
      if (!estado.sync.executando) break;

      // A tabela enche aos poucos durante a leitura: recarrega quando chegaram pedidos novos,
      // exceto se alguém estiver digitando (recarregar tiraria o cursor da célula).
      const lidos = estado.sync.ultima?.pedidosLidos || 0;
      const digitando = document.activeElement?.closest?.('#linhas');
      if (lidos > jaMostrados && !digitando && salvandoAgora === 0) {
        await carregar({ silencioso: true });
        jaMostrados = estado.pedidos.length;
      }
    }
    await carregar({ silencioso: true });
    window.PCP?.programacao?.recarregar?.(); // a Programação é gravada na mesma rodada
  } catch (erro) {
    aviso(`Não foi possível acompanhar a sincronização: ${erro.message}`);
  } finally {
    acompanhando = false;
  }
}

$('btn-sync').addEventListener('click', async () => {
  try {
    aviso('');
    await api('/api/sync', { method: 'POST' });
    estado.sync.executando = true;
    acompanharSync();
  } catch (erro) {
    aviso(`Não foi possível iniciar a sincronização: ${erro.message}`);
  }
});

// ---------------------------------------------------------------- edição em massa
function renderMassa(lista = pedidosVisiveis()) {
  // Pedido que saiu da tela (finalizado, ou fora do filtro de antigos) deixa a seleção.
  for (const id of [...estado.sel]) if (!estado.pedidos.some((p) => p.nomusId === id)) estado.sel.delete(id);

  $('massa').hidden = estado.sel.size === 0;
  $('massa-n').textContent = `${estado.sel.size.toLocaleString('pt-BR')} ${estado.sel.size === 1 ? 'selecionado' : 'selecionados'}`;
  $('massa-todos').textContent = `Selecionar todos os ${lista.length.toLocaleString('pt-BR')} listados`;

  const todos = $('sel-todos');
  const marcados = lista.filter((p) => estado.sel.has(p.nomusId)).length;
  todos.checked = lista.length > 0 && marcados === lista.length;
  todos.indeterminate = marcados > 0 && marcados < lista.length;

  const preencher = (id, opcoes) => {
    const el = $(id);
    if (el.options.length <= 1) el.insertAdjacentHTML('beforeend', opcoes.map((o) => `<option value="${esc(o)}">${esc(o)}</option>`).join(''));
  };
  preencher('massa-status', estado.opcoes.statusPcp);
  preencher('massa-atendimento', estado.opcoes.atendimento);
  preencher('massa-acao-status', estado.opcoes.acaoStatus);
}

function marcar(ids, ligado) {
  for (const id of ids) ligado ? estado.sel.add(id) : estado.sel.delete(id);
  renderTabela();
}

$('linhas').addEventListener('change', (e) => {
  const el = e.target.closest('[data-sel]');
  if (!el) return;
  const id = Number(el.dataset.sel);
  el.checked ? estado.sel.add(id) : estado.sel.delete(id);
  el.closest('tr').classList.toggle('sel', el.checked);
  renderMassa();
});
$('sel-todos').addEventListener('change', (e) => marcar(pedidosVisiveis().map((p) => p.nomusId), e.target.checked));
$('massa-todos').addEventListener('click', () => marcar(pedidosVisiveis().map((p) => p.nomusId), true));
$('massa-limpar').addEventListener('click', () => marcar([...estado.sel], false));

const CAMPOS_MASSA = [
  ['statusPcp', 'massa-status', 'Status'],
  ['atendimento', 'massa-atendimento', 'Atendimento'],
  ['responsavel', 'massa-responsavel', 'Responsável'],
  ['prazoEntrega', 'massa-prazo', 'Prazo de entrega'],
  ['acao', 'massa-acao', 'Plano de ação'],
  ['prazoAcao', 'massa-prazo-acao', 'Prazo da ação'],
  ['acaoStatus', 'massa-acao-status', 'Situação da ação'],
];

$('massa-aplicar').addEventListener('click', async () => {
  const patch = {};
  const resumo = [];
  for (const [campo, id, rotulo] of CAMPOS_MASSA) {
    const v = $(id).value.trim();
    if (v !== '') { patch[campo] = v; resumo.push(`${rotulo}: ${v}`); }
  }
  const somar = $('massa-somar').value.trim();
  const body = { ids: [...estado.sel] };
  if (somar !== '') {
    if ('prazoEntrega' in patch) return aviso('Use o prazo de entrega OU somar dias, não os dois.');
    body.somarDias = Number(somar);
    resumo.push(`Prazo de entrega ${body.somarDias > 0 ? '+' : ''}${body.somarDias} dia(s)`);
  }
  if (resumo.length === 0) return aviso('Preencha ao menos um campo para aplicar.');
  if (Object.keys(patch).length) body.patch = patch;
  if (!confirm(`Aplicar a ${estado.sel.size} pedido(s)?\n\n${resumo.join('\n')}`)) return;

  // Guarda o que cada pedido tinha, para o "Desfazer".
  const campos = Object.keys(patch).concat(body.somarDias ? ['prazoEntrega'] : []);
  const antes = [...estado.sel].map((id) => {
    const p = estado.pedidos.find((x) => x.nomusId === id);
    return { id, patch: Object.fromEntries(campos.map((c) => [c, p?.[c] ?? (c === 'statusPcp' || c === 'acaoStatus' ? undefined : '')]).filter(([, v]) => v !== undefined)) };
  });

  const botao = $('massa-aplicar');
  botao.disabled = true;
  try {
    aviso('');
    const r = await api('/api/pedidos/lote', { method: 'POST', body: JSON.stringify(body) });
    for (const novo of r.pedidos) {
      const atual = estado.pedidos.find((x) => x.nomusId === novo.nomusId);
      if (atual) Object.assign(atual, novo);
    }
    for (const [, id] of CAMPOS_MASSA) $(id).value = '';
    $('massa-somar').value = '';
    estado.sel.clear();
    await carregar({ silencioso: true });
    mensagemSalvo(`${r.atualizados} pedido(s) atualizados.`);
    mostrarToast(
      `${r.atualizados} pedido(s) atualizados${r.semPrazo ? ` (${r.semPrazo} sem prazo foram pulados no deslocamento)` : ''}.`,
      async () => {
        try {
          await api('/api/pedidos/lote', { method: 'POST', body: JSON.stringify({ itens: antes.filter((a) => Object.keys(a.patch).length) }) });
          await carregar({ silencioso: true });
          mensagemSalvo('Alteração em massa desfeita.');
        } catch (erro) {
          aviso(`Não foi possível desfazer: ${erro.message}`);
        }
      }
    );
  } catch (erro) {
    aviso(`Nada foi alterado: ${erro.message}`); // a edição em massa é tudo ou nada
  } finally {
    botao.disabled = false;
  }
});

// ---------------------------------------------------------------- navegação e filtros
function mostrarView(qual, { rolarTopo = true } = {}) {
  $('view-dashboard').hidden = qual !== 'dashboard';
  $('view-tabela').hidden = qual !== 'tabela';
  $('view-programacao').hidden = qual !== 'programacao';
  $('view-problematicos').hidden = qual !== 'problematicos';
  document.querySelectorAll('.navtab').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.view === (qual === 'problematicos' ? 'tabela' : qual))));
  $('crumb').textContent = { dashboard: 'Dashboard', tabela: 'Tabela de pedidos', programacao: 'Programação de produção', problematicos: 'Pedidos problemáticos' }[qual] || 'Dashboard';
  if (qual === 'programacao') window.PCP?.programacao?.ativar?.();
  if (rolarTopo) window.scrollTo({ top: 0, behavior: 'smooth' });
}

// Clicar num pedido do dashboard abre ele na tabela: limpa filtros que poderiam escondê-lo, mostra a tabela,
// rola até a linha e a destaca por alguns segundos.
function abrirPedidoNaTabela(id) {
  if (!estado.pedidos.some((x) => x.nomusId === id)) return;

  estado.filtro = 'todos';
  estado.busca = '';
  estado.status = 'todos';
  $('busca').value = '';
  limparFiltroDatas();
  renderDashboard();
  renderFiltroStatus();
  renderTabela();
  mostrarView('tabela', { rolarTopo: false });

  const tr = document.querySelector(`#linhas tr[data-id="${id}"]`);
  if (!tr) return;
  tr.scrollIntoView({ block: 'center' });
  tr.classList.add('destaque');
  tr.querySelector('select, input')?.focus({ preventScroll: true });
  setTimeout(() => tr.classList.remove('destaque'), 3000);
}

document.addEventListener('click', (e) => {
  const item = e.target.closest('[data-abrir]');
  if (item) abrirPedidoNaTabela(Number(item.dataset.abrir));
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const item = e.target.closest?.('[data-abrir]');
  if (!item) return;
  e.preventDefault();
  abrirPedidoNaTabela(Number(item.dataset.abrir));
});

document.querySelector('.navtabs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-view]');
  if (b) mostrarView(b.dataset.view);
});

document.querySelectorAll('.stat').forEach((el) =>
  el.addEventListener('click', () => {
    estado.filtro = el.dataset.filtro;
    renderDashboard();
    renderTabela();
    mostrarView('tabela');
  })
);

// O botão abre a tela "Pedidos problemáticos" (urgentes, devoluções, clientes/defeitos): problematicos.js.
$('btn-problemas').addEventListener('click', () => window.PCP.problematicos?.abrir?.());

$('busca').addEventListener('input', (e) => {
  estado.busca = e.target.value;
  renderTabela();
});

$('datas-campo').addEventListener('change', (e) => {
  estado.datas.campo = e.target.value;
  estado.datas.mes = '';
  renderTabela();
});
for (const campo of ['mes', 'de', 'ate']) {
  $('datas-' + campo).addEventListener('change', (e) => {
    estado.datas[campo] = e.target.value;
    renderTabela();
  });
}
$('datas-limpar').addEventListener('click', () => {
  limparFiltroDatas();
  renderTabela();
});

$('filtro-status').addEventListener('change', (e) => {
  estado.status = e.target.value;
  renderTabela();
});

// Traz o que o sincronizador agendado gravou, sem interromper quem está digitando.
setInterval(() => {
  const editando = document.activeElement?.closest?.('#linhas') || salvandoAgora > 0;
  if (!editando && !document.hidden) carregar({ silencioso: true });
}, 60_000);

// Peças que o módulo Programação (programacao.js) reaproveita: mesmo token, mesmos avisos.
window.PCP = { api, apiBlob, esc, fmtData, fmtHora, $, mostrarToast, aviso, mostrarView, lerUsuario };

carregar();
