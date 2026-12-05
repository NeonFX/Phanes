'use strict';

/**
 * Direção visual orientada por referência.
 *
 * O agente externo decide o que cada trecho da fala deve mostrar. Este módulo NÃO escolhe
 * cenas: ele (1) expõe perfis editoriais reutilizáveis extraídos de referências reais,
 * (2) converte layouts verticais nomeados (presenter, punch-in, split-top...) em transforms
 * exatos da timeline canônica (escala/posição/recorte) preservando o rosto, e (3) audita o
 * plano compilado contra o perfil ativo: ritmo de planos, ausência do apresentador,
 * repetição de modos/metáforas, títulos que só repetem a narração, âncoras na fala.
 * As constatações são avisos para o agente; nada é reescrito sozinho.
 */
const fs = require('node:fs');
const path = require('node:path');

const PROFILE_DIR = path.join(__dirname, '../../assets/creative-direction');
const LAYOUTS = ['presenter', 'punch-in', 'split-top', 'split-bottom', 'full-visual'];
const MODES = ['presenter', 'real-broll', 'screen-demo', 'explainer-2d', 'explainer-3d', 'diagram', 'card', 'combo', 'background'];
const r3 = v => Math.round(v * 1000) / 1000;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

function builtinProfiles() {
  if (!fs.existsSync(PROFILE_DIR)) return [];
  return fs.readdirSync(PROFILE_DIR).filter(f => f.endsWith('.json')).map(f => JSON.parse(fs.readFileSync(path.join(PROFILE_DIR, f), 'utf8')));
}

/** Perfis built-in + perfis salvos pelo agente a partir de referências do projeto. */
function listProfiles(projectId) {
  const out = builtinProfiles().map(p => ({ ...p, source: 'builtin' }));
  if (projectId) {
    try {
      const { referenceDirection } = require('./reference-direction');
      for (const r of referenceDirection.list(projectId).profiles || []) {
        const d = r.direction && typeof r.direction === 'object' ? r.direction : {};
        out.push({ id: r.id, name: r.name, source: 'project-reference', mediaName: r.mediaName, measured: r.measured || null, rhythm: { ...(builtinProfiles()[0]?.rhythm || {}), ...(r.measured?.rhythm || {}), ...(d.rhythm || {}) }, decisionRules: d.decisionRules || [], layouts: d.layouts, captions: d.captions, motion: d.motion, observations: r.observations?.length || 0 });
      }
    } catch { /* projeto sem referências */ }
  }
  return out;
}
function getProfile(projectId, id) { return listProfiles(projectId).find(p => p.id === id) || null; }

/**
 * Converte um layout em transform da timeline para uma mídia de dimensões (mw, mh) num quadro W×H.
 * focus = ponto de interesse normalizado na mídia (rosto, objeto); o recorte mantém o foco no
 * centro óptico da região e nunca deixa a região descoberta.
 */
function layoutFraming(layout, { mw, mh, W, H, focus, region, zoom, role = 'subject' } = {}) {
  const type = typeof layout === 'string' ? layout : layout?.type;
  if (!LAYOUTS.includes(type) || !mw || !mh) return null;
  const f = { x: clamp(focus?.x ?? 0.5, 0, 1), y: clamp(focus?.y ?? (type === 'full-visual' ? 0.5 : 0.36), 0, 1) };
  const seam = clamp(layout?.seam ?? 0.5, 0.3, 0.7);
  const R = region || {
    presenter: { x: 0, y: 0, w: W, h: H },
    'punch-in': { x: 0, y: 0, w: W, h: H },
    'full-visual': { x: 0, y: 0, w: W, h: H },
    // split-top: the VISUAL owns the top region, the subject (speaker) the bottom one.
    'split-top': role === 'visual' ? { x: 0, y: 0, w: W, h: H * seam } : { x: 0, y: H * seam, w: W, h: H * (1 - seam) },
    'split-bottom': role === 'visual' ? { x: 0, y: H * seam, w: W, h: H * (1 - seam) } : { x: 0, y: 0, w: W, h: H * seam }
  }[type];
  // Base: cover do quadro inteiro (o compositor desenha o box centrado em (W/2+x, H/2+y)).
  const k0 = Math.max(W / mw, H / mh), bw0 = mw * k0, bh0 = mh * k0;
  const z = clamp(zoom ?? layout?.zoom ?? (type === 'punch-in' ? 1.38 : 1), 1, 3);
  const scale = Math.max(R.w / bw0, R.h / bh0) * z;
  const bw = bw0 * scale, bh = bh0 * scale;
  // foco no centro da região, mas o box sempre cobre a região (sem bordas vazias)
  const targetCx = R.x + R.w / 2, targetCy = R.y + R.h * (type === 'presenter' || type === 'punch-in' ? 0.42 : 0.46);
  let left = targetCx - f.x * bw, top = targetCy - f.y * bh;
  left = clamp(left, R.x + R.w - bw, R.x); top = clamp(top, R.y + R.h - bh, R.y);
  const t = { fit: 'cover', scale: r3(scale), x: r3(left + bw / 2 - W / 2), y: r3(top + bh / 2 - H / 2) };
  // recorte do que excede a região (o compositor recorta no próprio lugar)
  const crop = { cropLeft: (R.x - left) / bw, cropRight: (left + bw - (R.x + R.w)) / bw, cropTop: (R.y - top) / bh, cropBottom: (top + bh - (R.y + R.h)) / bh };
  for (const [kk, v] of Object.entries(crop)) if (v > 0.0005) t[kk] = r3(clamp(v, 0, 0.9));
  return t;
}

function normLayout(v) {
  if (!v) return undefined;
  const src = typeof v === 'string' ? { type: v } : v;
  if (!LAYOUTS.includes(src.type)) return undefined;
  const out = { type: src.type };
  if (src.focus && typeof src.focus === 'object') out.focus = { x: clamp(+src.focus.x || 0.5, 0, 1), y: clamp(+src.focus.y || 0.4, 0, 1) };
  if (Number.isFinite(+src.zoom)) out.zoom = clamp(+src.zoom, 1, 3);
  if (Number.isFinite(+src.seam)) out.seam = clamp(+src.seam, 0.3, 0.7);
  return out;
}
const normMode = m => (MODES.includes(m) ? m : undefined);

const tokens = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(w => w.length > 2);

/**
 * Auditoria do plano compilado contra o perfil.
 * shots = sequência do que está NO TOPO da imagem (composições > B-roll > principal).
 */
function review(c, plan, profile, { spokenText = () => '' } = {}) {
  const findings = [];
  const add = (severity, code, message, where, extra = {}) => findings.push({ severity, code, message, where, ...extra });
  const fps = c.fps, T = f => r3(f / fps);
  const rh = profile.rhythm || {};
  const presenter = plan.direction?.presenter !== false;
  const layers = [
    ...c.compClips.map(x => ({ ...x, z: 3, mode: x.mode || 'explainer-3d', hold: x.hold, id: x.clipId, src: x.compositionId })),
    ...c.broll.map(x => ({ ...x, z: 2, mode: x.mode || 'real-broll', id: x.clipId, src: x.mediaName })),
    ...c.main.map(x => ({ ...x, z: 1, mode: x.mode || (presenter ? (x.layout?.type === 'punch-in' ? 'presenter' : 'presenter') : 'background'), id: x.clipId, src: x.mediaName }))
  ];
  const cuts = new Set([0, c.totalF]);
  for (const l of layers) { cuts.add(l.startF); cuts.add(l.startF + l.durF); }
  const pts = [...cuts].filter(f => f >= 0 && f <= c.totalF).sort((a, b) => a - b);
  const shots = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1]; if (b <= a) continue;
    // A split-top layer only covers part of the frame: the presenter below stays visible.
    const top = layers.filter(l => l.startF <= a && l.startF + l.durF >= b).sort((x, y) => y.z - x.z)[0];
    const key = top ? `${top.id}` : 'empty';
    const sharesFrame = top && (top.layout?.type === 'split-top' || top.layout?.type === 'split-bottom' || top.mode === 'combo');
    const last = shots[shots.length - 1];
    if (last && last.key === key) last.endF = b;
    else shots.push({ key, startF: a, endF: b, mode: top?.mode || 'empty', layout: top?.layout?.type || null, src: top?.src || null, hold: Boolean(top?.hold), presenterVisible: Boolean(top && (top.mode === 'presenter' || sharesFrame)) });
  }
  const out = shots.map(s => ({ start: T(s.startF), end: T(s.endF), seconds: T(s.endF - s.startF), mode: s.mode, layout: s.layout, source: s.src, hold: s.hold || undefined }));
  if (!out.length) return { profileId: profile.id, shots: out, findings, stats: null };

  const lens = out.filter(s => !s.hold).map(s => s.seconds);
  const mean = lens.reduce((a, b) => a + b, 0) / Math.max(1, lens.length);
  const sorted = lens.slice().sort((a, b) => a - b);
  const stats = { shots: out.length, mean: r3(mean), median: r3(sorted[sorted.length >> 1] || 0), max: r3(sorted[sorted.length - 1] || 0), modes: {} };
  for (const s of out) stats.modes[s.mode] = r3((stats.modes[s.mode] || 0) + s.seconds);

  if (rh.shotMean && mean > rh.shotMean[1] * 1.15) add('warning', 'DIRECTION_SLOW_RHYTHM', `Plano médio de ${r3(mean)}s; o perfil "${profile.name}" pede ${rh.shotMean[0]}–${rh.shotMean[1]}s. Divida trechos longos em ideias (um plano por ideia/item).`, 'direction');
  if (rh.shotMean && mean < rh.shotMean[0] * 0.7) add('info', 'DIRECTION_FRANTIC_RHYTHM', `Plano médio de ${r3(mean)}s, abaixo do perfil (${rh.shotMean[0]}s). Garanta que cada plano seja lido.`, 'direction');
  for (const s of out) if (!s.hold && rh.shotMax && s.seconds > rh.shotMax) add('warning', 'DIRECTION_SHOT_TOO_LONG', `Plano ${s.mode} de ${s.seconds}s (${s.start}–${s.end}s) excede ${rh.shotMax}s. Corte, mude o layout ou declare hold:true se for um plano-herói deliberado.`, `shot@${s.start}`);
  if (rh.firstCutMax && out[0].seconds > rh.firstCutMax && out.length > 1) add('info', 'DIRECTION_LATE_FIRST_CUT', `Primeiro corte em ${out[0].seconds}s; referências cortam na primeira palavra forte (≤ ${rh.firstCutMax}s).`, 'shot@0');
  for (let i = 2; i < out.length; i++) if (out[i].mode === out[i - 1].mode && out[i].mode === out[i - 2].mode && out[i].mode !== 'presenter') add('warning', 'DIRECTION_MODE_REPEATED', `Três planos seguidos de "${out[i].mode}" (${out[i - 2].start}–${out[i].end}s). Alterne a representação conforme o sentido da fala.`, `shot@${out[i].start}`);
  // mesma composição usada em vários pontos sem ser callback declarado
  const compUse = {};
  for (const x of c.compClips) (compUse[x.compositionId] ||= []).push(x);
  for (const [id, uses] of Object.entries(compUse)) if (uses.length > 1 && !uses.some(u => u.callback)) add('info', 'DIRECTION_METAPHOR_REUSED', `A composição "${id}" aparece ${uses.length}×; marque callback:true se o retorno for intencional.`, `compositions.${id}`);
  if (presenter && rh.speakerMaxAbsence) {
    let gap = 0, gapStart = 0;
    for (const s of out) {
      if (s.presenterVisible) gap = 0; else { if (!gap) gapStart = s.start; gap += s.seconds; if (gap > rh.speakerMaxAbsence) { add('warning', 'DIRECTION_SPEAKER_ABSENT', `Apresentador fora de quadro por ${r3(gap)}s a partir de ${gapStart}s (perfil: ≤ ${rh.speakerMaxAbsence}s). Use split-top ou volte ao rosto.`, `shot@${gapStart}`); gap = -1e9; } }
    }
  }
  // títulos que só repetem a fala
  for (const t of c.titleClips || []) {
    const said = tokens(spokenText(t.startF, t.startF + t.durF));
    const words = tokens(t.text);
    if (words.length >= 4 && said.length) {
      const hit = words.filter(w => said.includes(w)).length / words.length;
      if (hit >= 0.75) add('warning', 'DIRECTION_TITLE_REPEATS_NARRATION', `O título "${String(t.text).slice(0, 60)}" repete ${Math.round(hit * 100)}% das palavras faladas no mesmo momento. Nomeie a ideia em 2–4 palavras.`, t.clipId);
    }
  }
  const unanchored = (plan.compositions || []).filter(x => !x.atWord && !Number.isFinite(x.offset) && !Number.isFinite(x.start));
  if (unanchored.length) add('info', 'DIRECTION_UNANCHORED_VISUAL', `${unanchored.length} composição(ões) sem âncora na fala (atWord/offset).`, 'compositions');
  if (!plan.direction?.callbacks && out.length > 6) add('info', 'DIRECTION_NO_CALLBACK', 'Nenhum callback declarado (direction.callbacks). As referências retornam à metáfora do gancho na resolução.', 'direction');
  return { profileId: profile.id, shots: out, stats, findings };
}

module.exports = { listProfiles, getProfile, layoutFraming, normLayout, normMode, review, LAYOUTS, MODES };
