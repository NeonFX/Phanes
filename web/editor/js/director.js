// Diretor de IA na interface: galeria de componentes gráficos, biblioteca sonora, editor de parâmetros
// de componentes, perfil de estilo, passagens da produção e evidência de revisão. Tudo chama as mesmas
// operações e tools usadas pelos agentes MCP — a interface não tem chat nem modelo próprio.
import { state, h, toast, api, commit, snapFrame, select } from './store.js';
import { requestRender } from './player.js';

const G = () => window.CSGraphics;
const CAT_LABEL = { titles: 'Títulos', annotation: 'Anotação', data: 'Dados', explainer: 'Explicação' };
const SND_LABEL = { music: 'Trilhas', whoosh: 'Whoosh', tap: 'Toques', click: 'Cliques', pop: 'Pop', impact: 'Impactos', riser: 'Risers', chime: 'Chimes', paper: 'Papel', ui: 'Interface', ambience: 'Ambiente' };

const ui = { gfxCat: 'all', sndCat: 'all', sounds: null, styles: null, evidence: null, evidenceRev: null, busy: false };
let fontsReady = false;

/** Garante as fontes do pacote (Inter, EB Garamond, JetBrains Mono) antes de desenhar componentes. */
export function ensureFonts() {
  if (fontsReady || !document.fonts?.load) return Promise.resolve();
  return Promise.all(['400 16px Inter', '700 16px Inter', '400 16px "EB Garamond"', '700 16px "EB Garamond"', '400 16px "JetBrains Mono"'].map(f => document.fonts.load(f).catch(() => {})))
    .then(() => { fontsReady = true; requestRender(); });
}

function drawPreview(canvas, compId, theme, t = null) {
  const lib = G();
  if (!lib) return;
  const comp = lib.COMPONENTS[compId];
  const W = 640, H = 360;
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, '#2a2d33'); g.addColorStop(1, '#14161a');
  ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
  const clip = { type: 'graphic', component: compId, params: lib.normalizeParams(compId, {}), theme, duration: comp.defaultDuration };
  ctx.save();
  try { lib.draw(ctx, clip, t ?? comp.defaultDuration * 0.62, W, H); } catch (e) { console.warn('[gfx preview]', compId, e); }
  ctx.restore();
}

/* ------------------------------------------------------------------ galeria de componentes */

export function graphicsTab() {
  const lib = G();
  if (!lib) return h('div', { class: 'note' }, 'Biblioteca de componentes indisponível.');
  ensureFonts().then(() => { for (const c of document.querySelectorAll('.gfx-card canvas[data-comp]')) drawPreview(c, c.dataset.comp); });
  const cats = ['all', ...new Set(Object.values(lib.COMPONENTS).map(c => c.category))];
  const list = Object.values(lib.COMPONENTS).filter(c => ui.gfxCat === 'all' || c.category === ui.gfxCat);
  const insert = comp => {
    const start = snapFrame(state.playhead);
    const clipId = `gfx-${comp.id}-${Date.now().toString(36)}`;
    commit({ type: 'addGraphic', clipId, component: comp.id, start, duration: comp.defaultDuration }, `Componente "${comp.label}" inserido`);
    setTimeout(() => select(clipId), 250);
  };
  return [
    h('div', { class: 'lib-head' }, h('b', {}, 'Componentes gráficos')),
    h('div', { class: 'note', style: { marginBottom: '8px' } }, 'Desenhados pelo mesmo compositor do preview e da exportação. Continuam editáveis: selecione o clipe para mudar textos, números e cores.'),
    h('div', { class: 'gfx-cats' }, cats.map(c => h('button', { class: `btn sm${ui.gfxCat === c ? ' primary' : ' ghost'}`, onclick: () => { ui.gfxCat = c; document.dispatchEvent(new CustomEvent('cs-director-render')); } }, c === 'all' ? 'Todos' : CAT_LABEL[c] || c))),
    h('div', { class: 'gfx-grid' }, list.map(comp => {
      const cv = h('canvas', { dataset: { comp: comp.id } });
      drawPreview(cv, comp.id);
      let raf = null;
      const anim = () => {
        const t0 = performance.now();
        const step = now => { drawPreview(cv, comp.id, null, ((now - t0) / 1000) % comp.defaultDuration); raf = requestAnimationFrame(step); };
        raf = requestAnimationFrame(step);
      };
      cv.addEventListener('pointerenter', anim);
      cv.addEventListener('pointerleave', () => { cancelAnimationFrame(raf); drawPreview(cv, comp.id); });
      return h('div', { class: 'gfx-card', title: comp.description },
        cv,
        h('div', { class: 'nm' }, comp.label),
        h('div', { class: 'ds' }, comp.description),
        h('div', { class: 'act' }, h('button', { class: 'btn sm', style: { flex: 1 }, onclick: () => insert(comp) }, '+ No playhead')));
    }))
  ];
}

/* ------------------------------------------------------------------ biblioteca sonora */

export function soundsTab() {
  if (!ui.sounds) {
    api('/sound-library').then(r => { ui.sounds = r.sounds || []; document.dispatchEvent(new CustomEvent('cs-director-render')); }).catch(err => toast(err.message, true));
    return h('div', { class: 'note' }, 'Carregando biblioteca sonora…');
  }
  const cats = ['all', ...new Set(ui.sounds.map(s => s.category))];
  const list = ui.sounds.filter(s => ui.sndCat === 'all' || s.category === ui.sndCat);
  const place = async snd => {
    if (ui.busy) return;
    ui.busy = true;
    document.dispatchEvent(new CustomEvent('cs-director-render'));
    try {
      const item = { soundId: snd.id, start: snd.category === 'music' || snd.category === 'ambience' ? 0 : snapFrame(state.playhead) };
      const r = await api(`/projects/${state.projectId}/director/sound_library_place`, { method: 'POST', json: { items: [item] } });
      const p = r.placed?.[0];
      toast(p ? `${snd.id} em ${p.trackId} (${p.start.toFixed(2)}s, volume ${p.volume})` : 'Som inserido');
      const { reloadTimeline, refreshMedias } = await import('./store.js');
      await refreshMedias().catch(() => {});
      await reloadTimeline(true);
    } catch (err) { toast(err.message, true); }
    ui.busy = false;
    document.dispatchEvent(new CustomEvent('cs-director-render'));
  };
  return [
    h('div', { class: 'lib-head' }, h('b', {}, 'Biblioteca sonora')),
    h('div', { class: 'note', style: { marginBottom: '8px' } }, 'Sons originais gerados neste computador (sem licença de terceiros). Trilhas entram na faixa de música com ducking e volume calculado a partir da voz; efeitos entram no playhead.'),
    h('div', { class: 'gfx-cats' }, cats.map(c => h('button', { class: `btn sm${ui.sndCat === c ? ' primary' : ' ghost'}`, onclick: () => { ui.sndCat = c; document.dispatchEvent(new CustomEvent('cs-director-render')); } }, c === 'all' ? 'Todos' : SND_LABEL[c] || c))),
    list.map(s => h('div', { class: 'snd-row' },
      h('div', {}, h('b', {}, s.id), h('span', {}, `${SND_LABEL[s.category] || s.category}${s.bpm ? ` · ${s.bpm} BPM` : ''}${s.mood ? ` · ${s.mood}` : ''} · ${s.variableDuration ? 'duração ajustável' : `${s.duration}s`}`), h('span', {}, s.use)),
      h('button', { class: 'btn sm', disabled: ui.busy, onclick: () => place(s) }, s.category === 'music' || s.category === 'ambience' ? '+ Fundo' : '+ Playhead')))
  ];
}

/* ------------------------------------------------------------------ inspetor de componente */

function paramControl(clip, key, spec, value) {
  const set = v => commit({ type: 'updateGraphic', clipId: clip.id, params: { [key]: v } }, `Componente: ${spec.label || key}`);
  const label = h('label', {}, spec.label || key);
  let input;
  switch (spec.type) {
    case 'boolean':
      input = h('input', { type: 'checkbox', checked: Boolean(value), onchange: e => set(e.target.checked) });
      break;
    case 'enum':
      input = h('select', { class: 'field', onchange: e => set(e.target.value) }, (spec.options || []).map(o => h('option', { value: o, selected: o === value }, o)));
      break;
    case 'number':
      input = h('input', { type: 'number', class: 'field', value, min: spec.min, max: spec.max, step: spec.step || 'any', onchange: e => set(Number(e.target.value)) });
      break;
    case 'color':
      input = h('input', { type: 'color', value: /^#[0-9a-f]{6}$/i.test(value || '') ? value : '#ffffff', onchange: e => set(e.target.value) });
      break;
    case 'text':
      input = h('textarea', { class: 'field', rows: 2, onchange: e => set(e.target.value) }, value ?? '');
      break;
    case 'string':
      input = h('input', { type: 'text', class: 'field', value: value ?? '', onchange: e => set(e.target.value) });
      break;
    default: // point, rect, strings, list → JSON editável
      input = h('textarea', { class: 'field', rows: 3, onchange: e => { try { set(JSON.parse(e.target.value)); } catch { toast(`JSON inválido em "${spec.label || key}"`, true); } } }, JSON.stringify(value, null, spec.type === 'list' ? 1 : 0));
  }
  return h('div', { class: 'ctl2' }, label, h('div', { class: 'row' }, input));
}

export function graphicSections(clip, section) {
  const lib = G();
  const comp = lib?.COMPONENTS[clip.component];
  if (!comp) return [h('div', { class: 'note' }, `Componente desconhecido: ${clip.component}`)];
  const params = clip.params || {};
  const theme = clip.theme || {};
  return [
    section('graphic', comp.label, [
      h('div', { class: 'note', style: { marginBottom: '6px' } }, comp.description),
      h('div', { class: 'gfx-params' }, Object.entries(comp.params).map(([k, spec]) => paramControl(clip, k, spec, params[k]))),
      h('div', { class: 'ctl2' }, h('label', {}, 'Trocar por'), h('div', { class: 'row' },
        h('select', { class: 'field', onchange: e => commit({ type: 'updateGraphic', clipId: clip.id, component: e.target.value }, 'Componente trocado') },
          Object.values(lib.COMPONENTS).map(c => h('option', { value: c.id, selected: c.id === clip.component }, c.label)))))
    ]),
    section('graphic-theme', 'Cores e fonte', [
      ...[['accent', 'Acento'], ['accent2', 'Acento 2'], ['ink', 'Texto'], ['panel', 'Painel']].map(([k, l]) => h('div', { class: 'ctl2' }, h('label', {}, l), h('div', { class: 'row' },
        h('input', { type: 'color', value: /^#[0-9a-f]{6}$/i.test(theme[k] || lib.DEFAULT_THEME[k] || '') ? (theme[k] || lib.DEFAULT_THEME[k]) : '#ffffff', onchange: e => commit({ type: 'updateGraphic', clipId: clip.id, theme: { [k]: e.target.value } }, 'Cor do componente') })))),
      h('div', { class: 'ctl2' }, h('label', {}, 'Fonte'), h('div', { class: 'row' },
        h('select', { class: 'field', onchange: e => commit({ type: 'updateGraphic', clipId: clip.id, theme: { fontDisplay: e.target.value } }, 'Fonte do componente') },
          ['Inter', 'EB Garamond', 'JetBrains Mono'].map(f => h('option', { value: f, selected: (theme.fontDisplay || lib.DEFAULT_THEME.fontDisplay) === f }, f)))))
    ], { open: false })
  ];
}

/* ------------------------------------------------------------------ painel de produção (diretor) */

async function loadStyles() {
  try { ui.styles = (await api(`/projects/${state.projectId}/director/style_list_profiles`, { method: 'POST', json: {} })).profiles || []; }
  catch { ui.styles = []; }
  document.dispatchEvent(new CustomEvent('cs-director-render'));
}

async function loadEvidence() {
  ui.busy = true;
  document.dispatchEvent(new CustomEvent('cs-director-render'));
  try { ui.evidence = await api(`/projects/${state.projectId}/director/review_get_evidence`, { method: 'POST', json: { transcriptLimit: 12 } }); ui.evidenceRev = ui.evidence.revision; }
  catch (err) { toast(err.message, true); }
  ui.busy = false;
  document.dispatchEvent(new CustomEvent('cs-director-render'));
}

/**
 * Bloco do Diretor para a aba de produção: direção do plano ativo, passagens A–E, perfil de estilo
 * (aplicável à timeline) e a evidência objetiva da revisão.
 */
export function directorPanel(production) {
  if (!state.projectId) return null;
  if (!ui.styles) { ui.styles = []; loadStyles(); }
  const plan = (production?.plans || []).find(p => p.active) || null;
  const dir = plan?.direction || null;
  const passes = production?.passes || [];
  const ev = ui.evidence && ui.evidenceRev === state.timeline?.revision ? ui.evidence : null;
  let chosen = dir?.styleProfile || ui.chosenStyle || 'youtube-dynamic';
  const applyStyle = async () => {
    try {
      const r = await api(`/projects/${state.projectId}/director/style_apply_profile`, { method: 'POST', json: { profileId: chosen } });
      toast(r.applied ? `Estilo "${r.profile.name}" aplicado (${r.operations} alteração(ões))` : r.note);
      const { reloadTimeline } = await import('./store.js');
      await reloadTimeline(true);
    } catch (err) { toast(err.message, true); }
  };
  const kv = (k, v) => (v ? [h('dt', {}, k), h('dd', {}, String(v))] : []);
  return h('div', { class: 'dir-panel' },
    h('div', { class: 'lib-head' }, h('b', {}, 'Direção')),
    dir
      ? h('dl', { class: 'dir-kv' }, ...kv('Estilo', (ui.styles || []).find(s => s.id === dir.styleProfile)?.name || dir.styleProfile), ...kv('Objetivo', dir.goal || plan.objective), ...kv('Público', dir.audience), ...kv('Ritmo', dir.pace))
      : h('div', { class: 'note' }, plan ? 'O plano ativo não define direção (estilo, público, objetivo).' : 'Nenhum plano criado ainda. Um agente MCP cria o plano com direção e estrutura.'),
    passes.length ? h('div', { class: 'dir-passes' }, passes.map(p => h('div', { class: `dir-pass${p.done ? ' done' : ''}`, title: p.at ? `Aplicada em ${new Date(p.at).toLocaleString('pt-BR')}` : 'Pendente' }, h('b', {}, p.id), p.label))) : null,
    h('div', { class: 'lib-head' }, h('b', {}, 'Perfil de estilo')),
    h('div', { class: 'row', style: { gap: '6px', marginBottom: '10px' } },
      h('select', { class: 'field', style: { flex: 1 }, onchange: e => { chosen = e.target.value; ui.chosenStyle = chosen; } },
        (ui.styles || []).map(s => h('option', { value: s.id, selected: s.id === chosen, title: s.description }, `${s.name}${s.source === 'workspace' ? ' (workspace)' : ''}`))),
      h('button', { class: 'btn sm', title: 'Restiliza legendas, componentes e cor da timeline atual', onclick: applyStyle }, 'Aplicar')),
    h('div', { class: 'lib-head' }, h('b', {}, 'Evidência da revisão'), h('button', { class: 'btn sm ghost', disabled: ui.busy, onclick: loadEvidence }, ui.busy ? 'Medindo…' : ev ? 'Atualizar' : 'Medir')),
    ev ? h('div', {},
      h('dl', { class: 'dir-kv' },
        ...kv('Cortes', ev.editorial?.cutCount),
        ...kv('Planos', ev.editorial ? `${ev.editorial.pacing.shots} · média ${ev.editorial.pacing.avgShot}s · maior ${ev.editorial.pacing.maxShot}s` : null),
        ...kv('Fala', ev.editorial ? `${ev.editorial.wordsPerMinute} palavras/min` : null),
        ...kv('Gráficos', ev.visual ? `${ev.visual.graphics.length} (${ev.visual.graphicsPerMinute}/min)` : null),
        ...kv('Legendas', ev.visual ? `${ev.visual.captions.count}${ev.visual.captions.kinetic ? ` · ${ev.visual.captions.kinetic} palavra a palavra` : ''}` : null),
        ...kv('Voz', ev.audio?.voiceLufs != null ? `${ev.audio.voiceLufs} LUFS` : null),
        ...kv('Música', ev.audio?.music?.[0]?.dbUnderVoiceWhileSpeaking != null ? `${ev.audio.music[0].dbUnderVoiceWhileSpeaking} dB abaixo da voz (meta ${ev.audio.musicTargetDbUnderVoice})` : null),
        ...kv('Efeitos', ev.audio ? `${ev.audio.sfx.length} (${ev.audio.sfxPerMinute}/min)` : null)),
      ev.issues.length
        ? ev.issues.slice(0, 12).map(i => h('div', { class: `dir-issue ${i.severity}`, style: { cursor: i.timeRange ? 'pointer' : 'default' }, onclick: async () => { if (!i.timeRange) return; const { setPlayhead } = await import('./store.js'); setPlayhead(Array.isArray(i.timeRange) ? i.timeRange[0] : i.timeRange.start); } }, i.message))
        : h('div', { class: 'note' }, 'Nenhum desvio mensurável encontrado. A avaliação subjetiva continua sendo do editor/agente.'))
      : h('div', { class: 'note' }, 'Medições objetivas da timeline atual: cortes, ritmo, silêncios, repetições, densidade de gráficos e efeitos, música contra a voz.'));
}

export function onDirectorRender(fn) { document.addEventListener('cs-director-render', fn); }
