// Pacote de publicação copiável: título, abertura e tags escritos uma vez viram os textos prontos de cada rede
// (YouTube com capítulos e tags; Instagram e TikTok com legenda e hashtags). Nada é enviado daqui: é copiar e colar.
// O envio direto continua na página Publicação, com aprovação.
import { state, h, api, copyText, toast } from './store.js';
import { openModal, pillBar, iconEl } from './ui.js';

const NETS = [
  { id: 'youtube', label: 'YouTube' },
  { id: 'instagram', label: 'Instagram' },
  { id: 'tiktok', label: 'TikTok' }
];
let lastNet = 'youtube';

const route = () => `/projects/${encodeURIComponent(state.projectId)}/publish/copy`;

/** Bloco "rótulo · contador · Copiar" com o texto pronto (só leitura: muda-se pelos campos de cima). */
function outBlock(label, text, limit, { rows = 1, mono = false } = {}) {
  const len = String(text || '').length;
  const over = limit && len > limit;
  return h('div', { class: 'pc-out' },
    h('div', { class: 'pc-out-head' },
      h('span', { class: 'pc-out-label' }, label),
      limit ? h('span', { class: `pc-count${over ? ' over' : ''}` }, `${len}/${limit}`) : null,
      h('button', { type: 'button', class: 'btn sm', disabled: !len, onclick: () => copyText(text, `${label} copiado`) }, iconEl('copy', 12), 'Copiar')),
    rows > 1
      ? h('div', { class: `pc-out-text${mono ? ' mono' : ''}`, tabindex: 0 }, text || '—')
      : h('div', { class: 'pc-out-text one', tabindex: 0 }, text || '—'));
}

export function openPublishCopy({ onThumbnail, onMarkers } = {}) {
  if (!state.projectId) return;
  let pkg = null, error = null, saveTimer = null, saving = false;
  const draft = { title: '', intro: '', tags: '' };

  const title = h('input', { type: 'text', maxlength: 100, placeholder: 'Título do vídeo', 'aria-label': 'Título', oninput: e => { draft.title = e.target.value; queue(); } });
  const intro = h('textarea', { rows: 3, placeholder: 'Uma ou duas frases que fazem querer assistir', 'aria-label': 'Abertura da descrição', oninput: e => { draft.intro = e.target.value; queue(); } });
  const tags = h('input', { type: 'text', placeholder: 'edição, tutorial, phanes', 'aria-label': 'Tags separadas por vírgula', oninput: e => { draft.tags = e.target.value; queue(); } });
  const status = h('span', { class: 'pc-status', role: 'status', 'aria-live': 'polite' });
  const outHost = h('div', { class: 'pc-outs' });

  function queue() {
    clearTimeout(saveTimer);
    status.textContent = 'Salvando…';
    saveTimer = setTimeout(save, 450);
  }
  async function save() {
    saveTimer = null;
    if (saving) return queue();
    saving = true;
    try {
      pkg = await api(route(), { method: 'PUT', json: { title: draft.title, intro: draft.intro, tags: draft.tags } });
      status.textContent = 'Salvo';
      renderOut();
    } catch (err) { status.textContent = ''; toast(err.message || 'Não foi possível salvar', true); }
    saving = false;
  }

  function chaptersBlock() {
    if (pkg.chaptersValid) {
      return h('div', { class: 'pc-chapters ok' }, iconEl('check', 13),
        h('span', { class: 'grow' }, `${pkg.chapters.length} capítulos entram na descrição`));
    }
    return h('div', { class: 'pc-chapters' }, iconEl('marker', 13),
      h('span', { class: 'grow' }, pkg.chaptersProblem || 'Sem capítulos'),
      onMarkers ? h('button', { type: 'button', class: 'btn sm ghost', onclick: () => { m.close(); onMarkers(); } }, 'Marcadores') : null);
  }

  function renderOut() {
    if (error) return outHost.replaceChildren(h('div', { class: 'pn-banner warn' }, error));
    if (!pkg) return outHost.replaceChildren(h('div', { class: 'pc-loading' }, h('i', { class: 'spin' }), 'Montando os textos…'));
    const L = pkg.limits;
    const tabs = pillBar(NETS, lastNet, id => { lastNet = id; renderOut(); });
    let body;
    if (lastNet === 'youtube') {
      body = [chaptersBlock(),
        outBlock('Título', pkg.youtube.title, L.title),
        outBlock('Descrição', pkg.youtube.description, L.description, { rows: 6 }),
        outBlock('Tags', pkg.youtube.tags, L.tags)];
    } else {
      const net = pkg[lastNet];
      const vertical = pkg.aspectRatio === '9:16';
      body = [
        vertical ? null : h('div', { class: 'pc-chapters' }, iconEl('vertical', 13), h('span', { class: 'grow' }, `O vídeo está em ${pkg.aspectRatio}; ${lastNet === 'tiktok' ? 'o TikTok' : 'o Reels'} pede 9:16`)),
        outBlock('Legenda', net.caption, L[lastNet], { rows: 5 })
      ];
    }
    outHost.replaceChildren(tabs, ...body.filter(Boolean));
  }

  const body = h('div', { class: 'pc' },
    h('div', { class: 'pc-in' },
      h('label', { class: 'pn-field' }, h('span', {}, 'Título'), title),
      h('label', { class: 'pn-field' }, h('span', {}, 'Abertura'), intro),
      h('label', { class: 'pn-field' }, h('span', {}, 'Tags'), tags)),
    outHost);

  const m = openModal({
    title: 'Publicar',
    width: 'min(620px, 94vw)',
    body,
    footer: [
      status,
      h('span', { style: { flex: 1 } }),
      onThumbnail ? h('button', { type: 'button', class: 'btn', title: 'Salva o quadro do playhead como PNG para usar de miniatura', onclick: () => { m.close(); onThumbnail(); } }, iconEl('image', 13), 'Miniatura') : null,
      h('button', { type: 'button', class: 'btn primary', onclick: () => m.close() }, 'Concluir')
    ],
    onClose: () => { if (saveTimer) { clearTimeout(saveTimer); save(); } }
  });
  m.modal?.classList.add('pc-modal');

  renderOut();
  api(route()).then(res => {
    pkg = res;
    draft.title = title.value = res.input.title || '';
    draft.intro = intro.value = res.input.intro || '';
    draft.tags = tags.value = (res.input.tags || []).join(', ');
    renderOut();
  }).catch(err => { error = err.message || 'Não foi possível montar o pacote'; renderOut(); });
  return m;
}
