// Publicação: contas das redes, publicações e o diálogo "Publicar". Tudo passa por /api/publishing, a rota do usuário:
// é só por ela que se conecta uma conta e se aprova um envio. O agente usa a ferramenta MCP "publishing", que propõe e
// consulta; o que ele propõe aparece aqui em poucos segundos, esperando a aprovação.
import { h, put, api, apiUrl, toast, cleanUiErrorMessage, copyText, fmtBytes, fmtDur, desktopOpenExternal, desktopOpenPath, desktopPickPath } from './store.js';
import { icon } from './icons.js';
import { openModal, openMenu, hint, pillBar, iconEl, chip, ago } from './ui.js';
import { openConfirmModal } from './home.js';

const call = (action, args = {}) => api('/publishing', { json: { action, ...args } });
export const loadPublishing = () => api('/publishing');
const lsGet = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
const fail = err => toast(cleanUiErrorMessage(err), true);
const btn = (label, onclick, { cls = '', ic = null, title = null, disabled = false } = {}) =>
  h('button', { type: 'button', class: `btn${cls ? ` ${cls}` : ''}`, title, disabled, onclick }, ic ? iconEl(ic, 14) : null, label ? h('span', {}, label) : null);
const isAgent = by => Boolean(by) && by !== 'web-ui';

const EDITABLE = ['draft', 'awaiting_approval', 'ready', 'failed', 'canceled'];
const TONE = { draft: '', awaiting_approval: 'warn', ready: 'info', uploading: 'info', scheduled: 'info', published: 'ok', failed: 'danger', canceled: '' };
const PRIVACY = { public: 'Público', unlisted: 'Não listado', private: 'Privado' };
const NET_ICON = { youtube: 'media', instagram: 'lens', tiktok: 'audio' };
const VIDEO_EXT = ['mp4', 'mov', 'm4v', 'webm', 'mkv'];

/** Selo da rede (cor e desenho próprios; rede sem desenho usa o genérico). */
export const netBadge = (provider, small = false) => h('span', { class: `pb-net ${provider}${small ? ' sm' : ''}`, html: icon(NET_ICON[provider] || 'send', small ? 12 : 15) });
export const stateChip = pub => chip(pub.state === 'uploading' && pub.upload ? `Enviando ${pub.upload.percent}%` : pub.stateLabel, TONE[pub.state] || '', { busy: pub.state === 'uploading' });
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
  let step = 'client', connect = null, timer = null, closed = false, error = null, busy = false, manage = true;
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
      connect = await call('connect-start', { provider: network.id, manage });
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
    put(body,
      h('label', { class: 'pn-field' }, h('span', { class: 'pb-label' }, 'Client ID', network.setup ? hint(setupHelp(network), 'Onde consigo isso') : null), idInput),
      h('label', { class: 'pn-field' }, h('span', {}, 'Chave do cliente'), secretInput),
      h('label', { class: 'pb-check' }, h('input', { type: 'checkbox', checked: manage, onchange: e => { manage = e.target.checked; } }), h('span', {}, 'Cancelar e reagendar por aqui'),
        hint('Com esta permissão o programa também tira ou muda a data de um vídeo que ele agendou. Sem ela, só envia; o resto fica no site da rede.', 'Permissão de gerenciar')),
      error ? h('div', { class: 'pn-banner danger', role: 'alert' }, h('div', { class: 'grow' }, error)) : null);
    put(footer, network.setup?.console ? btn('Google Cloud', () => desktopOpenExternal(network.setup.console), { cls: 'ghost', ic: 'external' }) : null,
      network.client?.configured && !network.connected ? btn('Esquecer', forget, { cls: 'ghost', ic: 'trash', disabled: busy }) : null, h('span', { class: 'sp' }),
      btn('Cancelar', () => dlg.close()), btn(busy ? 'Abrindo…' : 'Conectar', start, { cls: 'primary', disabled: busy }));
  }
  draw();
  // o primeiro foco do diálogo cairia no "?" da ajuda; quem abre para conectar quer digitar
  setTimeout(() => { if (!closed && step === 'client') (idInput.value ? secretInput : idInput).focus(); }, 60);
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
  const body = h('div', { class: 'pb' }), footer = h('div', { class: 'row', style: { width: '100%' } });
  const dlg = openModal({ title: 'Publicar', width: 'min(720px, 95vw)', body, footer, onClose: () => { closed = true; clearTimeout(timer); onChange?.(); } });
  dlg.modal.classList.add('pb-modal');
  put(body, h('div', { class: 'pg-skel' }, h('i'), h('i'), h('i')));

  const network = () => over.networks.find(n => n.id === form.provider) || over.networks[0];
  const accountsOf = providerId => over.accounts.filter(a => a.provider === providerId && a.status !== 'expired');
  const account = () => over.accounts.find(a => a.id === form.accountId) || null;
  const tags = () => splitTags(form.tags);
  const publishAt = () => { if (!form.schedule || !form.date || !form.time) return null; const d = new Date(`${form.date}T${form.time}`); return Number.isNaN(d.getTime()) ? null : d.toISOString(); };
  const payload = () => {
    const net = network();
    return { title: form.title, description: form.description, tags: tags(), categoryId: form.categoryId || null,
      ...(net.privacyOptions.includes(form.privacy) ? { privacy: form.schedule && net.privacyOptions.includes('public') ? 'public' : form.privacy } : {}),
      publishAt: publishAt(), madeForKids: form.madeForKids, syntheticMedia: form.syntheticMedia, notifySubscribers: form.notifySubscribers, cardId: form.cardId || null,
      ...(form.thumbnailPath !== undefined ? { thumbnailPath: form.thumbnailPath } : {}) };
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
      madeForKids: p.metadata.madeForKids, syntheticMedia: p.metadata.syntheticMedia, notifySubscribers: p.metadata.notifySubscribers, thumbnail: p.metadata.thumbnail, thumbnailPath: undefined };
  }
  /** Hora sugerida: a última que o usuário usou; sem histórico, a próxima hora cheia. */
  function defaultTime() {
    const last = lsGet('cs.publish.time', '');
    if (/^\d{2}:\d{2}$/.test(last)) return last;
    const d = new Date(); d.setHours(d.getHours() + 1, 0, 0, 0);
    return timeKey(d);
  }
  function adopt(next, { keepForm = false } = {}) {
    pub = next;
    if (!keepForm || !form) form = formFrom(next);
    else { form.source = next.source; form.thumbnail = next.metadata.thumbnail; form.thumbnailPath = undefined; form.filePath = null; form.jobId = next.source?.jobId || null; form.cardId = next.cardId; form.projectId = next.projectId; }
    saved = snapshot();
  }

  async function init() {
    try {
      over = await loadPublishing();
      seenRevision = over.revision;
      if (id) {
        const r = await call('get', { id });
        adopt(r.publication);
      } else {
        const [src, def] = await Promise.all([call('sources', projectId ? { projectId } : {}).catch(() => ({ sources: [] })), projectId ? call('defaults', { projectId }).catch(() => null) : null]);
        sources = src.sources || [];
        const picked = sources.find(s => s.jobId === jobId) || (jobId ? null : sources[0]) || null;
        if (!projectId && picked) defaults = await call('defaults', { projectId: picked.projectId }).catch(() => null); else defaults = def;
        const net = over.networks.find(n => n.mode === 'api' && accountsOf(n.id).length) || over.networks[0];
        const day = date || defaults?.card?.due || '', future = day && day >= dayKey(new Date());
        form = { provider: net.id, accountId: accountsOf(net.id)[0]?.id || null, source: picked || (jobId ? { jobId, fileName: 'Exportação concluída', bytes: 0 } : null), jobId: picked?.jobId || jobId || null, filePath: null, projectId: picked?.projectId || projectId || null, cardId: cardId || defaults?.card?.id || null,
          title: defaults?.title || '', description: defaults?.description || '', tags: (defaults?.tags || []).join(', '), categoryId: '', privacy: lsGet('cs.publish.privacy', 'private'),
          schedule: Boolean(future), date: future ? day : '', time: defaultTime(), fromCard: Boolean(future),
          madeForKids: false, syntheticMedia: false, notifySubscribers: true, thumbnail: null, thumbnailPath: undefined };
      }
      render();
      tick();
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
            }
          }
        }
      } catch { /* servidor ocupado: tenta de novo */ }
      tick();
    }, pub?.state === 'uploading' ? 1000 : 2500);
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
        const before = defaults, next = await call('defaults', { projectId: src.projectId }).catch(() => null);
        if (next) {
          if (!form.title || form.title === (before?.title || '')) form.title = next.title;
          if (!form.description || form.description === (before?.description || '')) form.description = next.description;
          if (!form.tags || form.tags === (before?.tags || []).join(', ')) form.tags = (next.tags || []).join(', ');
          if (!pub) form.cardId = next.card?.id || null;
          defaults = next;
        }
      }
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
      onclick: () => { if (n.id === form.provider) return; form.provider = n.id; form.accountId = accountsOf(n.id)[0]?.id || null; form.categoryId = ''; if (!n.privacyOptions.includes(form.privacy)) form.privacy = n.privacyOptions[0]; render(); } }, netBadge(n.id, true), n.label)));
    const list = accountsOf(net.id);
    let who;
    if (net.mode !== 'api') who = h('div', { class: 'pb-who' }, chip('Envio manual', '', { plain: true }), net.note ? hint(net.note, net.label) : null);
    else if (acc?.status === 'expired') who = h('div', { class: 'pb-who' }, chip(`${acc.title} · expirada`, 'warn'),
      btn('Reconectar', () => openConnectDialog(net, { onDone: async a => { over = await loadPublishing(); form.accountId = a.id; render(); } }), { cls: 'sm' }));
    else if (!list.length) who = h('div', { class: 'pb-who' }, chip('Sem conta · envio manual', '', { plain: true }),
      btn('Conectar', () => openConnectDialog(net, { onDone: async a => { over = await loadPublishing(); form.accountId = a.id; render(); } }), { cls: 'sm' }));
    else who = h('div', { class: 'pb-who' },
      h('select', { class: 'field', 'aria-label': 'Conta', onchange: e => { form.accountId = e.target.value || null; render(); } },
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
    const thumb = direct ? h('div', { class: `pn-field${error?.field === 'thumbnail' ? ' bad' : ''}` }, h('span', {}, 'Miniatura'),
      h('div', { class: 'pb-thumb' },
        h('button', { type: 'button', class: `pb-thumb-box${thumbSrc ? ' has' : ''}`, title: 'Escolher a miniatura', onclick: pickThumb }, thumbSrc ? h('img', { src: thumbSrc, alt: '' }) : iconEl('image', 18)),
        h('div', { class: 'grow' }, h('b', {}, thumbName || 'Automática'), h('span', {}, thumbName ? 'JPG ou PNG' : 'O YouTube escolhe um quadro')),
        thumbName ? btn('', () => { form.thumbnailPath = null; form.thumbnail = null; render(); }, { cls: 'icon ghost', ic: 'x', title: 'Remover a miniatura' }) : btn('Escolher', pickThumb, { cls: 'sm' }))) : null;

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
    const more = direct ? h('details', { class: 'pg-more pb-more', open: lsGet('cs.publish.more', '0') === '1', ontoggle: e => lsSet('cs.publish.more', e.target.open ? '1' : '0') },
      h('summary', {}, 'Mais opções'),
      h('div', { class: 'pb-more-body' },
        net.categories?.length ? h('label', { class: 'pn-field' }, h('span', {}, 'Categoria'),
          h('select', { class: 'field', onchange: e => { form.categoryId = e.target.value; paintFooter(); } }, h('option', { value: '', selected: !form.categoryId }, 'Padrão do canal'), net.categories.map(([cid, name]) => h('option', { value: cid, selected: cid === form.categoryId }, name)))) : null,
        h('div', { class: 'pb-checks' },
          toggle('notifySubscribers', 'Notificar inscritos'),
          toggle('madeForKids', 'Feito para crianças', 'A rede exige esta declaração. Marque só se o vídeo for dirigido a crianças: comentários e outros recursos ficam desligados.'),
          toggle('syntheticMedia', 'Conteúdo alterado ou sintético', 'Declare quando o vídeo mostra, de forma realista, algo que não aconteceu (voz ou imagem geradas ou alteradas).')))) : null;

    const issues = [...(error ? [{ tone: 'danger', message: error.message }] : check.errors.map(e => ({ tone: 'danger', message: e.message }))), ...check.warnings.map(w => ({ tone: 'warn', message: w.message }))];
    put(body,
      agent ? h('div', { class: 'pn-banner inline pb-proposal' }, iconEl('agent', 15), h('span', { class: 'grow' }, h('b', {}, pub.approval.requestedBy), ` propôs esta publicação · ${ago(pub.approval.requestedAt)}`)) : null,
      pub?.state === 'failed' && pub.error && !error ? h('div', { class: 'pn-banner danger', role: 'alert' }, h('div', { class: 'grow' }, pub.error.message,
        pub.error.retryAt ? h('span', { class: 'pn-meta' }, `Tente de novo depois de ${fmtWhen(pub.error.retryAt)}.`) : null)) : null,
      sourceStrip(),
      h('div', { class: 'pb-where' }, netPick, who),
      labeled('Título', title, { count: titleCount, field: 'title' }),
      labeled(net.mode === 'api' ? 'Descrição' : 'Legenda', description, { count: descCount, field: 'description' }),
      labeled(net.mode === 'api' ? 'Tags' : 'Hashtags', tagInput, { count: tagCount, field: 'tags' }),
      thumb,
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

  /* ── já foi para a rede: enviando, agendada ou publicada ── */
  function renderStatus() {
    const acc = pub.account ? over.accounts.find(a => a.id === pub.account.id) : null, manage = acc?.capabilities?.manage === true;
    const remote = pub.remote || {};
    const links = h('div', { class: 'row pb-links' },
      remote.url ? btn(`Abrir no ${pub.providerLabel}`, () => desktopOpenExternal(remote.url), { ic: 'external' }) : null,
      remote.studioUrl ? btn('Abrir no Studio', () => desktopOpenExternal(remote.studioUrl), { ic: 'external' }) : null,
      remote.url ? btn('Copiar link', () => copyText(remote.url, 'Link copiado'), { cls: 'ghost', ic: 'copy' }) : null);
    let main = null;
    if (pub.state === 'uploading') {
      const up = pub.upload || { percent: 0, bytesSent: 0, bytesTotal: pub.source?.bytes || 0 };
      main = h('div', { class: 'pb-status' }, h('b', {}, `Enviando · ${up.percent}%`), h('div', { class: `progress${up.bytesSent ? '' : ' is-wait'}` }, h('i', { style: { width: `${up.percent}%` } })),
        h('span', {}, `${fmtBytes(up.bytesSent)} de ${fmtBytes(up.bytesTotal)}`));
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
    } else {
      main = h('div', { class: 'pb-status' }, h('b', {}, remote.manual ? 'Publicada por você' : `Publicada${pub.when ? ` em ${fmtWhen(pub.when, { weekday: true })}` : ''}`),
        pub.unconfirmed ? h('span', {}, 'A data passou; a rede ainda não foi consultada.') : remote.processing && remote.processing !== 'succeeded' ? h('span', {}, 'A rede ainda está processando o vídeo.') : remote.privacy && PRIVACY[remote.privacy] ? h('span', {}, PRIVACY[remote.privacy]) : null);
    }
    put(body,
      h('div', { class: 'pb-head' }, netBadge(pub.provider), h('div', { class: 'grow' }, h('b', {}, pubTitle(pub)), h('span', {}, [pub.providerLabel, pub.account?.title, pub.cardTitle ? `cartão “${pub.cardTitle}”` : null].filter(Boolean).join(' · '))), stateChip(pub)),
      main, links,
      (pub.warnings || []).map(w => h('div', { class: 'pn-banner warn' }, h('div', { class: 'grow' }, w.message))),
      error ? h('div', { class: 'pn-banner danger', role: 'alert' }, h('div', { class: 'grow' }, error.message)) : null);
    const cancelIt = pub.state === 'uploading'
      ? btn('Cancelar envio', () => act('cancel', () => call('cancel', { id: pub.id }), 'Envio cancelado'), { cls: 'ghost', ic: 'x', disabled: Boolean(busy) })
      : pub.state === 'scheduled' && manage ? btn('Cancelar agendamento', () => openConfirmModal({ title: 'Cancelar o agendamento?', message: `O vídeo continua no ${pub.providerLabel}, privado e sem data. Nada é apagado.`, confirmLabel: 'Cancelar agendamento', cancelLabel: 'Voltar', danger: true,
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
  ['sending', 'Enviando', p => p.state === 'uploading'],
  ['scheduled', 'Agendadas', p => p.state === 'scheduled'],
  ['published', 'Publicadas', p => p.state === 'published'],
  ['drafts', 'Rascunhos', p => p.state === 'draft' || p.state === 'ready'],
  ['problem', 'Com problema', p => p.state === 'failed'],
  ['canceled', 'Canceladas', p => p.state === 'canceled']
];

export function publishingPage({ go, onAttention } = {}) {
  let data = null, loadError = null, filter = lsGet('cs.publish.filter', 'all'), revision = -1, synced = false;
  const notices = h('div', { class: 'pg-notices' });
  const accountsHost = h('div', {}), connectHost = h('span', {}), listHost = h('div', {}), pillsHost = h('div', { class: 'pg-filter' });
  const el = h('div', { class: 'pg pg-publish' },
    h('header', { class: 'pg-head' }, h('h1', {}, 'Publicação'), hint(HELP, 'Publicação'), h('span', { class: 'sp' }),
      h('div', { class: 'pg-tools' }, btn('Publicar vídeo', () => openPublishDialog({ onChange: load }), { cls: 'primary', ic: 'send' }))),
    notices,
    h('div', { class: 'pg-body' },
      h('section', { class: 'pg-sec' }, h('div', { class: 'pg-sec-head' }, h('h2', {}, 'Contas'), h('span', { class: 'sp' }), connectHost), accountsHost),
      h('section', { class: 'pg-sec' }, h('div', { class: 'pg-sec-head' }, h('h2', {}, 'Publicações')), pillsHost, listHost)));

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
      if (!accounts.length) rows.push(h('div', { class: 'row-item' }, netBadge(net.id), h('div', { class: 'grow' }, h('b', {}, net.label), h('span', {}, 'Nenhuma conta conectada')), btn('Conectar', () => connect(net), { cls: 'sm', ic: 'link' })));
      for (const a of accounts) {
        const expired = a.status === 'expired';
        const avatar = a.hasAvatar ? h('img', { class: 'pb-avatar', alt: '', src: `${apiUrl(`/publishing/avatar?account=${encodeURIComponent(a.id)}`)}&v=${encodeURIComponent(a.connectedAt || '')}` }) : h('span', { class: 'pb-avatar' }, (a.title || '?').charAt(0).toUpperCase());
        rows.push(h('div', { class: 'row-item' }, h('span', { class: 'pb-avatar-wrap' }, avatar, netBadge(net.id, true)),
          h('div', { class: 'grow' }, h('b', {}, a.title, chip(expired ? 'Reconectar' : 'Conectada', expired ? 'warn' : 'ok')),
            h('span', {}, expired ? (a.problem || 'A conexão expirou') : [a.handle, net.label, a.longVideos === false ? 'vídeos de até 15 min' : null, a.capabilities?.manage ? null : 'só envio'].filter(Boolean).join(' · '))),
          expired ? btn('Reconectar', () => connect(net), { cls: 'sm' }) : null,
          h('button', { type: 'button', class: 'btn icon sm', 'aria-label': `Ações de ${a.title}`, title: 'Mais ações', html: icon('more', 14), onclick: e => {
            const r = e.currentTarget.getBoundingClientRect();
            openMenu(r.left, r.bottom + 4, [
              a.url ? { label: 'Abrir o canal', icon: 'external', action: () => desktopOpenExternal(a.url) } : null,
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
    const remote = pub.remote || {}, live = pub.state === 'uploading' || pub.state === 'scheduled';
    return [
      { label: 'Abrir', icon: 'edit', action: () => open(pub) },
      remote.url ? { label: `Abrir no ${pub.providerLabel}`, icon: 'external', action: () => desktopOpenExternal(remote.url) } : null,
      remote.url ? { label: 'Copiar link', icon: 'copy', action: () => copyText(remote.url, 'Link copiado') } : null,
      pub.mode === 'api' && remote.id && pub.state !== 'uploading' ? { label: 'Atualizar estado', icon: 'refresh', action: () => quick(() => call('refresh', { id: pub.id, force: true })) } : null,
      pub.cardId && go ? { label: 'Ver no Calendário', icon: 'calendar', action: () => { lsSet('cs.board.view', 'calendar'); go('board'); } } : null,
      '-',
      pub.state === 'uploading' ? { label: 'Cancelar envio', icon: 'x', action: () => quick(() => call('cancel', { id: pub.id }), 'Envio cancelado') } : null,
      pub.state === 'scheduled' ? { label: 'Cancelar agendamento…', icon: 'x', action: () => open(pub) } : null,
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
      return put(listHost, h('div', { class: 'pg-hero' }, h('span', { class: 'pg-hero-mark' }, iconEl('send', 26)), h('b', {}, 'Nada publicado ainda'),
        h('span', {}, 'Exporte um vídeo e publique daqui, na hora ou com data marcada.')));
    }
    put(listHost, h('div', { class: 'row-list' }, shown.map(row)));
  }

  async function load(arg) {
    try { data = await loadPublishing(); revision = data.revision; loadError = null; }
    catch (err) { loadError = cleanUiErrorMessage(err); }
    render();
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
