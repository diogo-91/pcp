// Dashboard: um indicador por mês de emissão (do mais antigo ao mais novo); clicar mostra a relação dos pedidos.
const { api, esc, fmtData, $ } = window.PCP;

const NOMES_MES = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
const dinheiro = (centavos) => (centavos / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const rotuloMes = (mes) => (mes === 'sem' ? 'Sem emissão' : `${NOMES_MES[Number(mes.slice(5)) - 1]}/${mes.slice(0, 4)}`);

const estadoMensal = { pedidos: [], aberto: null };

const somar = (lista, f) => lista.reduce((t, p) => t + f(p), 0);

function agrupar(pedidos) {
  const meses = new Map();
  for (const p of pedidos) {
    const mes = p.dataEmissao ? p.dataEmissao.slice(0, 7) : 'sem';
    if (!meses.has(mes)) meses.set(mes, []);
    meses.get(mes).push(p);
  }
  // O servidor já manda do mais antigo ao mais novo.
  return meses;
}

function renderMeses() {
  const meses = agrupar(estadoMensal.pedidos);
  $('pm-meses').innerHTML = meses.size
    ? [...meses]
        .map(([mes, lista]) => {
          const saldo = somar(lista, (p) => p.recebivel?.saldo ?? 0);
          const vencido = somar(lista, (p) => p.recebivel?.vencido ?? 0);
          return `<button type="button" class="pm-mes${estadoMensal.aberto === mes ? ' ativo' : ''}" data-mes="${mes}" aria-pressed="${estadoMensal.aberto === mes}">
            <span>${rotuloMes(mes)}</span><strong>${lista.length}</strong><small>${lista.length === 1 ? 'pedido' : 'pedidos'}</small>
            <em>A receber ${dinheiro(saldo)}</em>${vencido > 0 ? `<em class="vencido">Vencido ${dinheiro(vencido)}</em>` : ''}</button>`;
        })
        .join('')
    : '<p class="pm-vazio">Nenhum pedido liberado emitido neste período.</p>';
  renderLista(meses);
}

function linha(p) {
  const r = p.recebivel;
  const semConta = r && r.parcelas === 0;
  const valor = (n) => (!r ? '<span class="pm-mudo">ainda não lido</span>' : semConta ? '<span class="pm-mudo">sem conta</span>' : dinheiro(n));
  return `<tr>
    <td><strong>${esc(p.codigoPedido)}</strong></td>
    <td>${esc(p.clienteNome || 'Sem nome')}</td>
    <td>${p.dataEmissao ? fmtData(p.dataEmissao) : '—'}</td>
    <td>${p.prazoEntrega ? fmtData(p.prazoEntrega) : '—'}</td>
    <td>${esc(p.statusPcp)}</td>
    <td class="num">${p.valor === null ? '—' : dinheiro(p.valor)}</td>
    <td class="num">${valor(r?.recebido)}</td>
    <td class="num">${valor(r?.saldo)}${r && r.vencido > 0 ? `<small class="vencido">vencido ${dinheiro(r.vencido)}</small>` : ''}</td>
    <td>${r?.proximoVencimento ? fmtData(r.proximoVencimento) : '—'}</td>
  </tr>`;
}

function renderLista(meses) {
  const el = $('pm-lista');
  const lista = meses.get(estadoMensal.aberto);
  el.hidden = !lista;
  if (!lista) return;
  el.innerHTML = `<div class="panelhead"><h2>${rotuloMes(estadoMensal.aberto)} · ${lista.length} ${lista.length === 1 ? 'pedido' : 'pedidos'}</h2>
      <span class="pm-total">Valor ${dinheiro(somar(lista, (p) => p.valor ?? 0))} · Recebido ${dinheiro(somar(lista, (p) => p.recebivel?.recebido ?? 0))} · A receber ${dinheiro(somar(lista, (p) => p.recebivel?.saldo ?? 0))}</span></div>
    <div class="pm-rolagem"><table class="pm-tabela">
      <thead><tr><th>Pedido</th><th>Cliente</th><th>Emissão</th><th>Prazo</th><th>Status</th><th class="num">Valor</th><th class="num">Recebido</th><th class="num">A receber</th><th>Próximo vencimento</th></tr></thead>
      <tbody>${lista.map(linha).join('')}</tbody></table></div>`;
}

async function carregar() {
  try {
    const dados = await api('/api/pedidos/mensal');
    estadoMensal.pedidos = dados.pedidos;
    const r = dados.recebiveis;
    const janela = `Liberados, emitidos nos últimos ${dados.dias} dias`;
    $('pm-info').textContent = r.erro
      ? `Recebíveis: ${r.erro}`
      : r.ultimoSucesso
        ? `${janela} · recebíveis lidos em ${new Date(r.ultimoSucesso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}`
        : `${janela} · recebíveis ainda sendo lidos`;
    renderMeses();
  } catch {
    $('pm-info').textContent = 'Não foi possível carregar a relação mensal';
  }
}

$('pm-meses').addEventListener('click', (e) => {
  const botao = e.target.closest('[data-mes]');
  if (!botao) return;
  estadoMensal.aberto = estadoMensal.aberto === botao.dataset.mes ? null : botao.dataset.mes;
  renderMeses();
});

void carregar();
// Acompanha as leituras do servidor sem precisar recarregar a página.
setInterval(() => void carregar(), 5 * 60_000);
