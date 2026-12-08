import { h, put, api, apiUrl, cleanUiErrorMessage, openSequence, state } from './store.js';
import { openModal } from './ui.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const button = (label, onclick, kind = 'ghost') => h('button', { type: 'button', class: `btn ${kind}`, onclick }, label);
const field = (label, input) => h('label', { class: 'vc-field' }, h('span', {}, label), input);
const note = () => h('p', { class: 'vc-note', role: 'status', 'aria-live': 'polite' });
const stamp = seconds => {
  const n = Math.max(0, seconds);
  return `${Math.floor(n / 60)}:${(n % 60).toFixed(2).padStart(5, '0')}`;
};

export function openSourceReview({ projectId, mediaName, duration, segments, check, onSave }) {
  const { start, end } = segments[0];
  const begin = h('input', { type: 'number', class: 'field', min: 0, max: duration, step: 0.01, value: start.toFixed(2) });
  const finish = h('input', { type: 'number', class: 'field', min: 0, max: duration, step: 0.01, value: end.toFixed(2) });
  const player = h('video', { controls: true, playsinline: true, preload: 'metadata', 'aria-label': 'Gravação original',
    src: apiUrl(`/media/file?project=${encodeURIComponent(projectId)}&name=${encodeURIComponent(mediaName)}`) });
  const feedback = note();
  player.addEventListener('loadedmetadata', () => { player.currentTime = Number(begin.value); }, { once: true });
  player.addEventListener('timeupdate', () => {
    if (!player.paused && player.currentTime >= Number(finish.value)) player.pause();
  });
  player.addEventListener('error', () => { feedback.textContent = 'A gravação não pode ser reproduzida aqui. Ajuste pelos tempos.'; });
  const seek = input => {
    player.pause();
    if (Number.isFinite(input.valueAsNumber) && player.readyState) player.currentTime = input.valueAsNumber;
  };
  begin.onchange = () => seek(begin);
  finish.onchange = () => seek(finish);
  const viewport = h('div', { class: 'vc-player is-source' }, player);
  const frame = button('Ver quadro inteiro', () => {
    const full = viewport.classList.toggle('is-full-frame');
    frame.textContent = full ? 'Ver recorte central' : 'Ver quadro inteiro';
    frame.setAttribute('aria-pressed', String(full));
  });
  frame.setAttribute('aria-pressed', 'false');
  const body = h('div', { class: 'vc-review-body' },
    viewport,
    h('div', { class: 'vc-review-fields' },
      h('div', { class: 'vc-review-field-row' }, field('Início (s)', begin),
        button('Marcar início', () => { begin.value = player.currentTime.toFixed(2); })),
      h('div', { class: 'vc-review-field-row' }, field('Fim (s)', finish),
        button('Marcar fim', () => { finish.value = player.currentTime.toFixed(2); })),
      button('Reproduzir trecho', () => {
        seek(begin);
        player.play().catch(() => {});
      }), frame, h('p', { class: 'vc-note' }, 'O reenquadramento automático aparece na prévia do Short.'), feedback));
  const footer = h('div', { class: 'vc-review-footer' });
  const dlg = openModal({ title: 'Ajustar trecho da gravação', body, footer, width: 'min(690px, 95vw)', onClose: () => player.pause() });
  const apply = button('Usar trecho', async () => {
    const candidate = { start: begin.valueAsNumber, end: finish.valueAsNumber };
    if (!(candidate.start >= 0 && candidate.end <= duration && candidate.end > candidate.start)) {
      feedback.textContent = 'O início deve vir antes do fim e os tempos precisam caber no vídeo.';
      return;
    }
    apply.disabled = true;
    feedback.textContent = 'Conferindo os limites na fala…';
    try {
      const result = await check([candidate, ...segments.slice(1)]);
      if (!result.ok) {
        feedback.textContent = result.clips[0].issues.filter(i => i.level === 'error' || (i.blocking && !i.accepted)).map(i => i.message).join(' ');
        return;
      }
      onSave([candidate, ...segments.slice(1)], result.clips[0]);
      dlg.close();
    } catch (err) { feedback.textContent = cleanUiErrorMessage(err); }
    finally { apply.disabled = false; }
  }, 'primary');
  put(footer, button('Cancelar', () => dlg.close()), apply);
}

function openEndingReview(projectId, ending, apply) {
  const player = h('video', { controls: true, playsinline: true, preload: 'metadata', 'aria-label': 'Fim na gravação original',
    src: apiUrl(`/media/file?project=${encodeURIComponent(projectId)}&name=${encodeURIComponent(ending.mediaName)}`) });
  const input = h('input', { class: 'field', type: 'number', min: ending.min, max: ending.max, step: 0.001, value: ending.sourceEnd.toFixed(3) });
  const feedback = note();
  player.addEventListener('loadedmetadata', () => { player.currentTime = Math.max(0, ending.sourceEnd - 3); }, { once: true });
  input.onchange = () => { if (input.validity.valid && player.readyState) { player.pause(); player.currentTime = input.valueAsNumber; } };
  const footer = h('div', { class: 'vc-review-footer' });
  const dlg = openModal({ title: 'Ajustar fim do Short', width: 'min(660px, 95vw)', onClose: () => player.pause(), footer,
    body: h('div', { class: 'vc-review-fields' }, h('div', { class: 'vc-player is-source is-full-frame' }, player),
      h('div', { class: 'vc-review-field-row' }, field('Fim na gravação (s)', input),
        button('Marcar fim aqui', () => { if (player.readyState) input.value = Math.min(ending.max, Math.max(ending.min, player.currentTime)).toFixed(3); })),
      h('p', { class: 'vc-note' }, 'Se o marcador cair dentro de uma palavra, o Phanes inclui o fim dela.'), feedback) });
  const save = button('Aplicar novo fim', async () => {
    if (!input.value || !input.validity.valid) { feedback.textContent = 'Escolha um tempo dentro dos limites disponíveis.'; return; }
    save.disabled = true;
    try { await apply(input.valueAsNumber); dlg.close(); }
    catch (err) { feedback.textContent = cleanUiErrorMessage(err); }
    finally { save.disabled = false; }
  }, 'primary');
  put(footer, button('Cancelar', () => dlg.close()), save);
}

export async function openCutReview({ projectId, sequence, cutId, title, call, onSaved }) {
  const args = { projectId, sequence, cutId };
  const body = h('div', { class: 'vc-review-body' });
  const footer = h('div', { class: 'vc-review-footer' });
  const feedback = note();
  const screen = h('div', { class: 'vc-player' });
  const captions = h('div', { class: 'vc-review-captions' });
  const controls = h('div', { class: 'vc-review-fields' });
  const audition = h('select', { class: 'field', 'aria-label': 'Áudio da prévia' },
    h('option', { value: 'mix' }, 'Mix do Short'), h('option', { value: 'source' }, 'Sem trilha e efeitos adicionados'));
  const changes = new Map();
  let current, jobId, closed = false, player, busy = false;
  const dlg = openModal({ title: `Revisar · ${title}`, body, footer, width: 'min(760px, 95vw)', onClose: () => {
    closed = true;
    player?.pause();
    if (jobId) api(`/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' }).catch(() => {});
  } });
  const save = button('Salvar legendas', async () => {
    save.disabled = true; preview.disabled = true;
    try {
      current = await call('review-captions', { ...args, expectedRevision: current.revision, captionEdits: [...changes].map(([id, text]) => ({ id, text })) });
      if (closed) return;
      changes.clear();
      player?.pause(); player = null;
      put(screen, h('p', {}, 'Gere a prévia com as legendas revisadas.'));
      drawCaptions();
      onSaved?.(current.captions, current.cut);
      feedback.textContent = 'Legendas salvas na sequência.';
    } catch (err) { feedback.textContent = cleanUiErrorMessage(err); }
    finally { preview.disabled = false; save.disabled = !changes.size; }
  }, 'primary');
  async function renderPreview(tail = false) {
    if (busy) return;
    busy = true;
    preview.disabled = true; listen.disabled = true; save.disabled = true;
    feedback.textContent = 'Renderizando a prévia do corte…';
    try {
      const started = await call('preview', { ...args, expectedRevision: current.revision, audioPreview: audition.value, previewTail: tail });
      jobId = started.jobId;
      if (closed) { await api(`/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' }); return; }
      for (let attempt = 0; attempt < 240 && !closed; attempt++) {
        const { job } = await api(`/jobs/${encodeURIComponent(jobId)}`);
        if (job.status === 'completed') {
          player = h('video', { controls: true, playsinline: true, preload: 'metadata', 'aria-label': 'Prévia do Short',
            loop: tail, src: apiUrl(`/outputs/file?job=${encodeURIComponent(jobId)}`) });
          put(screen, player);
          feedback.textContent = tail ? 'Prévia em loop dos últimos 5 segundos.' : 'Prévia do corte pronta para assistir.';
          return;
        }
        if (!['queued', 'running'].includes(job.status)) throw new Error(job.error || 'A prévia foi interrompida.');
        feedback.textContent = `Renderizando a prévia… ${Math.round(job.progress || 0)}%`;
        await sleep(1250);
      }
      if (!closed) feedback.textContent = 'A prévia ainda está na fila de renderização.';
    } catch (err) { feedback.textContent = cleanUiErrorMessage(err); }
    finally { jobId = null; busy = false; preview.disabled = false; listen.disabled = false; save.disabled = !changes.size || [...changes.values()].some(v => !v); }
  }
  const preview = button('Gerar prévia', () => renderPreview());
  const listen = button('Ouvir os últimos 5 s', () => renderPreview(true));

  async function revise(action, payload, message) {
    if (busy) throw new Error('Aguarde a prévia em andamento.');
    current = await call(action, { ...args, ...payload, expectedRevision: current.revision });
    if (closed) return;
    for (const id of changes.keys()) if (!current.captions.some(c => c.id === id)) changes.delete(id);
    player?.pause(); player = null;
    put(screen, h('p', {}, 'Gere a prévia com os ajustes.' ));
    drawCaptions(); drawControls();
    save.disabled = !changes.size || [...changes.values()].some(v => !v);
    onSaved?.(current.captions, current.cut);
    feedback.textContent = message;
  }

  function drawControls() {
    const ending = current.active && current.ending;
    const music = current.active && current.music;
    const audio = h('div', { class: 'vc-review-field-row' }, field('Áudio da prévia', audition), listen);
    let mixControls = null;
    if (music) {
      const volume = h('input', { class: 'field', type: 'number', min: 0, max: 100, step: 1, value: Math.round(music.volume * 100) });
      const muted = h('input', { type: 'checkbox', checked: music.muted });
      const mixSave = button('Salvar ajuste de áudio', async () => {
        mixSave.disabled = true;
        try {
          if (!Number.isFinite(volume.valueAsNumber) || !volume.validity.valid) throw new Error('Informe um volume de 0 a 100%.');
          await revise('review-audio', { musicVolume: volume.valueAsNumber / 100, musicMuted: muted.checked }, 'Áudio atualizado no corte.');
        } catch (err) { feedback.textContent = cleanUiErrorMessage(err); }
        finally { mixSave.disabled = false; }
      });
      mixControls = h('div', { class: 'vc-review-field-row' }, field('Trilha (%)', volume),
        h('label', { class: 'pb-check' }, muted, 'Silenciar trilha'), mixSave);
    }
    const repeated = current.reusedFootage || [];
    const repeats = repeated.length ? h('div', { class: 'vc-note' },
      h('strong', {}, 'Planos reaproveitados no corte'),
      h('ul', {}, repeated.map(({ first, repeat }) => h('li', {}, `O plano de ${stamp(first)} reaparece em ${stamp(repeat)}.`)))) : null;
    put(controls, repeats, audio, ending ? button('Ajustar fim na gravação', () => openEndingReview(projectId, ending,
      sourceEnd => revise('review-ending', { sourceEnd }, 'Fim ajustado na sequência.'))) : null, mixControls);
  }
  function drawCaptions() {
    const items = current.captions.map(c => h('div', { class: 'vc-caption-row' },
      button(stamp(c.start), () => { if (player?.readyState) player.currentTime = Math.max(0, c.start); }),
      h('input', { class: 'field', value: changes.get(c.id) ?? c.text, maxlength: 160, disabled: !current.active, 'aria-label': `Legenda em ${stamp(c.start)}`,
        oninput: e => {
          const text = e.target.value.trim();
          if (text === c.text) changes.delete(c.id);
          else changes.set(c.id, text);
          save.disabled = !changes.size || [...changes.values()].some(v => !v) || Boolean(jobId);
        } })));
    put(captions, current.active ? null : state.projectId === projectId
      ? button('Abrir sequência para editar', async () => {
        try { await openSequence(sequence); current = await call('review', args); drawCaptions(); drawControls(); }
        catch (err) { feedback.textContent = cleanUiErrorMessage(err); }
      }) : h('p', {}, 'Abra a sequência no editor para ajustar as legendas.'),
    ...(items.length ? items : [h('p', {}, 'Este corte não tem legendas editáveis.')]));
  }
  put(screen, h('p', {}, 'Gere a prévia para assistir ao Short.'));
  put(body, screen, h('div', { class: 'vc-review-fields' }, feedback, controls, captions));
  try {
    feedback.textContent = 'Carregando a sequência…';
    current = await call('review', args);
    if (closed) return;
    drawCaptions(); drawControls();
    feedback.textContent = '';
    save.disabled = true;
    put(footer, button('Fechar', () => dlg.close()), preview, save);
  } catch (err) { feedback.textContent = cleanUiErrorMessage(err); }
}

export function openChannelProfile({ kits, selected, onSaved }) {
  let kit = kits.find(k => k.id === selected) || null;
  const name = h('input', { class: 'field', maxlength: 60 });
  const address = h('input', { class: 'field', maxlength: 47, placeholder: '@canal ou endereço curto' });
  const primary = h('input', { type: 'color' });
  const secondary = h('input', { type: 'color' });
  const background = h('input', { type: 'color' });
  const card = h('input', { type: 'checkbox', checked: true });
  const look = h('select', { class: 'field' }, ...[['viral', 'Viral'], ['boxed', 'Destaque'], ['clean', 'Limpo']]
    .map(([id, label]) => h('option', { value: id }, label)));
  const finish = h('select', { class: 'field' }, h('option', { value: 'editorial' }, 'Abertura gráfica'),
    h('option', { value: 'card' }, 'Card de canal'));
  finish.onchange = () => { card.disabled = finish.value === 'editorial'; };
  const logo = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp' });
  const music = h('input', { type: 'file', accept: '.wav,.mp3,.aac,.m4a,.flac,.ogg,.opus' });
  const musicLabel = h('span');
  const logoLabel = h('span');
  const removeMusic = h('input', { type: 'checkbox' });
  const removeLogo = h('input', { type: 'checkbox' });
  const volume = h('input', { type: 'range', min: 5, max: 50, step: 1, 'aria-label': 'Volume da trilha' });
  const volumeLabel = h('span');
  const vocabulary = h('textarea', { class: 'field', rows: 3, maxlength: 8000, placeholder: 'GTEC → GTA que' });
  volume.oninput = () => { volumeLabel.textContent = `${volume.value}%`; };
  const feedback = note(), footer = h('div', { class: 'vc-review-footer' });
  function fill() {
    name.value = kit?.name || '';
    address.value = kit?.shorts?.address || '';
    primary.value = kit?.colors?.primary || '#bef06b'; secondary.value = kit?.colors?.secondary || '#ff9865';
    background.value = kit?.colors?.background || '#121926';
    card.checked = kit?.shorts?.card !== false; look.value = kit?.shorts?.look || 'viral';
    finish.value = kit?.shorts?.finish || (kit ? 'card' : 'editorial'); finish.onchange();
    logoLabel.textContent = kit?.logo ? 'Logo salvo no perfil' : 'Sem logo';
    musicLabel.textContent = kit?.shorts?.music?.name || 'Áudio original da gravação';
    volume.value = Math.round((kit?.shorts?.musicVolume ?? 0.24) * 100); volume.oninput();
    vocabulary.value = (kit?.shorts?.vocabulary || []).map(({ from, to }) => `${from} → ${to}`).join('\n');
    removeMusic.checked = false; removeMusic.disabled = !kit?.shorts?.music;
    removeLogo.checked = false; removeLogo.disabled = !kit?.logo;
    logo.value = ''; music.value = '';
  }
  const picker = h('select', { class: 'field' }, h('option', { value: '' }, 'Novo perfil'),
    ...kits.map(k => h('option', { value: k.id }, k.name)));
  picker.value = kit?.id || '';
  picker.onchange = () => { kit = kits.find(k => k.id === picker.value) || null; fill(); };
  fill();
  const body = h('div', { class: 'vc-profile' }, field('Kit de marca', picker), field('Nome do canal', name),
    field('Identificador na tela', address), field('Acabamento de Shorts', finish), h('label', { class: 'pb-check' }, card, 'Mostrar card animado'),
    h('div', { class: 'vc-review-field-row' }, field('Cor de destaque', primary), field('Segunda cor', secondary),
      field('Fundo dos elementos', background), field('Estilo das legendas', look)),
    field('Logo do canal', logo), h('div', { class: 'vc-review-field-row' }, logoLabel, h('label', { class: 'pb-check' }, removeLogo, 'Remover logo')),
    field('Trilha opcional', music), h('div', { class: 'vc-review-field-row' }, musicLabel, h('label', { class: 'pb-check' }, removeMusic, 'Remover trilha')),
    h('div', { class: 'vc-review-field-row' }, field('Volume da trilha', volume), volumeLabel),
    field('Correções de termos do canal (uma por linha)', vocabulary), feedback);
  const dlg = openModal({ title: 'Perfil de canal para Shorts', body, footer, width: 'min(600px, 95vw)' });
  const upload = async (route, file) => {
    const res = await fetch(apiUrl(route), { method: 'POST', body: file });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || data.message || 'Não foi possível importar o arquivo.');
    return data;
  };
  const save = button('Salvar perfil', async () => {
    if (!name.value.trim()) { feedback.textContent = 'Informe o nome do canal.'; return; }
    save.disabled = true; picker.disabled = true; feedback.textContent = 'Salvando perfil…';
    try {
      const pairs = vocabulary.value.split('\n').map(line => line.trim()).filter(Boolean).map(line => line.split(/\s*(?:→|->)\s*/));
      if (pairs.length > 80 || pairs.some(pair => pair.length !== 2 || pair.some(term => !term || term.length > 48 || term.split(/\s+/).length > 4))) {
        throw new Error('Use até 80 linhas no formato termo ouvido → termo correto, com até quatro palavras em cada lado.');
      }
      const payload = { name: name.value.trim(), colors: { primary: primary.value, secondary: secondary.value, background: background.value },
        shorts: { address: address.value, card: card.checked, finish: finish.value, look: look.value, musicVolume: Number(volume.value) / 100,
          vocabulary: pairs.map(([from, to]) => ({ from, to })) } };
      kit = await api(kit ? `/brand/kits/${encodeURIComponent(kit.id)}` : '/brand/kits', kit
        ? { method: 'PATCH', json: payload } : { json: { ...payload, isDefault: false, logoOnVideos: false } });
      const route = `/brand/kits/${encodeURIComponent(kit.id)}`;
      if (logo.files[0]) kit = await upload(`${route}/logo`, logo.files[0]);
      else if (removeLogo.checked) kit = await api(`${route}/logo`, { method: 'DELETE' });
      if (music.files[0]) kit = await upload(`${route}/shorts-music?name=${encodeURIComponent(music.files[0].name)}`, music.files[0]);
      else if (removeMusic.checked) kit = await api(`${route}/shorts-music`, { method: 'DELETE' });
      onSaved(kit);
      dlg.close();
    } catch (err) { feedback.textContent = cleanUiErrorMessage(err); }
    finally { save.disabled = false; picker.disabled = false; }
  }, 'primary');
  put(footer, button('Cancelar', () => dlg.close()), save);
}
