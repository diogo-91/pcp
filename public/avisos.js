// "Avisos ao cliente": o que mudou de prazo ou status, o que foi (ou não) enviado e por quê, e os que a equipe precisa liberar.
const { api, esc, fmtData, fmtHora, $ } = window.PCP;

const SITUACAO = { na_fila: 'Na fila', segurado: 'Segurado', enviado: 'Enviado', descartado: 'Não enviado', falhou: 'Falhou' };
const marcados = new Set();
let dados = null;
let resultado = '';

const dlg = document.createElement('dialog');
dlg.className = 'pg-dialog';
dlg.setAttribute('aria-labelledby', 'avisos-titulo');
dlg.innerHTML = `<form method="dialog" class="pg-dialog-topo"><h3 id="avisos-titulo">Avisos ao cliente</h3><button class="btn-sync">Fechar</button></form><div id="avisos-corpo" style="padding:14px 20px 20px"></div>`;
document.body.append(dlg);

const valor = (a, v) => (v ? (a.campo === 'prazo' ? fmtData(v) : v) : 'sem prazo');

function textoDoEnvio(e) {
  if (!e.ligado) return `Envio desligado. ${e.porQueDesligado} As mudanças ficam registradas aqui, mas nenhuma mensagem sai.`;
  if (e.erro) return `Envio ligado, com problema: ${e.erro}`;
  return e.dentroDoHorario ? 'Envio ligado.' : 'Envio ligado. Fora do horário (dias úteis, 8h às 18h), os avisos esperam na fila.';
}

function linha(a) {
  const caixa = a.situacao === 'segurado' ? `<input type="checkbox" data-aviso="${a.id}" aria-label="Selecionar o aviso do pedido ${a.numero}"${marcados.has(a.id) ? ' checked' : ''}>` : '';
  return `<tr><td>${caixa}</td><td><b>${a.numero}</b><br><small>${esc(a.clienteNome)}</small></td>
    <td>${a.campo === 'prazo' ? 'Prazo' : 'Status'}: ${esc(valor(a, a.valorAntigo))} → <b>${esc(valor(a, a.valorNovo))}</b><br><small>${fmtHora(a.alteradoEm)}</small></td>
    <td><b>${SITUACAO[a.situacao] ?? esc(a.situacao)}</b><br><small>${esc(a.detalhe || a.motivoTexto || '')}</small></td>
    <td><small>${esc(a.mensagem || '')}</small></td></tr>`;
}

function render() {
  const { envio, avisos } = dados;
  const segurados = avisos.filter((a) => a.situacao === 'segurado');
  for (const id of marcados) if (!segurados.some((a) => a.id === id)) marcados.delete(id);
  const n = marcados.size;
  const acoes = segurados.length
    ? `<p><b>${segurados.length} aviso(s) esperando a equipe.</b> Muitos pedidos mudaram juntos: confira antes de enviar.</p>
       <p style="display:flex;gap:8px;flex-wrap:wrap"><button type="button" class="btn-sync" data-acao="todos">Selecionar todos os segurados</button>
       <button type="button" class="pg-btn" data-acao="liberar"${n ? '' : ' disabled'}>Liberar envio (${n})</button>
       <button type="button" class="btn-sync" data-acao="nao-enviar"${n ? '' : ' disabled'}>Não enviar (${n})</button></p>`
    : '';
  $('avisos-corpo').innerHTML = `<p>${esc(textoDoEnvio(envio))}</p><p role="status"${resultado ? '' : ' hidden'}><b>${esc(resultado)}</b></p>${acoes}${
    avisos.length
      ? `<div style="overflow-x:auto"><table class="avisos-tabela"><thead><tr><th></th><th>Pedido</th><th>Mudança</th><th>Situação</th><th>Mensagem</th></tr></thead><tbody>${avisos.map(linha).join('')}</tbody></table></div>`
      : '<p>Nenhuma mudança de prazo ou status registrada ainda. Cada mudança aparece aqui cerca de 30 minutos depois.</p>'
  }`;
}

async function carregar() {
  try {
    dados = await api('/api/avisos');
    render();
  } catch (e) {
    $('avisos-corpo').textContent = `Não foi possível carregar os avisos: ${e.message}`;
  }
}

$('btn-avisos').addEventListener('click', () => {
  resultado = '';
  $('avisos-corpo').textContent = 'Carregando…';
  dlg.showModal();
  void carregar();
});

dlg.addEventListener('change', (e) => {
  const id = Number(e.target.dataset?.aviso);
  if (!id) return;
  if (e.target.checked) marcados.add(id);
  else marcados.delete(id);
  render();
  dlg.querySelector(`[data-aviso="${id}"]`)?.focus();
});

dlg.addEventListener('click', async (e) => {
  const acao = e.target.closest('[data-acao]')?.dataset.acao;
  if (!acao) return;
  if (acao === 'todos') {
    for (const a of dados.avisos) if (a.situacao === 'segurado') marcados.add(a.id);
    return render();
  }
  const ids = [...marcados];
  if (acao === 'liberar' && !confirm(`Enviar mensagem de WhatsApp para os clientes de ${ids.length} pedido(s)?`)) return;
  try {
    const r = await api(`/api/avisos/${acao}`, { method: 'POST', body: JSON.stringify({ ids }) });
    marcados.clear();
    resultado = acao === 'liberar' ? `${r.alterados} aviso(s) liberado(s): saem em instantes, no horário comercial.` : `${r.alterados} aviso(s) marcado(s) para não enviar.`;
  } catch (erro) {
    resultado = `Não deu certo: ${erro.message}`;
  }
  await carregar();
});
