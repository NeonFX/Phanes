// Publicação: contas das redes, publicações e o diálogo "Publicar". Tudo passa por /api/publishing, a rota do usuário:
// é só por ela que se conecta uma conta e se aprova um envio. O agente usa a ferramenta MCP "publishing", que propõe e
// consulta; o que ele propõe aparece aqui em poucos segundos, esperando a aprovação.
import { h, put, api, apiUrl, toast, cleanUiErrorMessage, copyText, fmtBytes, fmtDur, desktopOpenExternal, desktopOpenPath, desktopPickPath, isTauriDesktop, tauriInvoke, fmtDecimal } from './store.js';
import { icon } from './icons.js';
import { openModal, openMenu, hint, pillBar, iconEl, chip, ago, moreButton } from './ui.js';
import { openConfirmModal } from './home.js';
import { insightsView, openVideoInsights, fmtCount } from './publishing-insights.js';

const call = (action, args = {}) => api('/publishing', { json: { action, ...args } });
export const loadPublishing = () => api('/publishing');
const lsGet = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
const fail = err => toast(cleanUiErrorMessage(err), true);
const btn = (label, onclick, { cls = '', ic = null, title = null, disabled = false } = {}) =>
  h('button', { type: 'button', class: `btn${cls ? ` ${cls}` : ''}`, title, disabled, onclick }, ic ? iconEl(ic, 14) : null, label ? h('span', {}, label) : null);
const isAgent = by => Boolean(by) && by !== 'web-ui';
/** Projetos com exportação recente (a mesma fonte do "Precisa de você" da tela inicial), mais nova primeiro. */
async function readyToPublish() {
  try {
    const [att, list] = await Promise.all([api('/hub/attention'), api('/editor/projects')]);
    const titles = new Map((list.projects || list || []).map(p => [p.id, p.title || 'Sem título']));
    return Object.entries(att.projects || {}).filter(([id, st]) => st?.exported && titles.has(id))
      .map(([id, st]) => ({ id, title: titles.get(id), file: st.exported.file, at: st.exported.at }))
      .sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 5);
  } catch { return []; }
}

const EDITABLE = ['draft', 'awaiting_approval', 'ready', 'failed', 'canceled'];
const TONE = { draft: '', awaiting_approval: 'warn', ready: 'info', uploading: 'info', processing: 'info', scheduled: 'info', published: 'ok', failed: 'danger', canceled: '' };
const PRIVACY = { public: 'Público', unlisted: 'Não listado', private: 'Privado', draft: 'Rascunho no app', friends: 'Amigos', followers: 'Seguidores' };
const NET_ICON = { youtube: 'media', instagram: 'lens', tiktok: 'audio' };
const VIDEO_EXT = ['mp4', 'mov', 'm4v', 'webm', 'mkv'];

/** Selo da rede (cor e desenho próprios; rede sem desenho usa o genérico). */
export const netBadge = (provider, small = false) => h('span', { class: `pb-net ${provider}${small ? ' sm' : ''}`, html: icon(NET_ICON[provider] || 'send', small ? 12 : 15) });
export const stateChip = pub => chip(pub.state === 'uploading' && pub.upload ? `Enviando ${pub.upload.percent}%` : pub.stateLabel, TONE[pub.state] || '', { busy: pub.state === 'uploading' || pub.state === 'processing' });
export const pubTitle = pub => pub.metadata?.title || pub.title || pub.source?.fileName || 'Sem título';

const pad2 = n => String(n).padStart(2, '0');
const dayKey = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const timeKey = d => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
export function fmtWhen(iso, { weekday = false } = {}) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleString([], { ...(weekday ? { weekday: 'short' } : {}), day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }), hour: '2-digit', minute: '2-digit' }).replace(/\./g, '');
}
const utf8Bytes = text => new TextEncoder().encode(String(text || '')).length;
/** Soma das tags como o YouTube conta: tag com espaço vale duas aspas a mais, e há uma vírgula entre elas. */
const tagsChars = list => list.reduce((sum, tag, i) => sum + tag.length + (/\s/.test(tag) ? 2 : 0) + (i ? 1 : 0), 0);
const splitTags = text => String(text || '').split(',').map(t => t.trim().replace(/^#+/, '')).filter(Boolean);

/** O que conta numa linha: onde, e em que pé está. */
export function pubLine(pub) {
  const where = [pub.providerLabel, pub.account?.title || (pub.mode === 'assisted' ? 'envio manual' : null)].filter(Boolean).join(' · ');
  let what = '';
  if (pub.state === 'uploading') what = pub.upload ? `${fmtBytes(pub.upload.bytesSent)} de ${fmtBytes(pub.upload.bytesTotal)}` : '';
  else if (pub.state === 'failed') what = pub.error?.message || '';
  else if (pub.state === 'awaiting_approval') what = pub.approval?.requestedBy ? `proposta de ${pub.approval.requestedBy} · ${ago(pub.approval.requestedAt)}` : '';
  else if (pub.when) what = fmtWhen(pub.when);
  else if (pub.suggestedDate) what = `cartão em ${new Date(`${pub.suggestedDate}T00:00:00`).toLocaleDateString([], { day: 'numeric', month: 'short' }).replace(/\./g, '')}`;
  else what = `editada ${ago(pub.updatedAt)}`;
  return [where, what].filter(Boolean).join(' · ');
}

/** Quantas coisas esperam o usuário: propostas para aprovar e contas que precisam reconectar. */
export const publishingAttention = data => (data?.publications || []).filter(p => p.state === 'awaiting_approval').length + (data?.accounts || []).filter(a => a.status === 'expired').length;

/** Resumo da última mudança quando ela veio de um agente e ainda não foi mostrada (seenAt = a última já vista). */
export const agentChange = (data, seenAt) => { const c = data?.lastChange; return c && isAgent(c.by) && c.summary && c.at !== seenAt ? c.summary : null; };

/**
 * Avisos do Windows: com o app em segundo plano (minimizado ou atrás de outra janela), em qualquer tela — inclusive no
 * editor —, o que mudou nas publicações sem o usuário (um agente propôs, um agendado entrou no ar, um envio falhou)
 * vira uma notificação do sistema. Desligável em Publicação › Preferências. Com o app em foco, só acompanha o estado,
 * para não avisar depois o que o usuário já viu.
 */
const appAway = () => document.hidden || !document.hasFocus();
(function desktopNotices() {
  if (!isTauriDesktop()) return;
  let seen = null, enabled = true;
  const tick = async () => {
    try {
      const rev = await api('/organizer/revision');
      if (!seen || rev.publishing !== seen.revision) {
        const data = await loadPublishing();
        enabled = data.settings?.notify !== false;
        const note = seen ? agentChange(data, seen.at) : null;
        if (note && enabled && appAway()) tauriInvoke('notify_user', { title: 'Publicação', body: note }).catch(() => {});
        seen = { revision: data.revision, at: data.lastChange?.at };
      }
    } catch { /* servidor iniciando ou reiniciando: tenta de novo */ }
    setTimeout(tick, document.hidden ? 8000 : 4000);
  };
  setTimeout(tick, 3000);
})();

/** Avisa quando as publicações mudam fora desta tela (agente pelo MCP, envio andando). Para sozinho ao sair da página. */
function watcher(el, onChange) {
  let timer = null;
  const tick = async () => {
    timer = null;
    if (!el.isConnected) return;
    if (!document.hidden) { try { onChange(await api('/organizer/revision')); } catch { /* servidor reiniciando: tenta de novo */ } }
    if (el.isConnected) timer = setTimeout(tick, 2500);
  };
  return { start() { if (!timer) timer = setTimeout(tick, 2500); } };
}

/* ══════════════ Conectar conta ══════════════ */

const setupHelp = network => () => h('div', { class: 'pb-steps' },
  h('ol', {}, (network.setup?.steps || []).map(s => h('li', {}, s))),
  (network.setup?.notes || []).map(n => h('p', {}, n)));

/**
 * Conecta uma conta: o usuário informa o cliente OAuth do próprio projeto, o navegador do sistema abre a autorização e
 * esta janela espera a volta. Nada aqui passa pelo agente.
 */
export function openConnectDialog(network, { onDone, onChange } = {}) {
  let step = 'client', connect = null, timer = null, closed = false, error = null, busy = false, manage = true, metrics = true;
  const body = h('div', { class: 'pb' }), footer = h('div', { class: 'row', style: { width: '100%' } });
  const dlg = openModal({ title: `Conectar ${network.label}`, width: 'min(500px, 94vw)', body, footer, onClose: () => {
    closed = true; clearTimeout(timer);
    if (connect && step === 'waiting') call('connect-cancel', { connectId: connect.connectId }).catch(() => {});
  } });
  dlg.modal.classList.add('pb-modal');
  const idInput = h('input', { type: 'text', class: 'field', value: network.client?.clientId || '', spellcheck: false, autocomplete: 'off',
    onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); start(); } } });
  const secretInput = h('input', { type: 'password', class: 'field', spellcheck: false, autocomplete: 'new-password', placeholder: network.client?.hasSecret ? 'Guardada · em branco mantém' : '',
    onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); start(); } } });

  idInput.spellcheck = false; secretInput.spellcheck = false;

  async function start() {
    if (busy) return;
    busy = true; error = null; draw();
    try {
      const id = idInput.value.trim(), secret = secretInput.value.trim();
      if (!network.client?.configured || id !== network.client.clientId || secret) {
        const r = await call('save-client', { provider: network.id, clientId: id, ...(secret ? { clientSecret: secret } : {}) });
        network = { ...network, client: r.client };
        secretInput.value = '';
      }
      connect = await call('connect-start', { provider: network.id, manage, analytics: metrics });
      step = 'waiting'; busy = false; draw();
      desktopOpenExternal(connect.authUrl);
      poll();
    } catch (err) { busy = false; error = cleanUiErrorMessage(err); draw(); }
  }
  function poll() {
    timer = setTimeout(async () => {
      if (closed || !connect) return;
      try {
        const r = await call('connect-status', { connectId: connect.connectId });
        if (r.status === 'done') { step = 'done'; toast(`Conta conectada: ${r.account.title}`); dlg.close(); onDone?.(r.account); return; }
        if (r.status !== 'waiting') { step = 'client'; connect = null; error = r.status === 'canceled' ? null : (r.error?.message || 'A conexão não foi concluída.'); draw(); return; }
      } catch { /* servidor ocupado: tenta de novo */ }
      poll();
    }, 1200);
  }
  async function back() {
    clearTimeout(timer);
    const id = connect?.connectId; connect = null; step = 'client'; draw();
    if (id) call('connect-cancel', { connectId: id }).catch(() => {});
  }
  // Sem conta conectada, o Client ID e a chave guardados podem ser apagados daqui (desconectar apaga só os tokens).
  const forget = () => openConfirmModal({ title: 'Esquecer as credenciais?', message: 'O Client ID e a chave guardados neste computador são apagados.', danger: true, confirmLabel: 'Esquecer',
    onConfirm: async () => {
      await call('remove-client', { provider: network.id });
      network = { ...network, client: { configured: false } };
      idInput.value = ''; secretInput.value = ''; secretInput.placeholder = '';
      toast('Credenciais apagadas'); draw(); onChange?.();
    } });
  function draw() {
    if (closed) return;
    if (step === 'waiting') {
      put(body,
        h('div', { class: 'pb-wait' }, h('span', { class: 'pb-wait-mark' }, netBadge(network.id)), h('b', {}, 'Autorize no navegador'), h('span', {}, 'Escolha a conta e aceite as permissões.'),
          h('div', { class: 'progress is-wait' }, h('i'))),
        h('div', { class: 'row pb-center' }, btn('Abrir de novo', () => desktopOpenExternal(connect.authUrl), { ic: 'external' }), btn('Copiar link', () => copyText(connect.authUrl, 'Link de autorização copiado'), { ic: 'copy' })));
      put(footer, h('span', { class: 'sp' }), btn('Cancelar', back));
      return;
    }
    const setup = network.setup || {};
    const useAssisted = () => { dlg.close(); openPublishDialog({ onChange: onDone || onChange }); };
    const devBlock = h('details', { class: 'pg-more pb-dev-oauth', open: Boolean(network.client?.configured || error) },
      h('summary', {}, 'Avançado: usar credencial própria de API'),
      h('div', { class: 'pb-dev-oauth-body' },
        h('label', { class: 'pn-field' }, h('span', { class: 'pb-label' }, setup.clientLabel || 'Client ID', network.setup ? hint(setupHelp(network), 'Onde consigo isso') : null), idInput),
        h('label', { class: 'pn-field' }, h('span', {}, setup.secretLabel || 'Chave do cliente'), secretInput),
        // TikTok e Meta só devolvem a autorização para o endereço cadastrado no app
        setup.redirectUri ? h('div', { class: 'pn-field' }, h('span', { class: 'pb-label' }, 'Endereço de retorno', hint('Cadastre este endereço no app da rede, exatamente assim.', 'Endereço de retorno')),
          h('div', { class: 'row' }, h('code', { class: 'pb-code grow' }, setup.redirectUri), btn('', () => copyText(setup.redirectUri, 'Endereço copiado'), { cls: 'icon ghost', ic: 'copy', title: 'Copiar' }))) : null,
        setup.permissions === false ? null : h('div', { class: 'pb-checks' },
          h('label', { class: 'pb-check' }, h('input', { type: 'checkbox', checked: manage, onchange: e => { manage = e.target.checked; } }), h('span', {}, 'Gerenciar os vídeos por aqui'),
            hint('Com esta permissão o programa também envia as legendas, coloca o vídeo nas playlists e tira ou muda a data de um vídeo que ele agendou. Sem ela, só envia o vídeo; o resto fica no site da rede.', 'Permissão de gerenciar')),
          h('label', { class: 'pb-check' }, h('input', { type: 'checkbox', checked: metrics, onchange: e => { metrics = e.target.checked; } }), h('span', {}, 'Ver o desempenho do canal'),
            hint('Leitura das visualizações, do tempo assistido e da retenção dos seus vídeos, para a aba Desempenho e para a curva de retenção na timeline. Só leitura; os números ficam neste computador.', 'Permissão de métricas')))));
    put(body,
      h('div', { class: 'pb-assist-banner' },
        h('div', { class: 'grow' },
          h('b', {}, 'Modo imediato: Envio assistido (sem configurar API)'),
          h('p', {}, `Você não precisa criar chaves no ${setup.consoleLabel || 'console de desenvolvedor'} para publicar. O Envio assistido já prepara título, descrição, capítulos, hashtags e abre a página do ${network.label} pronta. A conexão direta abaixo usa sua própria credencial OAuth enquanto o app verificado do Phanes não entra no ar.`)),
        btn('Usar envio assistido agora', useAssisted, { cls: 'primary sm', ic: 'send' })),
      devBlock,
      error ? h('div', { class: 'pn-banner danger', role: 'alert' }, h('div', { class: 'grow' }, error)) : null);
    put(footer, network.setup?.console ? btn(setup.consoleLabel || 'Google Cloud', () => desktopOpenExternal(network.setup.console), { cls: 'ghost', ic: 'external' }) : null,
      network.client?.configured && !network.connected ? btn('Esquecer', forget, { cls: 'ghost', ic: 'trash', disabled: busy }) : null, h('span', { class: 'sp' }),
      btn('Cancelar', () => dlg.close()), btn(busy ? 'Abrindo…' : 'Conectar via API', start, { cls: network.client?.configured ? 'primary' : '', disabled: busy }));
  }
  draw();
  // quando já há Client ID configurado (seção aberta), foca o campo seguinte
  setTimeout(() => { if (!closed && step === 'client' && network.client?.configured) (idInput.value ? secretInput : idInput).focus(); }, 60);
  return dlg;
}

/* ══════════════ Padrões do canal ══════════════ */

/** Menu de playlists com marcação: fica aberto enquanto se escolhe (reabre no mesmo lugar a cada clique). */
function openPlaylistMenu(x, y, { lists, chosen, toggle, refresh }) {
  const all = lists();
  openMenu(x, y, [
    ...all.map(pl => ({ label: pl.title, icon: chosen().includes(pl.id) ? 'check' : '', kbd: pl.privacy && pl.privacy !== 'public' ? (PRIVACY[pl.privacy] || '').toLowerCase() : null,
      action: () => { toggle(pl.id); openPlaylistMenu(x, y, { lists, chosen, toggle, refresh }); } })),
    all.length ? '-' : { label: 'O canal ainda não tem playlists', disabled: true },
    { label: 'Atualizar lista', icon: 'refresh', action: async () => { await refresh(); openPlaylistMenu(x, y, { lists, chosen, toggle, refresh }); } }
  ]);
}
const playlistNames = (ids, lists) => ids.map(id => lists.find(pl => pl.id === id)?.title || 'Playlist');
const langLabel = (network, code) => (network.captionLanguages || []).find(([id]) => id === code)?.[1] || code;

/**
 * O que entra sozinho em toda publicação nova desta conta (do usuário ou proposta por um agente): rodapé da descrição,
 * tags fixas, categoria, visibilidade, horário, playlists e legendas. Sempre dá para mudar antes de enviar.
 */
export function openChannelDefaults(account, network, { onDone, onReconnect } = {}) {
  const d = account.defaults || {}, manage = account.capabilities?.manage === true;
  const form = { descriptionFooter: d.descriptionFooter || '', tags: (d.tags || []).join(', '), categoryId: d.categoryId || '', privacy: d.privacy || '', time: d.time || '',
    playlistIds: [...(d.playlistIds || [])], captions: d.captions === true, captionLanguage: d.captionLanguage || '', notifySubscribers: d.notifySubscribers !== false };
  let lists = account.playlists || [], busy = false, error = null, closed = false;
  const body = h('div', { class: 'pb' }), footer = h('div', { class: 'row', style: { width: '100%' } });
  const dlg = openModal({ title: 'Padrões do canal', width: 'min(560px, 94vw)', body, footer, onClose: () => { closed = true; } });
  dlg.modal.classList.add('pb-modal');
  const loadLists = async (refresh = false) => { try { const r = await call('playlists', { accountId: account.id, refresh }); lists = r.playlists || []; } catch (err) { fail(err); } if (!closed) draw(); };
  const save = async () => {
    if (busy) return;
    busy = true; error = null; draw();
    try {
      const r = await call('account-defaults', { accountId: account.id, descriptionFooter: form.descriptionFooter, tags: splitTags(form.tags), categoryId: form.categoryId || null, privacy: form.privacy || null, time: form.time || null,
        notifySubscribers: form.notifySubscribers, captionLanguage: form.captionLanguage || null, ...(manage ? { playlistIds: form.playlistIds, captions: form.captions } : {}) });
      toast('Padrões do canal salvos'); dlg.close(); onDone?.(r.account);
    } catch (err) { busy = false; error = { message: cleanUiErrorMessage(err), field: err.data?.field || null }; draw(); }
  };
  const select = (key, options, empty) => h('select', { class: 'field', onchange: e => { form[key] = e.target.value; } }, h('option', { value: '', selected: !form[key] }, empty), options.map(([value, label]) => h('option', { value, selected: value === form[key] }, label)));
  function draw() {
    if (closed) return;
    const names = playlistNames(form.playlistIds, lists);
    const pick = e => { const r = e.currentTarget.getBoundingClientRect(); openPlaylistMenu(r.left, r.bottom + 4, { lists: () => lists, chosen: () => form.playlistIds, refresh: () => loadLists(true),
      toggle: pid => { form.playlistIds = form.playlistIds.includes(pid) ? form.playlistIds.filter(x => x !== pid) : [...form.playlistIds, pid]; draw(); } }); };
    put(body,
      h('div', { class: 'pb-head' }, netBadge(network.id), h('div', { class: 'grow' }, h('b', {}, account.title), h('span', {}, [account.handle, network.label].filter(Boolean).join(' · '))),
        hint('Entram sozinhos em toda publicação nova desta conta, sua ou proposta por um agente. Dá para mudar em cada vídeo antes de enviar.', 'Padrões do canal')),
      h('label', { class: `pn-field${error?.field === 'descriptionFooter' ? ' bad' : ''}` }, h('span', {}, 'Rodapé da descrição'),
        h('textarea', { class: 'field', rows: 3, maxLength: 2000, value: form.descriptionFooter, placeholder: 'Links, redes e créditos que vão no fim de toda descrição', oninput: e => { form.descriptionFooter = e.target.value; } })),
      h('label', { class: 'pn-field' }, h('span', {}, 'Tags fixas'), h('input', { type: 'text', class: 'field', value: form.tags, placeholder: 'separadas por vírgula', oninput: e => { form.tags = e.target.value; } })),
      h('div', { class: 'pb-grid2' },
        h('label', { class: 'pn-field' }, h('span', {}, 'Categoria'), select('categoryId', network.categories || [], 'Sem padrão')),
        h('label', { class: 'pn-field' }, h('span', {}, 'Visibilidade'), select('privacy', network.privacyOptions.map(p => [p, PRIVACY[p] || p]), 'A última usada')),
        h('label', { class: `pn-field${error?.field === 'time' ? ' bad' : ''}` }, h('span', {}, 'Horário de publicação'), h('input', { type: 'time', class: 'field', value: form.time, onchange: e => { form.time = e.target.value; } })),
        h('label', { class: 'pn-field' }, h('span', {}, 'Idioma das legendas'), select('captionLanguage', network.captionLanguages || [], (network.captionLanguages || [])[0]?.[1] || 'Padrão'))),
      manage ? h('div', { class: `pn-field${error?.field === 'playlists' ? ' bad' : ''}` }, h('span', {}, 'Playlists'),
        h('div', { class: 'pb-picks' }, names.map(name => chip(name, '', { plain: true })), btn(names.length ? 'Mudar' : 'Escolher', pick, { cls: 'sm', ic: names.length ? null : 'plus' }))) : null,
      h('div', { class: 'pb-checks' },
        manage ? h('label', { class: 'pb-check' }, h('input', { type: 'checkbox', checked: form.captions, onchange: e => { form.captions = e.target.checked; } }), h('span', {}, 'Enviar as legendas do projeto'),
          hint('Quando o projeto tem legendas, elas vão junto como faixa de legendas do vídeo (as que o espectador liga e desliga, e que a busca da rede lê).', 'Legendas')) : null,
        h('label', { class: 'pb-check' }, h('input', { type: 'checkbox', checked: form.notifySubscribers, onchange: e => { form.notifySubscribers = e.target.checked; } }), h('span', {}, 'Notificar inscritos'))),
      manage ? null : h('div', { class: 'pn-banner inline' }, h('span', { class: 'grow' }, 'Playlists e legendas pedem a permissão de gerenciar.'), onReconnect ? btn('Conectar de novo', () => { dlg.close(); onReconnect(); }, { cls: 'sm' }) : null),
      error ? h('div', { class: 'pn-banner danger', role: 'alert' }, h('div', { class: 'grow' }, error.message)) : null);
    put(footer, h('span', { class: 'sp' }), btn('Cancelar', () => dlg.close(), { disabled: busy }), btn(busy ? 'Salvando…' : 'Salvar', save, { cls: 'primary', disabled: busy }));
  }
  draw();
  if (manage && !account.playlistsAt) loadLists();
  return dlg;
}

/* ══════════════ Diálogo "Publicar" ══════════════ */

/**
 * Abre uma publicação (id) ou começa uma nova a partir de uma exportação (jobId), de um projeto ou de um cartão do quadro.
 * A aprovação acontece aqui: o botão principal diz exatamente o que vai acontecer, e o envio leva junto o retrato
 * (fingerprint) do que estava na tela — se a publicação mudou por fora, o servidor recusa e a tela recarrega.
 */
export function openPublishDialog({ id = null, jobId = null, projectId = null, cardId = null, date = null, onChange } = {}) {
  let over = null, pub = null, sources = [], form = null, saved = '', defaults = null;
  let busy = '', error = null, closed = false, timer = null, editing = false, seenRevision = -1;
  const ts = { open: false, data: null, text: null, busy: '', err: null }; // candidatas de miniatura (sobrevive aos redesenhos)
  const body = h('div', { class: 'pb' }), footer = h('div', { class: 'row', style: { width: '100%' } });
  const dlg = openModal({ title: 'Publicar', width: 'min(720px, 95vw)', body, footer, onClose: () => { closed = true; clearTimeout(timer); onChange?.(); } });
  dlg.modal.classList.add('pb-modal');
  put(body, h('div', { class: 'pg-skel' }, h('i'), h('i'), h('i')));

  const network = () => over.networks.find(n => n.id === form.provider) || over.networks[0];
  const accountsOf = providerId => over.accounts.filter(a => a.provider === providerId && a.status !== 'expired');
  const account = () => over.accounts.find(a => a.id === form.accountId) || null;
  const tags = () => splitTags(form.tags);
  const publishAt = () => { if (!form.schedule || !form.date || !form.time) return null; const d = new Date(`${form.date}T${form.time}`); return Number.isNaN(d.getTime()) ? null : d.toISOString(); };
  /** Legendas e playlists só existem no envio por uma conta conectada com a permissão de gerenciar. */
  const canManage = () => account()?.capabilities?.manage === true && account()?.status !== 'expired';
  /** De onde saem as legendas e quantas falas há: o arquivo que o usuário escolheu ou as do projeto. */
  const capInfo = () => {
    const kept = pub?.metadata.captions, d = defaults?.captions;
    if (form.captionsPath) return { source: 'file', fileName: String(form.captionsPath).split(/[\\/]/).pop(), cues: null, available: true };
    if (form.captionsPath !== null && kept?.source === 'file' && kept.fileName) return { source: 'file', fileName: kept.fileName, cues: kept.cues, available: true };
    const cues = d?.cues ?? (kept?.source !== 'file' ? kept?.cues : 0) ?? 0;
    return { source: 'project', cues, available: cues > 0 };
  };
  const payload = () => {
    const net = network(), manage = canManage();
    return { title: form.title, description: form.description, tags: tags(), categoryId: form.categoryId || null,
      ...(net.privacyOptions.includes(form.privacy) ? { privacy: form.schedule && net.privacyOptions.includes('public') ? 'public' : form.privacy } : {}),
      publishAt: publishAt(), madeForKids: form.madeForKids, syntheticMedia: form.syntheticMedia, notifySubscribers: form.notifySubscribers, cardId: form.cardId || null,
      ...(form.thumbnailPath !== undefined ? { thumbnailPath: form.thumbnailPath } : {}),
      ...(net.captionLanguages ? { playlistIds: manage ? form.playlistIds : [], captions: manage && form.captions && capInfo().available, ...(form.captionLanguage ? { captionLanguage: form.captionLanguage } : {}),
        ...(manage && form.captionsPath !== undefined ? { captionsPath: form.captionsPath } : {}) } : {}) };
  };
  const sourceArgs = () => (form.filePath ? { filePath: form.filePath, ...(form.projectId ? { projectId: form.projectId } : {}) } : form.jobId ? { jobId: form.jobId } : form.projectId ? { projectId: form.projectId } : {});
  const snapshot = () => JSON.stringify([form.provider, form.accountId, form.jobId, form.filePath, payload()]);
  const dirty = () => !pub || snapshot() !== saved;
  /** Já foi (ou está indo) para a rede: dali em diante a tela é de acompanhamento, não de edição. */
  const sent = () => Boolean(pub) && (!EDITABLE.includes(pub.state) || Boolean(pub.remote?.id));

  function formFrom(p) {
    const at = p.metadata.publishAt ? new Date(p.metadata.publishAt) : null;
    return { provider: p.provider, accountId: p.account?.id || null, source: p.source, jobId: p.source?.jobId || null, filePath: null, projectId: p.projectId, cardId: p.cardId,
      title: p.metadata.title, description: p.metadata.description, tags: p.metadata.tags.join(', '), categoryId: p.metadata.categoryId || '', privacy: p.metadata.privacy || 'private',
      schedule: Boolean(at), date: at ? dayKey(at) : (p.suggestedDate || ''), time: at ? timeKey(at) : defaultTime(), fromCard: !at && Boolean(p.suggestedDate),
      madeForKids: p.metadata.madeForKids, syntheticMedia: p.metadata.syntheticMedia, notifySubscribers: p.metadata.notifySubscribers, thumbnail: p.metadata.thumbnail, thumbnailPath: undefined,
      playlistIds: [...(p.metadata.playlistIds || [])], captions: p.metadata.captions?.enabled === true, captionLanguage: p.metadata.captions?.language || null, captionsPath: undefined };
  }
  const defaultsArgs = (pid = form?.projectId, aid = form?.accountId, net = form?.provider) => ({ ...(pid ? { projectId: pid } : {}), ...(aid ? { accountId: aid } : {}), ...(net ? { provider: net } : {}) });
  /** Hora sugerida: a última que o usuário usou; sem histórico, a próxima hora cheia. */
  function defaultTime() {
    const last = lsGet('cs.publish.time', '');
    if (/^\d{2}:\d{2}$/.test(last)) return last;
    const d = new Date(); d.setHours(d.getHours() + 1, 0, 0, 0);
    return timeKey(d);
  }
  function adopt(next, { keepForm = false } = {}) {
    pub = next;
    if (!keepForm) abReset(); // versões A/B mudaram por fora (agente) ou foram gravadas: relê da publicação
    if (!keepForm || !form) form = formFrom(next);
    else { form.source = next.source; form.thumbnail = next.metadata.thumbnail; form.thumbnailPath = undefined; form.captionsPath = undefined; form.filePath = null; form.jobId = next.source?.jobId || null; form.cardId = next.cardId; form.projectId = next.projectId; }
    saved = snapshot();
  }
  /** A lista de playlists fica guardada com a conta; na primeira vez ela é lida da rede. */
  async function loadPlaylists(refresh = false) {
    const acc = account();
    if (!acc || acc.capabilities?.manage !== true || (acc.playlistsAt && !refresh)) return;
    try { const r = await call('playlists', { accountId: acc.id, refresh }); acc.playlists = r.playlists || []; acc.playlistsAt = r.fetchedAt || new Date().toISOString(); if (!closed) paintExtras(); }
    catch (err) { if (refresh) fail(err); }
  }
  /** Trocou a conta (ou a rede): os padrões do canal acompanham, sem atropelar o que o usuário já escreveu. */
  async function switchAccount(nextId) {
    const before = defaults;
    form.accountId = nextId || null;
    form.playlistIds = []; // playlists são de cada canal
    const next = await call('defaults', defaultsArgs()).catch(() => null);
    if (next) {
      if (!form.description.trim() || form.description === (before?.description || '')) form.description = next.description;
      if (!form.tags.trim() || form.tags === (before?.tags || []).join(', ')) form.tags = (next.tags || []).join(', ');
      form.playlistIds = [...(next.playlistIds || [])];
      if (!pub) {
        form.categoryId = next.categoryId || '';
        if (next.privacy && network().privacyOptions.includes(next.privacy)) form.privacy = next.privacy;
        if (next.time) form.time = next.time;
        form.notifySubscribers = next.notifySubscribers !== false;
        form.captions = next.captions?.enabled === true;
        form.captionLanguage = next.captions?.language || null;
      }
      defaults = next;
    }
    if (closed) return;
    render();
    loadPlaylists();
  }

  async function init() {
    try {
      over = await loadPublishing();
      seenRevision = over.revision;
      if (id) {
        const r = await call('get', { id });
        adopt(r.publication);
        // o que o projeto tem para enviar como legenda (a publicação só guarda o que já foi escolhido)
        if (EDITABLE.includes(pub.state) && !pub.remote?.id) defaults = await call('defaults', defaultsArgs()).catch(() => null);
      } else {
        const net = over.networks.find(n => n.mode === 'api' && accountsOf(n.id).length) || over.networks[0];
        const accountId = accountsOf(net.id)[0]?.id || null;
        const src = await call('sources', projectId ? { projectId } : {}).catch(() => ({ sources: [] }));
        sources = src.sources || [];
        const picked = sources.find(s => s.jobId === jobId) || (jobId ? null : sources[0]) || null;
        const pid = picked?.projectId || projectId || null;
        // textos do projeto com os padrões do canal por cima (rodapé, tags fixas, categoria, visibilidade, horário, playlists, legendas)
        defaults = pid || accountId ? await call('defaults', defaultsArgs(pid, accountId, net.id)).catch(() => null) : null;
        const day = date || defaults?.card?.due || '', future = day && day >= dayKey(new Date());
        form = { provider: net.id, accountId, source: picked || (jobId ? { jobId, fileName: 'Exportação concluída', bytes: 0 } : null), jobId: picked?.jobId || jobId || null, filePath: null, projectId: pid, cardId: cardId || defaults?.card?.id || null,
          title: defaults?.title || '', description: defaults?.description || '', tags: (defaults?.tags || []).join(', '), categoryId: defaults?.categoryId || '',
          privacy: defaults?.privacy && net.privacyOptions.includes(defaults.privacy) ? defaults.privacy : lsGet('cs.publish.privacy', 'private'),
          schedule: Boolean(future), date: future ? day : '', time: defaults?.time || defaultTime(), fromCard: Boolean(future),
          madeForKids: false, syntheticMedia: false, notifySubscribers: defaults ? defaults.notifySubscribers !== false : true, thumbnail: null, thumbnailPath: undefined,
          playlistIds: [...(defaults?.playlistIds || [])], captions: defaults?.captions?.enabled === true, captionLanguage: defaults?.captions?.language || null, captionsPath: undefined };
      }
      render();
      tick();
      loadPlaylists();
    } catch (err) {
      put(body, h('div', { class: 'pg-empty' }, h('span', {}, cleanUiErrorMessage(err)), btn('Fechar', () => dlg.close(), { cls: 'sm' })));
    }
  }

  /* acompanha o que muda por fora (agente, envio andando) sem atropelar o que o usuário está digitando */
  function tick() {
    clearTimeout(timer);
    if (closed) return;
    timer = setTimeout(async () => {
      if (closed) return;
      try {
        if (pub && !busy && !document.hidden) {
          const rev = await api('/organizer/revision');
          if (rev.publishing !== seenRevision) {
            seenRevision = rev.publishing;
            const [fresh, nextOver] = await Promise.all([call('get', { id: pub.id }), loadPublishing()]);
            over = nextOver;
            const changed = fresh.publication.fingerprint !== pub.fingerprint || fresh.publication.state !== pub.state || fresh.publication.updatedAt !== pub.updatedAt || JSON.stringify(fresh.publication.upload) !== JSON.stringify(pub.upload);
            if (changed && !busy) {
              const typing = EDITABLE.includes(fresh.publication.state) && dirty();
              if (!typing) { adopt(fresh.publication); render(); }
            } else if (!busy && JSON.stringify(fresh.publication.quality) !== JSON.stringify(pub.quality)) {
              // a checagem terminou: só a linha dela muda, sem mexer no que está sendo digitado
              pub.quality = fresh.publication.quality;
              paintExtras();
            }
          }
        }
      } catch { /* servidor ocupado: tenta de novo */ }
      tick();
    }, pub?.state === 'uploading' || pub?.quality?.status === 'running' ? 1000 : 2500);
  }

  async function persist() {
    const args = payload();
    let r;
    if (pub && pub.provider !== form.provider) { await call('remove', { id: pub.id }); pub = null; }
    if (!pub) r = await call('prepare', { provider: form.provider, ...(form.accountId ? { accountId: form.accountId } : { assisted: true }), ...sourceArgs(), ...args });
    else {
      const sourceChanged = Boolean(form.filePath) || (form.jobId || null) !== (pub.source?.jobId || null);
      r = await call('update', { id: pub.id, accountId: form.accountId || null, ...(sourceChanged ? sourceArgs() : {}), ...args });
    }
    seenRevision = r.revision ?? seenRevision;
    adopt(r.publication, { keepForm: true });
    return r.publication;
  }
  const run = async (name, fn) => {
    if (busy) return;
    busy = name; error = null; render();
    try { await fn(); }
    catch (err) {
      error = { message: cleanUiErrorMessage(err), field: err.data?.field || null };
      if (err.data?.code === 'STALE_APPROVAL' && pub) { try { adopt((await call('get', { id: pub.id })).publication); } catch {} }
    }
    busy = ''; if (!closed) render();
  };
  const save = () => run('save', async () => { await persist(); toast('Rascunho salvo'); });
  const approve = () => run('approve', async () => {
    if (dirty()) await persist();
    if (pub.validation.errors.length) { const first = pub.validation.errors[0]; error = { message: first.message, field: first.field }; return; }
    const r = await call('approve', { id: pub.id, fingerprint: pub.fingerprint });
    if (form.schedule && form.time) lsSet('cs.publish.time', form.time); else if (form.privacy) lsSet('cs.publish.privacy', form.privacy);
    seenRevision = r.revision ?? seenRevision;
    editing = false;
    adopt(r.publication);
    tick();
  });
  const act = (name, fn, done) => run(name, async () => { const r = await fn(); if (r?.publication) { seenRevision = r.revision ?? seenRevision; adopt(r.publication); } if (done) toast(typeof done === 'function' ? done(r) : done); });
  /** Checa o arquivo que vai ser enviado. O resultado fica guardado na publicação; a tela acompanha até terminar. */
  const checkQuality = () => run('quality', async () => {
    if (dirty()) await persist();
    const r = await call('quality', { id: pub.id });
    pub.quality = r.publication.quality;
    tick();
  });
  let paintExtras = () => {};

  /* ── teste A/B de título e miniatura (YouTube "Testar e comparar") ── */
  // A versão principal é a própria proposta (título e miniatura do formulário); as outras ficam guardadas na publicação.
  const AB_IDS = ['A', 'B', 'C'];
  const ab = { open: false, rows: null, busy: '', steps: null, winner: '', shares: {} };
  const abReset = () => { ab.rows = null; ab.steps = null; };
  function abRowsOf() {
    if (ab.rows) return ab.rows;
    const v = pub?.variants;
    ab.rows = v ? v.list.map(x => ({ id: x.id, primary: x.id === v.primary, title: x.title, note: x.note || '', thumbPath: undefined, thumbName: x.thumbnail?.name || null }))
      : [{ id: 'A', primary: true, title: '', note: '', thumbPath: undefined, thumbName: null }, { id: 'B', primary: false, title: '', note: '', thumbPath: undefined, thumbName: null }];
    return ab.rows;
  }
  const abThumbSrc = id => pub ? `${apiUrl(`/publishing/thumbnail?id=${encodeURIComponent(pub.id)}&variant=${id}`)}&v=${encodeURIComponent(pub.updatedAt)}` : null;
  async function abSave() {
    if (!pub || dirty()) await persist();
    const rows = abRowsOf(), primary = AB_IDS[Math.max(0, rows.findIndex(r => r.primary))];
    const variants = rows.map(r => r.primary ? { title: form.title, note: r.note } : { title: r.title, note: r.note, ...(r.thumbPath !== undefined ? { thumbnailPath: r.thumbPath } : {}) });
    const r = await call('variants', { id: pub.id, variants, primary });
    seenRevision = r.revision ?? seenRevision; adopt(r.publication, { keepForm: false }); abReset();
    toast(`${variants.length} versões guardadas`);
  }
  function abBlock({ status = false } = {}) {
    if (form?.provider !== 'youtube' && pub?.provider !== 'youtube') return null;
    const v = pub?.variants || null;
    if (status && !v) return null;
    const head = (label, statusText, actions) => h('div', { class: 'row-item pb-extra pb-ab-head' }, h('span', { class: 'pb-extra-ic', html: icon('layers', 15) }),
      h('div', { class: 'grow' }, h('b', {}, label), h('span', {}, statusText)), actions);
    const doneText = v?.status === 'done' ? `Venceu ${v.winner}${v.shares?.[v.winner] !== undefined ? ` · ${String(v.shares[v.winner]).replace('.', ',')}%` : ''}` : null;
    const stText = !v ? 'Desligado' : v.status === 'running' ? `Em teste · ${v.list.length} versões` : v.status === 'done' ? doneText : `${v.list.length} versões · principal ${v.primary}`;
    const el = h('div', { class: 'pb-ab' });
    // edição (antes de iniciar o teste)
    const editor = () => {
      const rows = abRowsOf();
      // o botão reflete os campos a cada tecla (o bloco só repinta em ações, não ao digitar)
      const incomplete = () => rows.some(r => !r.primary && !r.title.trim());
      const save = btn(busy === 'ab' ? 'Guardando…' : 'Guardar versões', () => run('ab', abSave), { cls: 'sm', disabled: Boolean(busy) || incomplete() });
      const syncSave = () => { save.disabled = Boolean(busy) || incomplete(); };
      const rowEl = (r, i) => {
        const pick = async () => {
          const chosen = await desktopPickPath({ mode: 'file', title: `Miniatura da versão ${AB_IDS[i]}`, filters: [['Imagem', ['jpg', 'jpeg', 'png']]] }).catch(() => null);
          if (!chosen) return; r.thumbPath = chosen; r.thumbName = String(chosen).split(/[\\/]/).pop(); paint();
        };
        const src = r.primary ? (pub?.metadata.thumbnail ? `${apiUrl(`/publishing/thumbnail?id=${encodeURIComponent(pub.id)}`)}&v=${encodeURIComponent(pub.updatedAt)}` : null) : r.thumbPath === undefined && r.thumbName ? abThumbSrc(r.id) : null;
        const menu = () => [
          r.primary ? null : { label: 'Usar como principal', icon: 'star', action: () => { const was = rows.find(x => x.primary); if (was) { was.title = form.title; } rows.forEach(x => { x.primary = x === r; }); form.title = r.title; paint(); render(); } },
          rows.length > 2 && !r.primary ? { label: 'Remover versão', icon: 'trash', action: () => { rows.splice(i, 1); paint(); } } : null
        ].filter(Boolean);
        return h('div', { class: `pb-ab-row${r.primary ? ' is-main' : ''}` },
          h('span', { class: 'pb-ab-id', title: r.primary ? 'Principal: é o que vai no envio' : `Versão ${AB_IDS[i]}` }, AB_IDS[i]),
          h('button', { type: 'button', class: `pb-thumb-box sm${src || r.thumbName ? ' has' : ''}`, title: r.primary ? 'A miniatura principal muda acima' : 'Escolher a miniatura', disabled: r.primary, onclick: r.primary ? null : pick },
            src ? h('img', { src, alt: '' }) : r.thumbName ? h('span', { class: 'pb-ab-file' }, r.thumbName) : iconEl('image', 15)),
          r.primary ? h('div', { class: 'grow pb-ab-main' }, h('b', {}, form.title || 'Sem título'), h('span', {}, 'principal')) :
            h('div', { class: 'grow pb-ab-fields' },
              h('input', { type: 'text', class: 'field', value: r.title, maxLength: 100, placeholder: 'Outro título', 'aria-label': `Título da versão ${AB_IDS[i]}`, oninput: e => { r.title = e.target.value; syncSave(); } }),
              h('input', { type: 'text', class: 'field sm', value: r.note, maxLength: 300, placeholder: 'A ideia que esta versão testa', 'aria-label': `Ideia da versão ${AB_IDS[i]}`, oninput: e => { r.note = e.target.value; } })),
          menu().length ? moreButton(menu, { label: `Opções da versão ${AB_IDS[i]}` }) : h('span', { class: 'pb-ab-sp' }));
      };
      return [h('div', { class: 'pb-ab-rows' }, rows.map(rowEl)),
        h('div', { class: 'row pb-ab-bar' },
          rows.length < 3 ? btn('Versão', () => { rows.push({ id: AB_IDS[rows.length], primary: false, title: '', note: '', thumbPath: undefined, thumbName: null }); paint(); }, { cls: 'ghost sm', ic: 'plus' }) : null,
          v ? btn('Desligar', () => run('ab', async () => { const r = await call('variants', { id: pub.id, variants: null }); adopt(r.publication, { keepForm: true }); abReset(); ab.open = false; }), { cls: 'ghost sm' }) : null,
          h('span', { class: 'sp' }),
          hint('O YouTube mostra cada versão a uma parte do público e fica com a que rende mais tempo de exibição (de dias a duas semanas). O teste começa no Studio depois do envio; aqui você prepara as versões e registra quem venceu, para os próximos títulos aprenderem.', 'Teste A/B'),
          save)];
    };
    // depois do envio: iniciar no Studio e registrar o resultado
    const runner = () => {
      if (v.status === 'done') {
        const learned = h('span', { class: 'pn-meta' }, 'Virou uma preferência proposta no aprendizado editorial.');
        return [h('div', { class: 'pb-ab-rows' }, v.list.map(x => h('div', { class: `pb-ab-row${x.id === v.winner ? ' is-win' : ''}` }, h('span', { class: 'pb-ab-id' }, x.id),
          h('div', { class: 'grow pb-ab-main' }, h('b', {}, x.title), h('span', {}, [x.id === v.winner ? 'venceu' : null, v.shares?.[x.id] !== undefined ? `${String(v.shares[x.id]).replace('.', ',')}%` : null, x.thumbnail?.name || null].filter(Boolean).join(' · ')))))), learned];
      }
      const steps = ab.steps;
      const start = () => run('ab', async () => { const r = await call('test-start', { id: pub.id }); ab.steps = r.steps; seenRevision = r.revision ?? seenRevision; adopt(r.publication, { keepForm: true }); });
      const record = () => run('ab', async () => {
        const shares = Object.fromEntries(Object.entries(ab.shares).filter(([, x]) => String(x).trim() !== '').map(([k, x]) => [k, Number(String(x).replace(',', '.'))]));
        const r = await call('test-result', { id: pub.id, winner: ab.winner, ...(Object.keys(shares).length ? { shares } : {}) });
        seenRevision = r.revision ?? seenRevision; adopt(r.publication, { keepForm: true });
        toast(r.learning?.proposed ? 'Resultado guardado · virou preferência proposta' : 'Resultado guardado');
      });
      const list = h('div', { class: 'pb-ab-rows' }, v.list.map(x => h('div', { class: `pb-ab-row${x.id === v.primary ? ' is-main' : ''}` }, h('span', { class: 'pb-ab-id' }, x.id),
        h('button', { type: 'button', class: `pb-thumb-box sm${x.thumbnail ? ' has' : ''}`, title: x.thumbnail?.path ? 'Mostrar o arquivo' : '', onclick: x.thumbnail?.path ? () => desktopOpenPath({ targetPath: x.thumbnail.path, reveal: true }).catch(fail) : null },
          x.thumbnail ? h('img', { src: abThumbSrc(x.id), alt: '' }) : iconEl('image', 15)),
        h('div', { class: 'grow pb-ab-main' }, h('b', {}, x.title), h('span', {}, x.note || (x.id === v.primary ? 'principal · já está no vídeo' : ''))),
        btn('', () => copyText(x.title, `Título ${x.id} copiado`), { cls: 'icon ghost', ic: 'copy', title: `Copiar o título ${x.id}` }),
        v.status === 'running' ? h('input', { type: 'radio', name: 'pb-ab-win', class: 'pb-ab-radio', 'aria-label': `Venceu ${x.id}`, checked: ab.winner === x.id, onchange: () => { ab.winner = x.id; paint(); } }) : null,
        v.status === 'running' ? h('input', { type: 'text', inputmode: 'decimal', class: 'field pb-ab-share', placeholder: '%', 'aria-label': `Fatia do tempo de exibição de ${x.id}`, value: ab.shares[x.id] ?? '', oninput: e => { ab.shares[x.id] = e.target.value; } }) : null)));
      const studio = steps?.studioUrl || pub.remote?.studioUrl || (pub.remote?.id ? `https://studio.youtube.com/video/${encodeURIComponent(pub.remote.id)}/edit` : null);
      return [list,
        steps ? h('div', { class: 'pb-steps' }, h('ol', {}, steps.steps.map(s => h('li', {}, s)))) : null,
        h('div', { class: 'row pb-ab-bar' },
          studio ? btn('Abrir no Studio', () => desktopOpenExternal(studio), { cls: 'ghost sm', ic: 'external' }) : null,
          h('span', { class: 'sp' }),
          v.status === 'draft' ? btn(busy === 'ab' ? 'Iniciando…' : 'Iniciar teste', start, { cls: 'sm primary', disabled: Boolean(busy) || v.list.length < 2 || !pub.remote?.id && !pub.remote?.manual }) : null,
          v.status === 'running' ? btn(busy === 'ab' ? 'Guardando…' : 'Registrar vencedora', record, { cls: 'sm primary', disabled: Boolean(busy) || !ab.winner }) : null)];
    };
    const paint = () => {
      const body = ab.open ? (status || sent() ? runner() : editor()) : [];
      put(el, head('Teste A/B', stText, btn(ab.open ? 'Fechar' : v ? 'Abrir' : 'Preparar', () => { ab.open = !ab.open; paint(); }, { cls: 'ghost sm', 'aria-expanded': String(ab.open) })), ...body);
    };
    paint();
    return el;
  }

  /* ── partes do formulário ── */
  function sourceStrip({ readOnly = false } = {}) {
    const s = form?.source || pub?.source;
    const facts = s ? [s.durationSeconds ? fmtDur(s.durationSeconds) : null, s.width && s.height ? `${s.width}×${s.height}` : null, s.bytes ? fmtBytes(s.bytes) : null].filter(Boolean).join(' · ') : '';
    const pickFile = async () => {
      const chosen = await desktopPickPath({ mode: 'file', title: 'Escolher o vídeo', filters: [['Vídeo', VIDEO_EXT]] }).catch(() => null);
      if (!chosen) return;
      const name = String(chosen).split(/[\\/]/).pop();
      form.filePath = chosen; form.jobId = null; form.source = { fileName: name, bytes: 0, durationSeconds: null, width: null, height: null };
      render();
    };
    const pickSource = async src => {
      const otherProject = src.projectId !== form.projectId;
      form.jobId = src.jobId; form.filePath = null; form.source = src; form.projectId = src.projectId;
      if (otherProject) {
        // outro projeto: os textos sugeridos acompanham, mas só nos campos que o usuário ainda não mexeu
        const before = defaults, next = await call('defaults', defaultsArgs(src.projectId)).catch(() => null);
        if (next) {
          if (!form.title || form.title === (before?.title || '')) form.title = next.title;
          if (!form.description || form.description === (before?.description || '')) form.description = next.description;
          if (!form.tags || form.tags === (before?.tags || []).join(', ')) form.tags = (next.tags || []).join(', ');
          if (!pub) { form.cardId = next.card?.id || null; form.captions = next.captions?.enabled === true; }
          defaults = next;
        }
      }
      if (form.captionsPath === undefined && !capInfo().available) form.captions = false;
      render();
    };
    const change = async e => {
      const r = e.currentTarget.getBoundingClientRect();
      if (!sources.length) { try { sources = (await call('sources', {})).sources || []; } catch {} }
      openMenu(r.left, r.bottom + 4, [
        ...sources.slice(0, 12).map(src => ({ label: `${src.fileName} · ${src.projectTitle}`, icon: src.jobId === form.jobId ? 'check' : 'film', action: () => pickSource(src) })),
        sources.length ? '-' : null,
        { label: 'Escolher arquivo…', icon: 'folder', action: pickFile }
      ]);
    };
    return h('div', { class: `pb-source${s?.missing ? ' bad' : ''}${error?.field === 'source' ? ' bad' : ''}` },
      h('span', { class: 'pb-source-ic', html: icon('film', 16) }),
      h('div', { class: 'grow' }, h('b', { title: s?.file || s?.fileName || '' }, s?.fileName || 'Nenhum vídeo escolhido'),
        h('span', {}, s?.missing ? 'Arquivo não encontrado' : s ? (facts || (pub?.projectTitle ?? '')) : 'Exporte o vídeo no editor ou escolha um arquivo')),
      readOnly ? (s?.file ? btn('', () => desktopOpenPath({ targetPath: s.file, reveal: true }).catch(fail), { cls: 'icon ghost', ic: 'folder', title: 'Mostrar na pasta' }) : null)
        : btn(s ? 'Trocar' : 'Escolher', change, { cls: s ? 'ghost sm' : 'sm' }));
  }

  function counter(get, max) {
    const el = h('span', { class: 'pb-count' });
    const paint = () => { const n = get(); el.textContent = `${n}/${max}`; el.classList.toggle('over', n > max); };
    paint();
    return { el, paint };
  }
  function labeled(label, control, { count = null, field = null, extra = null } = {}) {
    return h('label', { class: `pn-field${error?.field === field && field ? ' bad' : ''}` }, h('span', { class: 'pb-label' }, label, extra, h('span', { class: 'sp' }), count?.el || null), control);
  }

  function renderForm() {
    const net = network(), acc = account(), direct = Boolean(acc), lim = net.limits || {};
    const agent = pub && pub.state === 'awaiting_approval' && isAgent(pub.approval?.requestedBy);
    const check = pub && !dirty() ? pub.validation : { errors: [], warnings: [] };
    const paintFooter = () => drawFooter();

    // onde
    const netPick = h('div', { class: 'seg pb-nets', role: 'group', 'aria-label': 'Rede' }, over.networks.map(n => h('button', { type: 'button', class: `seg-btn${n.id === form.provider ? ' on' : ''}`, 'aria-pressed': String(n.id === form.provider),
      onclick: () => { if (n.id === form.provider) return; form.provider = n.id; form.categoryId = ''; if (!n.privacyOptions.includes(form.privacy)) form.privacy = n.privacyOptions[0]; switchAccount(accountsOf(n.id)[0]?.id || null); } }, netBadge(n.id, true), n.label)));
    const list = accountsOf(net.id);
    const reconnect = () => openConnectDialog(net, { onDone: async a => { over = await loadPublishing(); switchAccount(a.id); } });
    let who;
    if (net.mode !== 'api') who = h('div', { class: 'pb-who' }, chip('Envio manual', '', { plain: true }), net.note ? hint(net.note, net.label) : null);
    else if (acc?.status === 'expired') who = h('div', { class: 'pb-who' }, chip(`${acc.title} · expirada`, 'warn'), btn('Reconectar', reconnect, { cls: 'sm' }));
    else if (!list.length) who = h('div', { class: 'pb-who' }, chip('Sem conta · envio manual', '', { plain: true }), btn('Conectar', reconnect, { cls: 'sm' }));
    else who = h('div', { class: 'pb-who' },
      h('select', { class: 'field', 'aria-label': 'Conta', onchange: e => switchAccount(e.target.value || null) },
        list.map(a => h('option', { value: a.id, selected: a.id === form.accountId }, a.handle ? `${a.title} · ${a.handle}` : a.title)),
        h('option', { value: '', selected: !form.accountId }, 'Sem conta · envio manual')));

    // textos
    const titleCount = lim.title ? counter(() => form.title.length, lim.title) : null;
    const descCount = lim.descriptionBytes ? counter(() => utf8Bytes(form.description), lim.descriptionBytes) : lim.captionChars ? counter(() => (form.description || form.title).length, lim.captionChars) : null;
    const tagCount = lim.tagsChars ? counter(() => tagsChars(tags()), lim.tagsChars) : lim.hashtags ? counter(() => tags().length, lim.hashtags) : null;
    const title = h('input', { type: 'text', class: 'field', value: form.title, maxLength: 300, oninput: e => { form.title = e.target.value; titleCount?.paint(); descCount?.paint(); paintFooter(); } });
    const description = h('textarea', { class: 'field pb-desc', rows: 6, value: form.description, maxLength: 20000, oninput: e => { form.description = e.target.value; descCount?.paint(); paintFooter(); } });
    const tagInput = h('input', { type: 'text', class: 'field', value: form.tags, placeholder: 'separadas por vírgula', oninput: e => { form.tags = e.target.value; tagCount?.paint(); descCount?.paint(); paintFooter(); } });

    // miniatura (só onde a rede aceita enviar uma)
    const thumbName = form.thumbnailPath ? String(form.thumbnailPath).split(/[\\/]/).pop() : form.thumbnailPath === null ? null : form.thumbnail?.name || null;
    const thumbSrc = pub && form.thumbnailPath === undefined && form.thumbnail ? `${apiUrl(`/publishing/thumbnail?id=${encodeURIComponent(pub.id)}`)}&v=${encodeURIComponent(pub.updatedAt)}` : null;
    const pickThumb = async () => {
      const chosen = await desktopPickPath({ mode: 'file', title: 'Escolher a miniatura', filters: [['Imagem', ['jpg', 'jpeg', 'png']]] }).catch(() => null);
      if (!chosen) return;
      form.thumbnailPath = chosen;
      // grava já para a prévia vir do servidor (a página não lê arquivos do disco)
      await run('thumb', persist);
    };
    // miniaturas feitas no programa: candidatas com quadros do vídeo e o kit do projeto; a pessoa escolhe aqui
    const canStudio = Boolean(form.projectId);
    const tsCall = (action, args = {}) => api('/finishing', { json: { tool: 'thumbnail_studio', action, projectId: form.projectId, ...args } });
    const tsSrc = c => apiUrl(`/thumbnails/file?project=${encodeURIComponent(form.projectId)}&id=${encodeURIComponent(c.id)}`);
    const studioEl = h('div', { class: 'pb-ts' });
    const paintStudio = () => {
      if (!ts.open || !canStudio) { studioEl.replaceChildren(); studioEl.hidden = true; return; }
      studioEl.hidden = false;
      const set = ts.data?.sets?.[0] || null, gen = ts.busy === 'gen';
      const text = h('input', { type: 'text', class: 'field', value: ts.text ?? '', maxLength: 60, placeholder: 'Texto da miniatura', 'aria-label': 'Texto da miniatura',
        oninput: e => { ts.text = e.target.value; }, onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); void loadStudio(true); } } });
      const go = h('button', { type: 'button', class: 'btn sm', disabled: Boolean(ts.busy) || !String(ts.text || '').trim(), onclick: () => void loadStudio(true), title: set ? 'Gerar outras' : 'Gerar candidatas' },
        gen ? h('span', { class: 'spin sm' }) : iconEl(set ? 'refresh' : 'sparkle', 14), h('span', {}, set ? 'Outras' : 'Gerar'));
      const grid = h('div', { class: 'pb-ts-grid', role: 'radiogroup', 'aria-label': 'Candidatas' },
        gen || (ts.busy === 'load' && !set) ? [0, 1, 2].map(() => h('div', { class: 'pb-ts-cand is-skel' }))
          : set ? set.candidates.map(c => {
            const on = thumbName === `${c.id}.jpg`;
            return h('button', { type: 'button', class: `pb-ts-cand${on ? ' on' : ''}`, role: 'radio', 'aria-checked': String(on), title: `${c.layoutLabel || c.layout} · ${fmtDecimal(c.time, 1)} s`, onclick: () => chooseCandidate(c) },
              h('img', { src: tsSrc(c), alt: c.layoutLabel || 'Candidata', loading: 'lazy' }), on ? h('span', { class: 'pb-ts-check', html: icon('check', 12) }) : null);
          }) : null);
      // ajuste fino da candidata escolhida: quadro vizinho e estilo, sem perder as outras
      const picked = set?.candidates.find(c => thumbName === `${c.id}.jpg`) || null, adj = ts.busy === 'adj';
      const base = picked ? (picked.layout === 'cutout' ? 'close' : picked.layout) : null;
      const tune = picked && !gen ? h('div', { class: 'pb-ts-tune' },
        h('span', { class: 'pb-ts-tune-label' }, 'Quadro'),
        h('button', { type: 'button', class: 'ib', disabled: Boolean(ts.busy), title: 'Quadro anterior', 'aria-label': 'Quadro anterior', html: icon('prev', 14), onclick: () => void adjustCandidate(picked, { step: -1 }) }),
        h('span', { class: 'pb-ts-time' }, adj ? h('span', { class: 'spin sm' }) : `${Math.floor(picked.time / 60)}:${String(Math.floor(picked.time % 60)).padStart(2, '0')}`),
        h('button', { type: 'button', class: 'ib', disabled: Boolean(ts.busy), title: 'Próximo quadro', 'aria-label': 'Próximo quadro', html: icon('next', 14), onclick: () => void adjustCandidate(picked, { step: 1 }) }),
        h('span', { class: 'sp' }),
        h('div', { class: 'seg', role: 'group', 'aria-label': 'Estilo da miniatura' }, [['split', 'Lado a lado'], ['full', 'Quadro cheio'], ['close', 'Recorte']].map(([id, label]) =>
          h('button', { type: 'button', class: `seg-btn${base === id ? ' on' : ''}`, 'aria-pressed': String(base === id), disabled: Boolean(ts.busy), onclick: () => { if (base !== id) void adjustCandidate(picked, { layout: id }); } }, label)))) : null;
      studioEl.replaceChildren(...[h('div', { class: 'pb-ts-bar' }, text, go), grid, tune,
        ts.err ? h('div', { class: 'pb-ts-err' }, ts.err) : gen ? h('div', { class: 'pb-ts-hint' }, 'Escolhendo quadros e compondo…') : null].filter(Boolean));
    };
    async function loadStudio(generate = false) {
      if (ts.busy || !canStudio) return;
      ts.busy = generate ? 'gen' : 'load'; ts.err = null; paintStudio();
      try {
        if (generate) await tsCall('propose', { text: String(ts.text || '').trim(), evidence: false });
        ts.data = await tsCall('list', { title: form.title, limit: 1 });
        // o campo mostra o texto das candidatas na tela; sem nenhuma, a sugestão (título)
        if (ts.text == null) ts.text = ts.data.sets?.[0]?.text || ts.data.suggestion || '';
        if (!generate && !ts.data.sets.length && String(ts.text || '').trim()) { ts.busy = ''; return loadStudio(true); }
      } catch (err) { ts.err = cleanUiErrorMessage(err); }
      ts.busy = ''; if (!closed) paintStudio();
    }
    /** Refaz a candidata escolhida no lugar; a miniatura do rascunho acompanha. */
    async function adjustCandidate(c, change) {
      if (ts.busy) return;
      ts.busy = 'adj'; ts.err = null; paintStudio();
      try {
        const typed = String(ts.text || '').trim();
        const r = await tsCall('adjust', { candidateId: c.id, ...change, ...(typed && typed !== c.text ? { text: typed } : {}) });
        const set = ts.data?.sets?.[0], at = set ? set.candidates.findIndex(x => x.id === c.id) : -1;
        if (at >= 0) set.candidates[at] = r.candidate;
        if (change.step && !r.moved) toast('Não há mais quadros nesse sentido');
        form.thumbnailPath = r.candidate.file;
        ts.busy = '';
        await persist();
        tsCall('keep', { candidateId: r.candidate.id }).catch(() => {});
        if (!closed) render();
        return;
      } catch (err) { ts.err = cleanUiErrorMessage(err); }
      ts.busy = ''; if (!closed) paintStudio();
    }
    const chooseCandidate = c => run('thumb', async () => {
      form.thumbnailPath = c.file;
      await persist();
      tsCall('keep', { candidateId: c.id }).catch(() => {});
    });
    const toggleStudio = () => { ts.open = !ts.open; paintStudio(); if (ts.open && !ts.data) void loadStudio(false); };
    paintStudio();
    // sem conta (envio manual) a miniatura criada também serve: vai junto no pacote para subir no YouTube Studio
    const thumb = net.thumbnails !== false && (direct || (canStudio && form.provider === 'youtube')) ? h('div', { class: `pn-field${error?.field === 'thumbnail' ? ' bad' : ''}` }, h('span', {}, 'Miniatura'),
      h('div', { class: 'pb-thumb' },
        h('button', { type: 'button', class: `pb-thumb-box${thumbSrc ? ' has' : ''}`, title: 'Escolher a miniatura', onclick: pickThumb }, thumbSrc ? h('img', { src: thumbSrc, alt: '' }) : iconEl('image', 18)),
        h('div', { class: 'grow' }, h('b', {}, thumbName ? (/^th-[a-f0-9]{10}\.jpg$/.test(thumbName) ? 'Criada no Studio' : thumbName) : 'Automática'), h('span', {}, thumbName ? (/^th-[a-f0-9]{10}\.jpg$/.test(thumbName) ? '1280 × 720 · quadro do vídeo' : 'JPG ou PNG') : 'O YouTube escolhe um quadro')),
        canStudio ? h('button', { type: 'button', class: `btn sm ghost${ts.open ? ' on' : ''}`, 'aria-expanded': String(ts.open), title: 'Criar com quadros do vídeo', onclick: toggleStudio }, iconEl('sparkle', 14), h('span', {}, 'Criar')) : null,
        thumbName ? btn('', () => { form.thumbnailPath = null; form.thumbnail = null; render(); }, { cls: 'icon ghost', ic: 'x', title: 'Remover a miniatura' }) : btn('Escolher', pickThumb, { cls: 'sm' })),
      studioEl) : null;

    // o que vai junto com o vídeo (playlists e legendas, pela conta) e a checagem do arquivo
    const extraRow = (ic, label, status, actions, { cls = '', below = null } = {}) => h('div', { class: `row-item pb-extra${cls ? ` ${cls}` : ''}` },
      h('span', { class: 'pb-extra-ic', html: icon(ic, 15) }), h('div', { class: 'grow' }, h('b', {}, label), h('span', {}, status), below), actions);
    const repaint = () => { paintExtras(); paintFooter(); };
    const playlistRow = () => {
      const names = playlistNames(form.playlistIds, account()?.playlists || []);
      const pick = e => { const r = e.currentTarget.getBoundingClientRect(); openPlaylistMenu(r.left, r.bottom + 4, { lists: () => account()?.playlists || [], chosen: () => form.playlistIds, refresh: () => loadPlaylists(true),
        toggle: pid => { form.playlistIds = form.playlistIds.includes(pid) ? form.playlistIds.filter(x => x !== pid) : [...form.playlistIds, pid]; repaint(); } }); };
      return extraRow('layers', 'Playlists', names.length ? names.join(', ') : 'Nenhuma', btn(names.length ? 'Mudar' : 'Escolher', pick, { cls: 'ghost sm' }), { cls: error?.field === 'playlists' ? 'bad' : '' });
    };
    const captionRow = () => {
      const info = capInfo(), on = form.captions && info.available, lang = form.captionLanguage || net.captionLanguages[0][0];
      const what = info.source === 'file' ? info.fileName : info.available ? `${info.cues} ${info.cues === 1 ? 'fala' : 'falas'} do projeto` : 'O projeto não tem legendas';
      const pickFile = async () => {
        const chosen = await desktopPickPath({ mode: 'file', title: 'Escolher o arquivo de legendas', filters: [['Legendas', ['srt']]] }).catch(() => null);
        if (!chosen) return;
        form.captionsPath = chosen; form.captions = true; repaint();
      };
      const menu = () => [
        ...net.captionLanguages.map(([code, name]) => ({ label: name, icon: code === lang ? 'check' : '', action: () => { form.captionLanguage = code; repaint(); } })),
        '-',
        { label: 'Usar um arquivo SRT…', icon: 'folder', action: pickFile },
        info.source === 'file' ? { label: 'Voltar às legendas do projeto', icon: 'reset', action: () => { form.captionsPath = null; if (!capInfo().available) form.captions = false; repaint(); } } : null
      ];
      return extraRow('captions', 'Legendas', on ? `${what} · ${langLabel(net, lang)}` : what,
        [h('input', { type: 'checkbox', class: 'pb-switch', role: 'switch', 'aria-label': 'Enviar legendas', title: 'Enviar legendas', checked: on, disabled: !info.available, onchange: e => { form.captions = e.target.checked; repaint(); } }),
          moreButton(menu, { label: 'Idioma e arquivo das legendas' })],
        { cls: error?.field === 'captions' ? 'bad' : '' });
    };
    const qualityRow = () => {
      if (!form.jobId || form.filePath) return null; // arquivo avulso: não há exportação do programa para conferir
      const q = pub && (pub.source?.jobId || null) === form.jobId ? pub.quality : null;
      const running = busy === 'quality' || q?.status === 'running';
      let status = 'Volume, silêncios, tela preta e duração', tone = '', below = null;
      if (running) status = 'Checando o arquivo…';
      else if (q?.status === 'failed') { status = q.message || 'Não foi possível checar o arquivo.'; tone = 'warn'; }
      else if (q?.status === 'done') {
        const count = (n, one, many) => (n ? `${n} ${n === 1 ? one : many}` : null);
        const found = [count(q.errors, 'problema', 'problemas'), count(q.warnings, 'aviso', 'avisos')].filter(Boolean);
        status = found.length ? found.join(' · ') : ['Sem problemas', Number.isFinite(q.loudness) ? `${fmtDecimal(q.loudness, 1)} LUFS` : null].filter(Boolean).join(' · ');
        tone = q.errors ? 'danger' : q.warnings ? 'warn' : 'ok';
        below = found.length ? h('ul', { class: 'pb-findings' }, q.issues.map(i => h('li', { class: i.severity }, Number.isFinite(i.at) ? h('code', {}, fmtDur(i.at)) : null, h('span', {}, i.message)))) : null;
      }
      return extraRow('checklist', 'Checagem', status, btn(running ? 'Checando…' : q?.status === 'done' ? 'Checar de novo' : 'Checar', checkQuality, { cls: 'ghost sm', disabled: Boolean(busy) || running }), { cls: tone, below });
    };
    const extras = h('div', { class: 'row-list dense pb-extras' });
    paintExtras = () => {
      if (!extras.isConnected && extras.childElementCount) return; // o formulário foi redesenhado: esta lista já não está na tela
      const manage = canManage(), viaAccount = Boolean(account()) && Boolean(net.captionLanguages);
      const rows = [viaAccount && manage ? playlistRow() : null, viaAccount && manage ? captionRow() : null,
        viaAccount && !manage ? extraRow('lock', 'Playlists e legendas', 'Pedem a permissão de gerenciar', btn('Conectar de novo', reconnect, { cls: 'ghost sm' })) : null, qualityRow()].filter(Boolean);
      put(extras, rows);
      extras.hidden = !rows.length;
    };
    paintExtras();

    // quando
    const scheduling = net.nativeScheduling && direct;
    const whenSeg = h('div', { class: 'seg pb-when', role: 'group', 'aria-label': 'Quando' },
      [[false, direct ? 'Agora' : 'Sem data'], [true, scheduling ? 'Agendar' : 'Planejar']].map(([value, label]) => h('button', { type: 'button', class: `seg-btn${form.schedule === value ? ' on' : ''}`, 'aria-pressed': String(form.schedule === value),
        onclick: () => { if (form.schedule === value) return; form.schedule = value; if (value && !form.date) { const d = new Date(); d.setDate(d.getDate() + 1); form.date = dayKey(d); } render(); } }, label)));
    const whenFields = form.schedule
      ? h('div', { class: `pb-when-fields${error?.field === 'publishAt' ? ' bad' : ''}` },
        h('input', { type: 'date', class: 'field', value: form.date, min: dayKey(new Date()), 'aria-label': 'Dia', onchange: e => { form.date = e.target.value; form.fromCard = false; render(); } }),
        h('input', { type: 'time', class: 'field', value: form.time, 'aria-label': 'Hora', onchange: e => { form.time = e.target.value; paintFooter(); } }),
        form.fromCard ? chip('data do cartão', '', { plain: true }) : null,
        scheduling ? null : hint('No envio manual a data fica no Calendário como lembrete; quem posta é você, pela página da rede.', 'Planejar'))
      : net.privacyOptions.length > 1 ? h('select', { class: 'field pb-privacy', 'aria-label': 'Visibilidade', onchange: e => { form.privacy = e.target.value; paintFooter(); } },
        net.privacyOptions.map(p => h('option', { value: p, selected: p === form.privacy }, PRIVACY[p] || p))) : null;

    // mais opções (só o que a rede usa)
    const toggle = (key, label, help) => h('label', { class: 'pb-check' }, h('input', { type: 'checkbox', checked: form[key], onchange: e => { form[key] = e.target.checked; paintFooter(); } }), h('span', {}, label), help ? hint(help, label) : null);
    const opts = net.options || ['notifySubscribers', 'madeForKids', 'syntheticMedia'];
    const more = direct && (opts.length || net.categories?.length) ? h('details', { class: 'pg-more pb-more', open: lsGet('cs.publish.more', '0') === '1', ontoggle: e => lsSet('cs.publish.more', e.target.open ? '1' : '0') },
      h('summary', {}, 'Mais opções'),
      h('div', { class: 'pb-more-body' },
        net.categories?.length ? h('label', { class: 'pn-field' }, h('span', {}, 'Categoria'),
          h('select', { class: 'field', onchange: e => { form.categoryId = e.target.value; paintFooter(); } }, h('option', { value: '', selected: !form.categoryId }, 'Padrão do canal'), net.categories.map(([cid, name]) => h('option', { value: cid, selected: cid === form.categoryId }, name)))) : null,
        h('div', { class: 'pb-checks' },
          opts.includes('notifySubscribers') ? toggle('notifySubscribers', 'Notificar inscritos') : null,
          opts.includes('madeForKids') ? toggle('madeForKids', 'Feito para crianças', 'A rede exige esta declaração. Marque só se o vídeo for dirigido a crianças: comentários e outros recursos ficam desligados.') : null,
          opts.includes('syntheticMedia') ? toggle('syntheticMedia', net.id === 'tiktok' ? 'Feito com IA' : 'Conteúdo alterado ou sintético', 'Declare quando o vídeo mostra, de forma realista, algo que não aconteceu (voz ou imagem geradas ou alteradas).') : null))) : null;

    // o que a checagem achou já está na linha dela
    const issues = [...(error ? [{ tone: 'danger', message: error.message }] : check.errors.map(e => ({ tone: 'danger', message: e.message }))), ...check.warnings.filter(w => w.code !== 'QUALITY_ERRORS').map(w => ({ tone: 'warn', message: w.message }))];
    put(body,
      agent ? h('div', { class: 'pn-banner inline pb-proposal' }, iconEl('agent', 15), h('span', { class: 'grow' }, h('b', {}, pub.approval.requestedBy), ` propôs esta publicação · ${ago(pub.approval.requestedAt)}`)) : null,
      pub?.state === 'failed' && pub.error && !error ? h('div', { class: 'pn-banner danger', role: 'alert' }, h('div', { class: 'grow' }, pub.error.message,
        pub.error.retryAt ? h('span', { class: 'pn-meta' }, `Tente de novo depois de ${fmtWhen(pub.error.retryAt)}.`) : null)) : null,
      sourceStrip(),
      h('div', { class: 'pb-where' }, netPick, who),
      labeled('Título', title, { count: titleCount, field: 'title' }),
      labeled(net.shortForm || net.mode !== 'api' ? 'Legenda' : 'Descrição', description, { count: descCount, field: 'description' }),
      labeled(net.shortForm || net.mode !== 'api' ? 'Hashtags' : 'Tags', tagInput, { count: tagCount, field: 'tags' }),
      thumb,
      form.provider === 'youtube' ? abBlock() : null,
      extras,
      h('div', { class: 'pn-field' }, h('span', {}, 'Quando'), h('div', { class: 'pb-when-row' }, whenSeg, whenFields)),
      more,
      issues.length ? h('div', { class: 'pb-issues' }, issues.map(i => h('div', { class: `pn-banner ${i.tone}`, role: i.tone === 'danger' ? 'alert' : null }, h('div', { class: 'grow' }, i.message)))) : null);
    drawFooter();
  }

  function primaryLabel() {
    const net = network(), acc = account();
    if (busy === 'approve') return 'Enviando…';
    if (!acc) return 'Preparar para postar';
    if (pub?.state === 'failed' && pub.upload?.bytesSent && !dirty()) return 'Retomar envio';
    const at = publishAt();
    if (form.schedule && at && net.nativeScheduling) return `Agendar para ${fmtWhen(at)}`;
    return net.privacyOptions.length > 1 ? `Enviar como ${(PRIVACY[form.privacy] || form.privacy).toLowerCase()}` : 'Publicar agora';
  }
  function drawFooter() {
    if (closed || !form) return;
    if (sent() || (pub?.state === 'ready' && !editing)) return;
    const agent = pub && pub.state === 'awaiting_approval' && isAgent(pub.approval?.requestedBy);
    const ready = Boolean((form.source || pub?.source) && (form.title.trim() || form.description.trim()));
    put(footer,
      pub && !agent ? btn('Remover', () => openConfirmModal({ title: 'Remover esta publicação?', message: 'O rascunho sai da lista. Nada é apagado na rede.', danger: true, confirmLabel: 'Remover',
        onConfirm: async () => { await call('remove', { id: pub.id }); dlg.close(); } }), { cls: 'ghost', ic: 'trash', disabled: Boolean(busy) }) : null,
      agent ? btn('Recusar', () => act('reject', () => call('reject', { id: pub.id }), 'Proposta recusada').then(() => { if (pub.state === 'canceled') dlg.close(); }), { cls: 'ghost', disabled: Boolean(busy) }) : null,
      h('span', { class: 'sp' }),
      pub ? h('span', { class: 'kc-state muted' }, dirty() ? 'Alterado' : pub.stateLabel) : null,
      btn(busy === 'save' ? 'Salvando…' : 'Salvar rascunho', save, { disabled: Boolean(busy) || !dirty() }),
      btn(primaryLabel(), approve, { cls: 'primary', ic: account() ? 'send' : 'check', disabled: Boolean(busy) || !ready }));
  }

  /* ── envio manual: textos para copiar, a pasta do arquivo e a página da rede ── */
  function renderAssisted() {
    const texts = pub.assisted?.texts || [], links = pub.assisted?.links || [];
    const urlInput = h('input', { type: 'url', class: 'field', placeholder: 'Link da publicação (opcional)', 'aria-label': 'Link da publicação' });
    put(body,
      sourceStrip({ readOnly: true }),
      texts.map(t => h('div', { class: 'pn-field' }, h('span', { class: 'pb-label' }, t.label, h('span', { class: 'sp' }), btn('Copiar', () => copyText(t.value, `${t.label} copiada`), { cls: 'ghost sm', ic: 'copy' })),
        h('div', { class: `pb-text${t.value.includes('\n') || t.value.length > 90 ? ' long' : ''}` }, t.value))),
      h('div', { class: 'row pb-links' }, links.map(l => btn(`Abrir ${l.label}`, () => desktopOpenExternal(l.url), { ic: 'external' }))),
      pub.when ? h('div', { class: 'pn-banner inline' }, iconEl('calendar', 14), h('span', { class: 'grow' }, `Planejada para ${fmtWhen(pub.when, { weekday: true })}`)) : null,
      error ? h('div', { class: 'pn-banner danger', role: 'alert' }, h('div', { class: 'grow' }, error.message)) : null,
      h('div', { class: 'pb-done' }, urlInput, btn('Marcar como publicada', () => act('mark', () => call('mark-published', { id: pub.id, url: urlInput.value.trim() || undefined }), 'Marcada como publicada'), { cls: 'primary', ic: 'check', disabled: Boolean(busy) })));
    put(footer, btn('Editar', () => { editing = true; render(); }, { cls: 'ghost', ic: 'edit' }), h('span', { class: 'sp' }), btn('Fechar', () => dlg.close()));
  }

  /* ── status do envio pela rede ── */
  function renderStatus() {
    const acc = pub.account ? over.accounts.find(a => a.id === pub.account.id) : null, manage = acc?.capabilities?.manage === true;
    const remote = pub.remote || {};
    const links = h('div', { class: 'row pb-links' },
      remote.url ? btn(`Abrir no ${pub.providerLabel}`, () => desktopOpenExternal(remote.url), { ic: 'external' }) : null,
      remote.studioUrl ? btn('Abrir no Studio', () => desktopOpenExternal(remote.studioUrl), { ic: 'external' }) : null,
      remote.id && acc?.capabilities?.analytics && pub.state === 'published' && !pub.unconfirmed ? btn('Desempenho', () => openVideoInsights({ accountId: acc.id, videoId: remote.id, title: pubTitle(pub) }), { ic: 'insight' }) : null,
      remote.url ? btn('Copiar link', () => copyText(remote.url, 'Link copiado'), { cls: 'ghost', ic: 'copy' }) : null);
    // o que foi junto com o vídeo e, depois de publicado, os números que a rede informa
    const plural = (n, one, many) => `${fmtCount(n)} ${n === 1 ? one : many}`;
    const facts = [remote.stats && Number.isFinite(remote.stats.views) && pub.state === 'published' ? plural(remote.stats.views, 'visualização', 'visualizações') : null,
      remote.stats && Number.isFinite(remote.stats.likes) && remote.stats.likes > 0 ? plural(remote.stats.likes, 'curtida', 'curtidas') : null,
      remote.thumbnailSet ? 'miniatura enviada' : null, remote.captionsSet ? 'legendas enviadas' : null, remote.playlistsAdded ? plural(remote.playlistsAdded, 'playlist', 'playlists') : null].filter(Boolean);
    let main = null;
    if (pub.state === 'uploading') {
      const up = pub.upload || { percent: 0, bytesSent: 0, bytesTotal: pub.source?.bytes || 0 };
      main = h('div', { class: 'pb-status' }, h('b', {}, `Enviando · ${up.percent}%`), h('div', { class: `progress${up.bytesSent ? '' : ' is-wait'}` }, h('i', { style: { width: `${up.percent}%` } })),
        h('span', {}, `${fmtBytes(up.bytesSent)} de ${fmtBytes(up.bytesTotal)}`));
    } else if (pub.state === 'processing') {
      main = h('div', { class: 'pb-status' }, h('b', {}, 'Em processamento'), h('span', {}, 'O vídeo já foi enviado. O TikTok ainda precisa confirmar o resultado. Use Atualizar para consultar.'));
    } else if (pub.unconfirmed) {
      main = h('div', { class: 'pb-status' }, h('b', {}, 'Aguardando confirmação'), h('span', {}, 'O horário agendado passou. Atualize para consultar o estado na rede.'));
    } else if (pub.state === 'scheduled') {
      const at = new Date(remote.publishAt || pub.when);
      const dateIn = h('input', { type: 'date', class: 'field', value: dayKey(at), min: dayKey(new Date()), 'aria-label': 'Novo dia' });
      const timeIn = h('input', { type: 'time', class: 'field', value: timeKey(at), 'aria-label': 'Nova hora' });
      const move = () => { const d = new Date(`${dateIn.value}T${timeIn.value}`); if (Number.isNaN(d.getTime())) return; act('reschedule', () => call('reschedule', { id: pub.id, publishAt: d.toISOString() }), 'Data alterada'); };
      main = h('div', { class: 'pb-status' }, h('b', {}, `Agendada para ${fmtWhen(at, { weekday: true })}`), h('span', {}, 'Fica privada até a data; a rede publica sozinha.'),
        manage ? h('div', { class: 'pb-when-fields' }, dateIn, timeIn, btn('Mudar data', move, { disabled: Boolean(busy) })) : null);
    } else if (pub.state === 'canceled') {
      main = h('div', { class: 'pb-status' }, h('b', {}, 'Agendamento cancelado'), h('span', {}, `O vídeo continua privado no ${pub.providerLabel}.`));
    } else if (pub.state === 'failed') {
      main = h('div', { class: 'pb-status' }, h('b', {}, 'Com problema'), h('span', {}, pub.error?.message || ''));
    } else if (pub.state === 'ready' && remote.inbox) {
      // rascunho na caixa de entrada do app (TikTok): a pessoa termina e posta pelo celular
      const urlInput = h('input', { type: 'url', class: 'field', placeholder: 'Link do post (opcional)', 'aria-label': 'Link do post' });
      main = h('div', { class: 'pb-status' }, h('b', {}, `Rascunho no ${pub.providerLabel}`), h('span', {}, 'Abra o app no celular para terminar e postar.'),
        h('div', { class: 'pb-done' }, urlInput, btn('Já postei', () => act('mark', () => call('mark-published', { id: pub.id, url: urlInput.value.trim() || undefined }), 'Marcada como publicada'), { ic: 'check', disabled: Boolean(busy) })));
    } else {
      main = h('div', { class: 'pb-status' }, h('b', {}, remote.manual ? 'Publicada por você' : `Publicada${pub.when ? ` em ${fmtWhen(pub.when, { weekday: true })}` : ''}`),
        remote.processing && remote.processing !== 'succeeded' ? h('span', {}, 'A rede ainda está processando o vídeo.') : remote.privacy && PRIVACY[remote.privacy] ? h('span', {}, PRIVACY[remote.privacy]) : null);
    }
    put(body,
      h('div', { class: 'pb-head' }, netBadge(pub.provider), h('div', { class: 'grow' }, h('b', {}, pubTitle(pub)), h('span', {}, [pub.providerLabel, pub.account?.title, pub.cardTitle ? `cartão “${pub.cardTitle}”` : null].filter(Boolean).join(' · '))), stateChip(pub)),
      main,
      facts.length ? h('div', { class: 'pb-facts' }, facts.map(f => chip(f, '', { plain: true }))) : null,
      links,
      pub.provider === 'youtube' && pub.state !== 'uploading' ? abBlock({ status: true }) : null,
      (pub.warnings || []).filter(w => !(w.code === 'TIKTOK_DRAFT' && pub.state === 'ready')).map(w => h('div', { class: 'pn-banner warn' }, h('div', { class: 'grow' }, w.message))),
      error ? h('div', { class: 'pn-banner danger', role: 'alert' }, h('div', { class: 'grow' }, error.message)) : null);
    const cancelIt = pub.state === 'uploading'
      ? btn('Cancelar envio', () => act('cancel', () => call('cancel', { id: pub.id }), 'Envio cancelado'), { cls: 'ghost', ic: 'x', disabled: Boolean(busy) })
      : pub.state === 'scheduled' && !pub.unconfirmed && manage ? btn('Cancelar agendamento', () => openConfirmModal({ title: 'Cancelar o agendamento?', message: `O vídeo continua no ${pub.providerLabel}, privado e sem data. Nada é apagado.`, confirmLabel: 'Cancelar agendamento', cancelLabel: 'Voltar', danger: true,
        onConfirm: async () => { const r = await call('cancel', { id: pub.id }); adopt(r.publication); render(); toast('Agendamento cancelado'); } }), { cls: 'ghost', ic: 'x', disabled: Boolean(busy) }) : null;
    put(footer, cancelIt, h('span', { class: 'sp' }),
      pub.mode === 'api' && remote.id && pub.state !== 'uploading' ? btn(busy === 'refresh' ? 'Consultando…' : 'Atualizar', () => act('refresh', () => call('refresh', { id: pub.id, force: true })), { ic: 'refresh', disabled: Boolean(busy) }) : null,
      btn('Fechar', () => dlg.close(), { cls: 'primary' }));
  }

  function render() {
    if (closed) return;
    const titleEl = dlg.modal.querySelector('header b');
    if (titleEl) titleEl.textContent = !pub ? 'Publicar' : pub.state === 'awaiting_approval' ? 'Aprovar publicação' : sent() ? 'Publicação' : 'Publicar';
    if (sent()) return renderStatus();
    if (pub?.state === 'ready' && !editing) return renderAssisted();
    renderForm();
  }

  init();
  return dlg;
}

/* ══════════════ Página Publicação ══════════════ */

const HELP = 'Conecte sua conta uma vez e publique o vídeo exportado daqui, na hora ou com data marcada. Um agente pode preparar a publicação, mas nada vai para a rede sem você aprovar. As credenciais ficam só neste computador, protegidas pelo Windows, e desconectar revoga o acesso.';
const FILTERS = [
  ['all', 'Todas', () => true],
  ['approve', 'Para aprovar', p => p.state === 'awaiting_approval'],
  ['sending', 'Em andamento', p => p.state === 'uploading' || p.state === 'processing'],
  ['scheduled', 'Agendadas', p => p.state === 'scheduled'],
  ['published', 'Publicadas', p => p.state === 'published'],
  ['drafts', 'Rascunhos', p => p.state === 'draft' || p.state === 'ready'],
  ['problem', 'Com problema', p => p.state === 'failed'],
  ['canceled', 'Canceladas', p => p.state === 'canceled']
];

export function publishingPage({ go, onAttention } = {}) {
  let data = null, loadError = null, filter = lsGet('cs.publish.filter', 'all'), revision = -1, synced = false;
  let view = lsGet('cs.publish.view', 'list') === 'insights' ? 'insights' : 'list';
  const notices = h('div', { class: 'pg-notices' });
  const accountsHost = h('div', {}), connectHost = h('span', {}), listHost = h('div', {}), pillsHost = h('div', { class: 'pg-filter' });
  const insights = insightsView({ onConnect: net => connect(net) });
  const viewBtn = (id, ic, label) => h('button', { type: 'button', class: 'seg-btn', dataset: { view: id }, onclick: () => { if (view === id) return; view = id; lsSet('cs.publish.view', id); paintView(); } }, iconEl(ic, 13), label);
  const viewSeg = h('div', { class: 'seg kb-view', role: 'group', 'aria-label': 'O que ver' }, viewBtn('list', 'send', 'Publicações'), viewBtn('insights', 'insight', 'Desempenho'));
  const prefsBtn = h('button', { type: 'button', class: 'btn icon ghost', title: 'Preferências', 'aria-label': 'Preferências da publicação', html: icon('gear', 15), onclick: e => openPrefs(e.currentTarget) });
  const listBody = h('div', { class: 'pg-body' },
    h('section', { class: 'pg-sec' }, h('div', { class: 'pg-sec-head' }, h('h2', {}, 'Contas'), h('span', { class: 'sp' }), connectHost), accountsHost),
    h('section', { class: 'pg-sec' }, h('div', { class: 'pg-sec-head' }, h('h2', {}, 'Publicações')), pillsHost, listHost));
  insights.el.classList.add('pg-body');
  const el = h('div', { class: 'pg pg-publish' },
    h('header', { class: 'pg-head' }, h('h1', {}, 'Publicação'), hint(HELP, 'Publicação'), viewSeg, h('span', { class: 'sp' }),
      h('div', { class: 'pg-tools' }, prefsBtn, btn('Publicar vídeo', () => openPublishDialog({ onChange: load }), { cls: 'primary', ic: 'send' }))),
    notices, listBody, insights.el);

  function paintView() {
    for (const b of viewSeg.querySelectorAll('.seg-btn')) { const on = b.dataset.view === view; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); }
    listBody.hidden = view !== 'list';
    insights.el.hidden = view !== 'insights';
    if (view === 'insights' && data) insights.setData(data);
  }
  paintView();

  /** Preferências da área: o cartão do Quadro segue a data da publicação; avisos do Windows quando o app está em segundo plano. */
  function openPrefs(anchor) {
    const s = data?.settings || {}, r = anchor.getBoundingClientRect();
    const set = async (patch, done) => { try { await call('settings', patch); toast(done); load(); } catch (err) { fail(err); } };
    openMenu(r.left, r.bottom + 4, [
      { label: 'Cartão acompanha a publicação', icon: s.followCard !== false ? 'check' : '', action: () => set({ followCard: s.followCard === false }, s.followCard === false ? 'O cartão vai seguir a data e o estado da publicação' : 'O cartão fica como está') },
      isTauriDesktop() ? { label: 'Avisos do Windows', icon: s.notify !== false ? 'check' : '', action: () => set({ notify: s.notify === false }, s.notify === false ? 'Avisos do Windows ligados' : 'Avisos do Windows desligados') } : null
    ]);
  }

  const connect = net => openConnectDialog(net, { onDone: load, onChange: () => load() });
  const disconnect = a => openConfirmModal({ title: `Desconectar “${a.title}”?`, message: `O acesso é revogado no ${a.providerLabel} e apagado deste computador. Os vídeos já enviados continuam na conta.`, danger: true, confirmLabel: 'Desconectar',
    onConfirm: async () => { const r = await call('disconnect', { accountId: a.id }); toast(r.warning || 'Conta desconectada', Boolean(r.warning)); load(); } });

  function renderAccounts() {
    const rows = [], apiNets = data.networks.filter(n => n.mode === 'api');
    for (const net of data.networks) {
      const accounts = data.accounts.filter(a => a.provider === net.id);
      if (net.mode !== 'api') {
        rows.push(h('div', { class: 'row-item' }, netBadge(net.id), h('div', { class: 'grow' }, h('b', {}, net.label), h('span', {}, 'Texto pronto e página da rede; você posta')), chip('Envio manual', '', { plain: true }), net.note ? hint(net.note, net.label) : null));
        continue;
      }
      if (!accounts.length) rows.push(h('div', { class: 'row-item' }, netBadge(net.id), h('div', { class: 'grow' }, h('b', {}, net.label, chip('Envio assistido pronto', 'ok', { plain: true })), h('span', {}, 'Publique agora sem API, ou conecte com credencial própria')), btn('Conectar API', () => connect(net), { cls: 'sm ghost', ic: 'link' })));
      for (const a of accounts) {
        const expired = a.status === 'expired';
        const avatar = a.hasAvatar ? h('img', { class: 'pb-avatar', alt: '', src: `${apiUrl(`/publishing/avatar?account=${encodeURIComponent(a.id)}`)}&v=${encodeURIComponent(a.connectedAt || '')}` }) : h('span', { class: 'pb-avatar' }, (a.title || '?').charAt(0).toUpperCase());
        rows.push(h('div', { class: 'row-item' }, h('span', { class: 'pb-avatar-wrap' }, avatar, netBadge(net.id, true)),
          h('div', { class: 'grow' }, h('b', {}, a.title, chip(expired ? 'Reconectar' : 'Conectada', expired ? 'warn' : 'ok')),
            h('span', {}, expired ? (a.problem || 'A conexão expirou') : [a.handle, net.label, a.longVideos === false ? 'vídeos de até 15 min' : null, a.capabilities?.manage === false ? 'só envio' : null, a.capabilities?.analytics === false ? 'sem métricas' : null].filter(Boolean).join(' · '))),
          expired ? btn('Reconectar', () => connect(net), { cls: 'sm' }) : null,
          h('button', { type: 'button', class: 'btn icon sm', 'aria-label': `Ações de ${a.title}`, title: 'Mais ações', html: icon('more', 14), onclick: e => {
            const r = e.currentTarget.getBoundingClientRect();
            openMenu(r.left, r.bottom + 4, [
              a.url ? { label: 'Abrir o canal', icon: 'external', action: () => desktopOpenExternal(a.url) } : null,
              !expired ? { label: 'Padrões do canal…', icon: 'gear', action: () => openChannelDefaults(a, net, { onDone: load, onReconnect: () => connect(net) }) } : null,
              !expired && a.capabilities?.analytics ? { label: 'Ver o desempenho', icon: 'insight', action: () => { view = 'insights'; lsSet('cs.publish.view', view); insights.showAccount(a.id); paintView(); } } : null,
              { label: 'Conectar de novo', icon: 'refresh', action: () => connect(net) },
              '-',
              { label: 'Desconectar…', icon: 'trash', action: () => disconnect(a) }
            ]);
          } })));
      }
    }
    put(accountsHost, h('div', { class: 'row-list' }, rows));
    const withAccount = apiNets.filter(n => data.accounts.some(a => a.provider === n.id));
    put(connectHost, withAccount.length ? btn('Conectar outra', e => {
      if (apiNets.length === 1) return connect(apiNets[0]);
      const r = e.currentTarget.getBoundingClientRect();
      openMenu(r.left, r.bottom + 4, apiNets.map(n => ({ label: n.label, action: () => connect(n) })));
    }, { cls: 'ghost sm', ic: 'plus' }) : null);
  }

  const open = pub => openPublishDialog({ id: pub.id, onChange: load });
  const quick = async (fn, done) => { try { const r = await fn(); if (done) toast(done); await load(); return r; } catch (err) { fail(err); await load(); return null; } };
  function menuFor(pub) {
    const remote = pub.remote || {}, live = pub.state === 'uploading' || (pub.state === 'scheduled' && !pub.unconfirmed); // data vencida sem confirmação da rede: dá para tirar da lista
    return [
      { label: 'Abrir', icon: 'edit', action: () => open(pub) },
      remote.url ? { label: `Abrir no ${pub.providerLabel}`, icon: 'external', action: () => desktopOpenExternal(remote.url) } : null,
      remote.url ? { label: 'Copiar link', icon: 'copy', action: () => copyText(remote.url, 'Link copiado') } : null,
      pub.mode === 'api' && remote.id && pub.state !== 'uploading' ? { label: 'Atualizar estado', icon: 'refresh', action: () => quick(() => call('refresh', { id: pub.id, force: true })) } : null,
      pub.cardId && go ? { label: 'Ver no Calendário', icon: 'calendar', action: () => { lsSet('cs.board.view', 'calendar'); go('board'); } } : null,
      '-',
      pub.state === 'uploading' ? { label: 'Cancelar envio', icon: 'x', action: () => quick(() => call('cancel', { id: pub.id }), 'Envio cancelado') } : null,
      pub.state === 'scheduled' && !pub.unconfirmed ? { label: 'Cancelar agendamento…', icon: 'x', action: () => open(pub) } : null,
      !live ? { label: 'Remover da lista…', icon: 'trash', action: () => openConfirmModal({ title: 'Remover esta publicação?', message: 'Ela sai da lista. Nada é apagado na rede.', danger: true, confirmLabel: 'Remover', onConfirm: async () => { await call('remove', { id: pub.id }); load(); } }) } : null
    ];
  }
  function row(pub) {
    const stop = fn => e => { e.stopPropagation(); fn(e); };
    let action = null;
    if (pub.state === 'awaiting_approval') action = btn('Revisar', stop(() => open(pub)), { cls: 'primary sm' });
    else if (pub.state === 'failed' && pub.error?.retryable && !pub.validation.errors.length) action = btn(pub.upload?.bytesSent ? 'Retomar' : 'Tentar de novo', stop(() => quick(() => call('approve', { id: pub.id, fingerprint: pub.fingerprint }))), { cls: 'sm', ic: 'refresh' });
    else if (pub.state === 'ready') action = btn('Postar', stop(() => open(pub)), { cls: 'sm' });
    else if (pub.remote?.url) action = h('button', { type: 'button', class: 'btn icon sm', title: `Abrir no ${pub.providerLabel}`, 'aria-label': `Abrir no ${pub.providerLabel}`, html: icon('external', 14), onclick: stop(() => desktopOpenExternal(pub.remote.url)) });
    return h('div', { class: `row-item click pb-row ${pub.state}`, role: 'button', tabindex: 0, dataset: { pub: pub.id },
      onclick: () => open(pub), onkeydown: e => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); open(pub); } },
      oncontextmenu: e => { e.preventDefault(); openMenu(e.clientX, e.clientY, menuFor(pub)); } },
      netBadge(pub.provider),
      h('div', { class: 'grow' }, h('b', {}, h('span', { class: 'pb-title' }, pubTitle(pub)), stateChip(pub)), h('span', {}, pubLine(pub)),
        pub.state === 'uploading' ? h('div', { class: `progress${pub.upload?.bytesSent ? '' : ' is-wait'}` }, h('i', { style: { width: `${pub.upload?.percent || 0}%` } })) : null),
      action,
      h('button', { type: 'button', class: 'btn icon sm ghost', 'aria-label': 'Mais ações', title: 'Mais ações', html: icon('more', 14), onclick: stop(e => { const r = e.currentTarget.getBoundingClientRect(); openMenu(r.left, r.bottom + 4, menuFor(pub)); }) }));
  }

  function render() {
    if (loadError && !data) return put(listHost, h('div', { class: 'pg-empty' }, h('span', {}, loadError), btn('Tentar de novo', load, { cls: 'sm' })));
    if (!data) { put(accountsHost, h('div', { class: 'pg-skel' }, h('i'))); put(listHost, h('div', { class: 'pg-skel' }, h('i'), h('i'), h('i'))); return; }
    renderAccounts();
    const expired = data.accounts.filter(a => a.status === 'expired');
    put(notices, data.vault?.protection === 'file' ? h('div', { class: 'pn-banner warn' }, h('div', { class: 'grow' }, 'Neste sistema as credenciais ficam num arquivo local comum, sem a proteção do Windows.')) : null,
      expired.length > 1 ? h('div', { class: 'pn-banner warn' }, h('div', { class: 'grow' }, `${expired.length} contas precisam ser conectadas de novo.`)) : null);
    notices.hidden = !notices.childElementCount;
    const all = data.publications;
    const pills = FILTERS.map(([fid, label, test]) => ({ id: fid, label, count: all.filter(test).length })).filter(p => p.id === 'all' || p.count);
    if (!pills.some(p => p.id === filter)) filter = 'all';
    pillsHost.hidden = pills.length < 3;
    put(pillsHost, pillsHost.hidden ? null : pillBar(pills, filter, fid => { filter = fid; lsSet('cs.publish.filter', fid); render(); }));
    const test = FILTERS.find(f => f[0] === filter)[2], shown = all.filter(test);
    if (!all.length) {
      // vídeos exportados há pouco já aparecem prontos para publicar (antes a página dizia "Exporte um vídeo"
      // logo depois de uma exportação, e o caminho até aqui era abrir o diálogo e procurar o arquivo)
      const ready = h('div', { class: 'row-list', hidden: true });
      const hero = h('div', { class: 'pg-hero' }, h('span', { class: 'pg-hero-mark' }, iconEl('send', 26)), h('b', {}, 'Nada publicado ainda'),
        h('span', {}, 'Exporte um vídeo e publique daqui, na hora ou com data marcada.'));
      put(listHost, ready, hero);
      readyToPublish().then(list => {
        if (!list.length || !ready.isConnected) return;
        ready.hidden = false;
        hero.hidden = true;
        put(ready, h('div', { class: 'pn-title' }, 'Pronto para publicar'), ...list.map(r => h('div', { class: 'row-item pb-row' }, netBadge('ready'),
          h('div', { class: 'grow' }, h('b', {}, h('span', { class: 'pb-title' }, r.title)), h('span', {}, [r.file, ago(r.at)].filter(Boolean).join(' · '))),
          btn('Publicar', () => openPublishDialog({ projectId: r.id, onChange: load }), { cls: 'primary sm', ic: 'send' }))));
      });
      return;
    }
    put(listHost, h('div', { class: 'row-list' }, shown.map(row)));
  }

  async function load(arg) {
    try { data = await loadPublishing(); revision = data.revision; loadError = null; }
    catch (err) { loadError = cleanUiErrorMessage(err); }
    render();
    if (view === 'insights' && data) insights.setData(data);
    onAttention?.(publishingAttention(data));
    watch.start();
    if (typeof arg === 'string' && arg && data?.publications.some(p => p.id === arg)) openPublishDialog({ id: arg, onChange: load });
    // uma vez por visita: confere na rede o que ficou para trás (agendadas com a data vencida, vídeos em processamento)
    if (!synced && data) { synced = true; call('refresh', {}).then(r => { if (r.checked) load(); }).catch(() => {}); }
  }
  const watch = watcher(el, rev => {
    if (rev.publishing === revision || document.querySelector('.pb-modal')) return;
    const before = data;
    load().then(() => { const note = agentChange(data, before?.lastChange?.at); if (note) toast(note); });
  });
  return { el, load };
}
