// Profundidade com apresentador, sound design e direção por cena no inspetor (mesmo editor, mesma timeline).
// Tudo passa pelas mesmas tools do MCP (/api/creative/<tool>), então UI e agente produzem o mesmo dado.
import { state, h, api, toast, reloadTimeline, commit, commitSoon, valueNow, setLocal, hasKeyframes, toggleKeyframe, keyframeAt, select, setPlayhead, emit } from './store.js';
import { openModal } from './ui.js';
import { requestRender } from './player.js';

const call = (tool, args = {}) => api(`/creative/${tool}`, { json: { projectId: state.projectId, ...args } });
const EFFECTS = [
  ['text-behind', 'Texto atrás'], ['depth-orbit', 'Cards em órbita'], ['photo-reveal', 'Fotos reveladas'], ['hand-carousel', 'Carrossel na mão'],
  ['cutout-freeze', 'Congelar recorte'], ['screen-composition', 'Tela em perspectiva'], ['background-replace', 'Trocar fundo']
];
const NEEDS_TEXT = new Set(['text-behind', 'cutout-freeze']);
const NEEDS_IMAGES = new Set(['depth-orbit', 'photo-reveal', 'hand-carousel']);
const NEEDS_MEDIA = new Set(['screen-composition', 'background-replace']);
const MODES = [['natural', 'Natural'], ['dynamic', 'Dinâmico'], ['motion', 'Motion'], ['cinematic', 'Cinemático']];
const LOOKS = [['minimal', 'Minimal'], ['kinetic', 'Kinetic'], ['cinematic', 'Cinematic'], ['paper', 'Paper'], ['sketch', 'Sketch'], ['cartoon', 'Cartoon'], ['diorama', 'Diorama']];

let status = null, statusFor = null, busy = false, lastReview = null, lastStoryboard = null, sbFor = null;
const form = { effect: 'text-behind', text: '', duration: 3, media: [], color: '#1d2a33', quality: 'final' };
const dir = { mode: 'dynamic', look: 'kinetic' };

async function loadStatus(rerender) {
  if (statusFor === state.projectId && status) return;
  statusFor = state.projectId;
  try { status = await call('presenter_depth', { action: 'status' }); } catch { status = { ready: false, note: 'Status indisponível' }; }
  rerender();
}

async function run(label, fn, rerender) {
  if (busy) return toast('Aguarde a operação em andamento.', true);
  busy = true; rerender();
  const t = toast(`${label}…`);
  try { const r = await fn(); await reloadTimeline(true); return r; }
  catch (e) { toast(e.message, true); }
  finally { busy = false; t?.remove?.(); rerender(); }
}

const btn = (text, onclick, { primary = false, title = '', disabled = false } = {}) => h('button', { class: `btn sm${primary ? ' primary' : ''}`, title, disabled: disabled || busy, onclick }, text);
const note = (text, warn = false) => h('div', { class: `note${warn ? ' warn' : ''}`, style: { margin: '4px 0' } }, text);
const row = (label, ...children) => h('div', { class: 'ctl2' }, h('label', {}, label), h('div', { class: 'row' }, children));
const sel = (options, value, onchange) => h('select', { class: 'field', onchange: e => onchange(e.target.value) }, options.map(([v, l]) => h('option', { value: v, selected: v === value }, l)));

function images(result) {
  return h('div', { class: 'creative-samples' }, (result._images || []).map(i => h('img', { src: `data:${i.mimeType};base64,${i.data}`, style: { width: '100%', borderRadius: '6px' } })));
}

function paramsFor(timeline) {
  const p = {};
  if (NEEDS_TEXT.has(form.effect)) { if (form.text.trim()) p.text = form.text.trim(); }
  if (NEEDS_IMAGES.has(form.effect)) p.media = [...form.media];
  if (NEEDS_MEDIA.has(form.effect)) { if (form.media[0]) p.mediaName = form.media[0]; else if (form.effect === 'background-replace') p.color = form.color; }
  return p;
}

/** Seção para clipe de vídeo base (apresentador). */
export function depthSourceSection(clip, section, rerender) {
  if (clip.subject || clip.fx || clip.sfx) return null;
  loadStatus(rerender);
  const groups = (state.timeline.clips || []).filter(c => c.fx?.role === 'subject' && c.fx.baseClipId === clip.id);
  const children = [];
  if (status && !status.ready) {
    children.push(note(status.note || 'Modelos de segmentação ainda não instalados.', true));
    children.push(btn('Instalar modelos (~16 MB)', () => {
      if (!confirm('Baixar os modelos MediaPipe (Apache-2.0, ~16 MB, verificados por sha256) para a pasta de dados do Phanes?')) return;
      run('Baixando modelos', async () => { await call('presenter_depth', { action: 'install-models', confirm: true }); status = null; statusFor = null; }, rerender);
    }, { primary: true }));
  }
  const imgs = state.medias.filter(m => m.kind === 'image' && !/^bgplate_/i.test(m.name)).map(m => m.name);
  const vids = state.medias.filter(m => m.kind === 'video' && m.name !== clip.mediaName && !/^(matte|creative)_/i.test(m.name)).map(m => m.name);
  const mediaPick = NEEDS_IMAGES.has(form.effect) ? imgs : NEEDS_MEDIA.has(form.effect) ? [...imgs, ...vids] : [];
  children.push(
    row('Efeito', sel(EFFECTS, form.effect, v => { form.effect = v; form.media = []; rerender(); })),
    NEEDS_TEXT.has(form.effect) ? row(form.effect === 'text-behind' ? 'Texto' : 'Título', h('input', { class: 'field', value: form.text, placeholder: form.effect === 'text-behind' ? 'Ex.: CRIATIVIDADE' : 'Opcional', oninput: e => { form.text = e.target.value; } })) : null,
    mediaPick.length ? row(NEEDS_IMAGES.has(form.effect) ? 'Imagens' : 'Mídia', h('select', { class: 'field', multiple: NEEDS_IMAGES.has(form.effect), size: NEEDS_IMAGES.has(form.effect) ? Math.min(5, mediaPick.length) : 1, onchange: e => { form.media = [...e.target.selectedOptions].map(o => o.value); } }, (NEEDS_IMAGES.has(form.effect) ? [] : [h('option', { value: '' }, form.effect === 'background-replace' ? 'Cor sólida' : '—')]).concat(mediaPick.map(n => h('option', { value: n, selected: form.media.includes(n) }, n))))) : (NEEDS_IMAGES.has(form.effect) || form.effect === 'screen-composition') ? note('Importe imagens/vídeos para usar neste efeito.') : null,
    form.effect === 'background-replace' && !form.media[0] ? row('Cor', h('input', { type: 'color', value: form.color, oninput: e => { form.color = e.target.value; } })) : null,
    row('Duração', h('input', { class: 'field', type: 'number', min: 0.5, max: 30, step: 0.1, value: form.duration, onchange: e => { form.duration = Number(e.target.value) || 3; } }), sel([['draft', 'Rascunho'], ['final', 'Final'], ['max', 'Máxima']], form.quality, v => { form.quality = v; })),
    h('div', { class: 'row', style: { gap: '6px', marginTop: '4px' } },
      btn('Aplicar no playhead', () => {
        const start = Math.max(clip.start, Math.min(state.playhead, clip.start + clip.duration - 0.5));
        run('Segmentando e aplicando (pode levar alguns segundos)', async () => {
          const r = await call('presenter_fx', { action: 'apply', effect: form.effect, clipId: clip.id, start, duration: form.duration, params: paramsFor(state.timeline), quality: form.quality });
          if (r.notes?.length) toast(r.notes[0]); else toast('Efeito aplicado.');
        }, rerender);
      }, { primary: true, disabled: status && !status.ready }),
      btn('Estimar custo', async () => {
        try { const r = await call('presenter_fx', { action: 'apply', dryRun: true, effect: form.effect, clipId: clip.id, start: state.playhead, duration: form.duration, params: paramsFor(state.timeline), quality: form.quality }); toast(r.depth?.cached ? 'Máscara já em cache.' : `~${Math.round(r.depth?.estimateSeconds || 0)} s de processamento local.`); } catch (e) { toast(e.message, true); }
      })
    )
  );
  if (groups.length) {
    children.push(h('div', { class: 'note', style: { marginTop: '8px' } }, 'Efeitos neste clipe'));
    for (const g of groups) {
      const members = state.timeline.clips.filter(c => c.fx?.group === g.fx.group);
      const off = members.every(c => c.disabled);
      const label = EFFECTS.find(e => e[0] === g.fx.effect)?.[1] || g.fx.effect;
      children.push(h('div', { class: 'hist-item hist-row' },
        h('div', { class: 'hist-info', style: { cursor: 'pointer' }, onclick: () => { setPlayhead(g.fx.window?.[0] ?? g.start); select(g.id); } }, h('b', {}, label), `${(g.fx.window?.[0] ?? 0).toFixed(2)}–${(g.fx.window?.[1] ?? 0).toFixed(2)}s · ${members.length} camadas`),
        h('div', { class: 'row', style: { gap: '4px' } },
          btn(off ? 'Ativar' : 'Desativar', () => run(off ? 'Ativando' : 'Desativando', () => call('presenter_fx', { action: 'toggle', group: g.fx.group, enabled: off }), rerender)),
          btn('Máscara', async () => { try { const r = await call('presenter_depth', { action: 'review-mask', segmentId: g.subject?.segmentId, count: 6 }); openModal({ title: 'Revisão do recorte (fundo magenta)', width: 860, body: h('div', {}, images(r), note('Bordas de cabelo e mãos devem estar limpas; o magenta não deve aparecer dentro do apresentador.')) }); } catch (e) { toast(e.message, true); } }),
          btn('Remover', () => { if (confirm(`Remover o efeito "${label}" (${members.length} camadas)?`)) run('Removendo', () => call('presenter_fx', { action: 'remove', group: g.fx.group }), rerender); })
        )));
    }
  }
  if (status?.segments?.length) children.push(note(`Cache: ${status.segments.length} segmento(s) · ${Math.round(status.cost?.seconds || 0)} s de processamento acumulado.`));
  return section('depth', 'Profundidade (apresentador)', children, { open: groups.length > 0 });
}

/** Seção para camadas de um efeito (texto, card, recorte): profundidade animável e controle do grupo. */
export function depthLayerSection(clip, section, ctl) {
  if (!clip.fx?.group) return null;
  const isSubject = clip.fx.role === 'subject';
  const depthCtl = isSubject ? null : ctl('Profundidade', {
    min: -5, max: 5, step: 0.1, digits: 1, reset: -1, kf: { clip, prop: 'depth' },
    get: () => valueNow(clip, 'depth'),
    set: v => {
      if (hasKeyframes(clip, 'depth')) setLocal(clip, 'depth', v); else clip.depth = v;
      requestRender(); emit('livechange', { clipId: clip.id });
      commitSoon(`${clip.id}:depth`, hasKeyframes(clip, 'depth') ? { type: 'applyKeyframes', clipId: clip.id, keyframes: { depth: clip.keyframes.depth } } : { type: 'setClip', clipId: clip.id, depth: v }, 'Profundidade');
    }
  });
  const tilt = ctl('Inclinação Y', {
    min: -60, max: 60, step: 1, reset: 0, kf: { clip, prop: 'tiltY' },
    get: () => valueNow(clip, 'tiltY'),
    set: v => {
      if (hasKeyframes(clip, 'tiltY')) setLocal(clip, 'tiltY', v); else clip.transform = { ...clip.transform, tiltY: v };
      requestRender(); emit('livechange', { clipId: clip.id });
      commitSoon(`${clip.id}:tiltY`, hasKeyframes(clip, 'tiltY') ? { type: 'applyKeyframes', clipId: clip.id, keyframes: { tiltY: clip.keyframes.tiltY } } : { type: 'setClip', clipId: clip.id, transform: { tiltY: v } }, 'Inclinação');
    }
  });
  const sfx = clip.sfx ? note(`Som de ${clip.sfx.event || 'evento'} · impacto em ${(clip.start - (clip.inPoint || 0) + (clip.sfx.hitOffset || 0)).toFixed(2)}s${clip.sfx.auto ? ' (automático)' : ''}`) : null;
  return section('depthlayer', isSubject ? 'Recorte do apresentador' : 'Camada de profundidade', [
    note(isSubject ? 'Esta camada recorta o apresentador do vídeo base; elementos com profundidade < 0 ficam atrás dela.' : 'Profundidade < 0: atrás do apresentador · ≥ 0: na frente. Use keyframes para atravessar.'),
    depthCtl, isSubject ? null : tilt, sfx,
    h('label', { class: 'row', style: { fontSize: '11px', color: 'var(--muted)' } }, h('input', { type: 'checkbox', checked: !clip.disabled, onchange: e => commit({ type: 'setClip', clipId: clip.id, disabled: !e.target.checked }, e.target.checked ? 'Camada ativada' : 'Camada desativada') }), 'Camada ativa')
  ], { open: true });
}

/** Seção do projeto (sem seleção): direção por cena, look, sound design e revisão adaptativa. */
export function directionSection(section, rerender) {
  if (sbFor !== state.projectId) {
    // storyboard salvo do projeto (gerado antes pela UI ou pelo agente via MCP)
    sbFor = state.projectId; lastStoryboard = null; lastReview = null;
    call('direction_storyboard', { action: 'get' }).then(r => { if (sbFor === state.projectId && r?.storyboard !== null) { lastStoryboard = r; if (r.mode) dir.mode = r.mode; if (r.look) dir.look = r.look; rerender(); } }).catch(() => {});
  }
  const sb = lastStoryboard;
  const children = [
    row('Modo', sel(MODES, dir.mode, v => { dir.mode = v; rerender(); })),
    row('Look', sel(LOOKS, dir.look, v => { dir.look = v; call('direction_storyboard', { action: 'set-look', look: v }).catch(e => toast(e.message, true)); })),
    h('div', { class: 'row', style: { gap: '6px', flexWrap: 'wrap' } },
      btn('Gerar storyboard', () => run('Analisando a fala', async () => { lastStoryboard = await call('direction_storyboard', { action: 'generate', mode: dir.mode, look: dir.look }); }, rerender), { primary: true }),
      btn('Aplicar direção', () => { if (!sb) return toast('Gere o storyboard primeiro.', true); if (confirm(`Aplicar ${sb.scenes.filter(s => s.status === 'planned').length} cena(s) e o sound design?`)) run('Aplicando direção', async () => { const r = await call('direction_storyboard', { action: 'apply' }); toast(`${r.applied} cena(s) aplicada(s)${r.failed ? `, ${r.failed} com falha` : ''}.`); lastStoryboard = await call('direction_storyboard', { action: 'get' }); }, rerender); }, { disabled: !sb }),
      btn('Sound design', () => run('Sincronizando efeitos sonoros', async () => { const r = await call('sound_design', { action: 'apply', mode: dir.mode }); toast(`${r.placements?.length || 0} som(ns) posicionados pelo impacto${r.unavailable?.length ? `; ${r.unavailable.length} evento(s) sem som adequado` : ''}.`); }, rerender)),
      btn('Revisar', () => run('Revisando', async () => { lastReview = await call('direction_storyboard', { action: 'review', mode: dir.mode, sheet: true }); }, rerender))
    )
  ];
  if (sb?.scenes) {
    children.push(note(`${sb.scenes.length} cenas · orçamento ${sb.budget} · máscara estimada ~${sb.cost?.depthSecondsEstimate || 0}s`));
    for (const s of sb.scenes.filter(x => x.technique || x.status !== 'hold').slice(0, 30)) {
      children.push(h('div', { class: 'hist-item hist-row' },
        h('div', { class: 'hist-info', style: { cursor: 'pointer' }, onclick: () => setPlayhead(s.t[0]) }, h('b', {}, `${s.id} · ${s.intent} · ${s.technique || '—'}`), s.phrase),
        h('div', { class: 'row', style: { gap: '4px' } },
          h('span', { class: 'chip', style: { background: s.status === 'applied' ? 'var(--ok, #2e7d32)' : s.status === 'failed' ? 'var(--err, #b3261e)' : 'var(--panel-2)' } }, s.status),
          s.status === 'planned' ? btn('Ignorar', async () => { try { lastStoryboard = await call('direction_storyboard', { action: 'edit', changes: [{ id: s.id, status: 'skip' }] }); rerender(); } catch (e) { toast(e.message, true); } }) : null)));
    }
  }
  if (lastReview) {
    const sm = lastReview.summary || {};
    children.push(note(`Revisão (ciclo ${lastReview.cycle}/${lastReview.maxCycles}): ${sm.errors} erro(s), ${sm.warnings} aviso(s), ${sm.info} nota(s).${lastReview.stop ? ' ' + lastReview.stop : ''}`, sm.errors > 0));
    for (const i of (lastReview.issues || []).slice(0, 12)) children.push(h('div', { class: 'hist-item', style: { cursor: i.timeRange ? 'pointer' : 'default' }, onclick: () => { if (i.timeRange) setPlayhead(i.timeRange[0]); } }, h('b', {}, `${i.severity === 'error' ? '●' : i.severity === 'warning' ? '▲' : '·'} ${i.code}`), ' ', i.message));
    if (lastReview._images?.length) children.push(btn('Ver folha de contato', () => openModal({ title: 'Instantes sugeridos para checagem visual', width: 900, body: images(lastReview) })));
  }
  return section('direction', 'Direção, som e revisão', children, { open: Boolean(sb || lastReview) });
}
