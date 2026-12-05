'use strict';
/**
 * Contrato de intenção criativa da produção (E2).
 *
 * Não é uma segunda fonte de verdade: é uma VISÃO montada do que já existe — o pedido do usuário
 * (run.goal), o plano do vídeo (run.plan.video), as preferências editoriais, o brief de gênero, os
 * trechos protegidos, as decisões aprovadas e os pedidos de ajuste — mais poucos itens guardados em
 * run.contract (postura sonora, critérios mensuráveis, interpretações do agente).
 *
 * Separação:
 *   hard        restrições do usuário (preferências, proteções, itens ancorados em palavras do usuário)
 *   preferences gostos do usuário que orientam sem bloquear (intensidade, ritmo, estilo, gênero)
 *   open        o que o pedido deixa em aberto e a interpretação do agente (marcada como tal)
 *   approved    o que o usuário já aprovou (decisões, pedidos aceitos)
 *   criteria    critérios de satisfação mensuráveis, checados por fidelity() antes da entrega
 *
 * Um agente só cria um item "hard" citando as palavras do usuário (quote presente no pedido ou numa
 * instrução registrada). O que não dá para medir aparece como "unknown": julgamento do modelo ou humano.
 */
const { timelineEngine } = require('../timeline/timeline-engine');

const r2 = v => Math.round((Number(v) || 0) * 100) / 100;
const str = (v, n) => v === undefined || v === null ? null : String(v).trim().slice(0, n) || null;
const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status }); };
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const KINDS = ['duration', 'shot-length', 'required-media', 'captions', 'format', 'sound', 'text'];
const MUSIC = ['none', 'source', 'bed', 'led'];
const SFX = ['none', 'accents', 'full'];

/** Postura sonora dita em texto livre (plano do vídeo); só padrões explícitos, nada inferido além disso. */
function soundFromText(text) {
  const t = fold(text);
  if (!t) return {};
  const out = {};
  if (/\bsem (efeitos?|sfx)\b|\bnenhum efeito\b/.test(t)) out.sfx = 'none';
  if (/\bsem (musica|trilha)\b/.test(t)) out.music = 'none';
  else if (/\b(som|audio|trilha|musica) (do|da) (proprio |propria )?(jogo|gravacao|material|video original)\b|\bsom original\b/.test(t)) out.music = 'source';
  return out;
}
/** "planos de 3–6 s" / "cortes a cada ~3 s" → faixa de duração de plano. */
function shotBandFromText(text) {
  const t = String(text || '').replace(/,/g, '.');
  let m = t.match(/planos?\s+de\s+(\d+(?:\.\d+)?)\s*(?:–|-|a|até)\s*(\d+(?:\.\d+)?)\s*s/i);
  if (m) return { min: +m[1], max: +m[2] };
  m = t.match(/cortes?\s+a\s+cada\s+~?\s*(\d+(?:\.\d+)?)\s*s/i);
  if (m) return { min: +m[1] * 0.5, max: +m[1] * 1.8 };
  return null;
}

/** Planos aproximados pelas bordas dos clipes de vídeo (v1 + faixas de vídeo acima). */
/** Clipes (dos ids dados) cuja remoção aconteceu numa revisão salva pelo usuário (mesmo critério de edição manual da retomada). */
function removedByUser(pid, ids) {
  const out = new Set(), want = new Set(ids);
  try {
    const hist = timelineEngine.getHistory(pid).slice(0, 80).reverse(); // ascendente, últimas 80
    let prev = null;
    for (const h of hist) {
      let clips; try { clips = new Set((timelineEngine.getRevisionSnapshot(pid, h.revision).timeline?.clips || []).map(c => c.id)); } catch { continue; }
      if (prev) for (const id of want) if (prev.has(id) && !clips.has(id)) { if (/desktop-user|web-ui|local|user/i.test(h.updatedBy || '')) out.add(id); else out.delete(id); }
      prev = clips;
    }
  } catch {}
  return out;
}

const SOUND_WORDS = { music: { none: 'sem música', source: 'só o som do material', bed: 'trilha de fundo', led: 'trilha conduz' }, sfx: { none: 'sem efeitos sonoros', light: 'poucos efeitos', rich: 'efeitos marcados' } };
const soundLabel = k => 'Som: ' + [k.music && (SOUND_WORDS.music[k.music] || k.music), k.sfx && (SOUND_WORDS.sfx[k.sfx] || k.sfx)].filter(Boolean).join(', ');

function shots(tl) {
  const video = new Set(tl.tracks.filter(t => t.type === 'video' && !t.hidden).map(t => t.id));
  const clips = tl.clips.filter(c => video.has(c.trackId) && !c.disabled && c.duration > 0.04);
  const edges = [...new Set([0, r2(tl.duration), ...clips.flatMap(c => [r2(c.start), r2(c.start + c.duration)])])].filter(t => t >= 0 && t <= tl.duration + 0.01).sort((a, b) => a - b);
  const out = []; let last = edges[0] ?? 0;
  for (const e of edges.slice(1)) if (e - last >= 0.12) { out.push(r2(e - last)); last = e; }
  return out;
}

const creativeContract = {
  KINDS, MUSIC, SFX,
  production(pid) { const ap = require('../production/autonomous-production').autonomousProduction; try { return ap.get(pid); } catch { return null; } },

  /** Postura sonora vigente (contrato explícito > plano em texto). null quando nada foi dito. */
  soundPosture(pid, run = this.production(pid)) {
    if (!run) return null;
    const explicit = run.contract?.sound || {};
    const fromPlan = soundFromText([run.plan?.video?.soundIdentity, run.goal?.instruction].filter(Boolean).join(' · '));
    const music = explicit.music || fromPlan.music, sfx = explicit.sfx || fromPlan.sfx;
    if (!music && !sfx) return null;
    return { music: music || null, sfx: sfx || null, source: explicit.music || explicit.sfx ? 'contrato da produção' : 'plano do vídeo (soundIdentity)' };
  },

  /** Monta a visão completa a partir das fontes existentes. */
  build(pid, run = this.production(pid)) {
    if (!run) fail('PRODUCTION_NOT_FOUND', 'Contrato existe dentro de uma produção (creative_production action=start)', 404);
    const tl = timelineEngine.getTimeline(pid);
    let prefs = null; try { prefs = require('./editorial-preferences').editorialPreferences.digest(pid); } catch {}
    let brief = null; try { brief = require('./edit-genres').editBrief.profile(pid); } catch {}
    let requests = []; try { requests = require('./creative-direction').creativeDirection.requests(pid).requests.filter(r => Date.parse(r.at) >= Date.parse(run.createdAt)); } catch {}
    const c = run.contract || {};
    const hard = [], preferences = [], open = [], approved = [];
    if (prefs?.captions === 'none') hard.push({ id: 'pref-captions-none', text: 'Sem legendas', source: 'editorial_preferences' });
    if (prefs?.captions === 'full') hard.push({ id: 'pref-captions-full', text: 'Legendas completas da fala', source: 'editorial_preferences' });
    for (const [i, r] of (prefs?.restrictions || []).entries()) hard.push({ id: `pref-restriction-${i + 1}`, text: r, source: 'editorial_preferences' });
    for (const r of prefs?.required || []) hard.push({ id: `pref-required-${fold(r.mediaName).replace(/ /g, '-')}`, text: `Usar ${r.mediaName}`, source: 'editorial_preferences' });
    for (const p of require('../timeline/range-protection').active(tl)) hard.push({ id: `protected-${p.id}`, text: `Manter ${p.start.toFixed(1)}–${p.end.toFixed(1)} s como está${p.note ? ` (${p.note})` : ''}`, source: 'trecho protegido pelo usuário' });
    for (const k of c.criteria || []) if (k.hard) hard.push({ id: k.id, text: k.label, source: k.quote ? `palavras do usuário: "${k.quote}"` : 'usuário', criterion: k.id });
    if (prefs?.intensity) preferences.push({ id: 'pref-intensity', text: `Intensidade ${prefs.intensity}`, source: 'editorial_preferences' });
    for (const k of ['pace', 'style', 'textPolicy']) if (prefs?.[k]) preferences.push({ id: `pref-${k}`, text: prefs[k], source: 'editorial_preferences' });
    if (brief) preferences.push({ id: 'edit-brief', text: `${brief.label} · nível ${brief.levelLabel}`, source: 'edit_brief' });
    open.push({ id: 'goal', text: run.goal.instruction, source: 'pedido do usuário' });
    const v = run.plan?.video;
    if (v) for (const k of ['objective', 'narrative', 'globalRhythm', 'soundIdentity', 'artLanguage']) if (v[k]) open.push({ id: `plan-${k}`, text: String(v[k]).slice(0, 400), source: 'interpretação do agente (plano do vídeo)' });
    for (const [i, t] of (c.interpretations || []).entries()) open.push({ id: `interp-${i + 1}`, text: t, source: 'interpretação do agente' });
    for (const d of run.decisions.filter(x => x.review === 'approved-by-user')) approved.push({ id: d.id, text: d.narrativeGoal || d.technique?.approach || d.id, source: 'decisão aprovada pelo usuário' });
    for (const r of requests.filter(x => x.status === 'accepted')) approved.push({ id: r.id, text: `${r.instruction} (${r.start.toFixed(1)}–${r.end.toFixed(1)} s)`, source: r.preserve ? 'pedido "não mexa"' : 'ajuste aceito pelo usuário' });
    return { revision: c.revision || 0, hard, preferences, open, approved, criteria: this.criteria(pid, run, { prefs, tl }), sound: this.soundPosture(pid, run), notes: c.notes || null };
  },

  /** Critérios mensuráveis: explícitos do contrato + derivados das fontes (cada um com a origem). */
  criteria(pid, run, { prefs, tl } = {}) {
    prefs ||= (() => { try { return require('./editorial-preferences').editorialPreferences.digest(pid); } catch { return null; } })();
    const explicit = run.contract?.criteria || [], has = kind => explicit.some(k => k.kind === kind);
    const out = [...explicit];
    const target = run.plan?.video?.durationTarget || run.goal?.durationTarget;
    if (target && !has('duration')) out.push({ id: 'duration', kind: 'duration', label: `Duração ~${target} s`, target: +target, tolerance: Math.max(5, target * 0.15), source: run.goal?.durationTarget ? 'pedido do usuário' : 'plano do vídeo' });
    const band = shotBandFromText(run.plan?.video?.globalRhythm);
    if (band && !has('shot-length')) out.push({ id: 'shot-length', kind: 'shot-length', label: `Planos de ${band.min}–${band.max} s`, min: band.min, max: band.max, source: 'plano do vídeo (globalRhythm)' });
    if (prefs?.captions === 'none' || prefs?.captions === 'full') out.push({ id: `captions-${prefs.captions}`, kind: 'captions', label: prefs.captions === 'none' ? 'Sem legendas' : 'Legendas completas', mode: prefs.captions, hard: true, source: 'editorial_preferences' });
    for (const r of prefs?.required || []) out.push({ id: `required-${fold(r.mediaName).replace(/ /g, '-')}`, kind: 'required-media', label: `Usa ${r.mediaName}`, mediaName: r.mediaName, hard: true, source: 'editorial_preferences' });
    const fmt = run.contract?.format || null;
    if (fmt && !has('format')) out.push({ id: 'format', kind: 'format', label: `Formato ${fmt}`, target: fmt, source: 'contrato' });
    const sound = this.soundPosture(pid, run);
    if (sound && !has('sound')) out.push({ id: 'sound', kind: 'sound', label: soundLabel(sound), music: sound.music, sfx: sound.sfx, source: sound.source });
    return out;
  },

  /** Usuário (UI) ou agente ajusta o contrato. Agente: item hard só com quote das palavras do usuário. */
  set(pid, input = {}, actor = {}) {
    const ap = require('../production/autonomous-production').autonomousProduction;
    const run = ap.get(pid, input.runId);
    const c = { revision: 0, criteria: [], interpretations: [], ...(run.contract || {}) };
    const userWords = fold([run.goal.instruction, input.userInstruction].filter(Boolean).join(' '));
    if (input.sound) {
      const s = { ...(c.sound || {}) };
      if (input.sound.music !== undefined) { if (input.sound.music !== null && !MUSIC.includes(input.sound.music)) fail('INVALID_CONTRACT', `sound.music: ${MUSIC.join(' | ')}`); s.music = input.sound.music || undefined; }
      if (input.sound.sfx !== undefined) { if (input.sound.sfx !== null && !SFX.includes(input.sound.sfx)) fail('INVALID_CONTRACT', `sound.sfx: ${SFX.join(' | ')}`); s.sfx = input.sound.sfx || undefined; }
      c.sound = s;
    }
    if (input.format !== undefined) c.format = str(input.format, 20);
    for (const raw of input.criteria || []) {
      if (!KINDS.includes(raw.kind)) fail('INVALID_CONTRACT', `criteria.kind: ${KINDS.join(' | ')}`);
      const id = String(raw.id || `${raw.kind}-${c.criteria.length + 1}`).replace(/[^\w-]/g, '').slice(0, 64);
      const k = { id, kind: raw.kind, label: str(raw.label, 200) || raw.kind, hard: raw.hard === true, quote: str(raw.quote, 300), source: actor.agent ? 'agente' : 'usuário' };
      if (k.hard && actor.agent) {
        if (!k.quote) fail('HARD_NEEDS_USER_WORDS', 'Restrição dura exige quote: as palavras do usuário que a pedem (presentes no pedido ou em userInstruction).');
        if (!userWords.includes(fold(k.quote))) fail('HARD_NEEDS_USER_WORDS', `"${k.quote}" não está nas palavras do usuário; registre como critério comum (hard:false) ou como interpretação.`);
      }
      for (const f of ['target', 'tolerance', 'min', 'max']) if (Number.isFinite(Number(raw[f]))) k[f] = Number(raw[f]);
      if (raw.mediaName) k.mediaName = str(raw.mediaName, 200);
      if (raw.mode) k.mode = str(raw.mode, 20);
      if (raw.music) k.music = raw.music; if (raw.sfx) k.sfx = raw.sfx;
      if (typeof raw.target === 'string') k.target = str(raw.target, 40);
      c.criteria = [...c.criteria.filter(x => x.id !== id), k];
    }
    if (Array.isArray(input.removeCriteria)) {
      for (const id of input.removeCriteria) { const k = c.criteria.find(x => x.id === id); if (k?.hard && actor.agent) fail('USER_DECISION_REQUIRED', `${id} é restrição do usuário; só ele remove`); }
      c.criteria = c.criteria.filter(x => !input.removeCriteria.includes(x.id));
    }
    if (Array.isArray(input.interpretations)) c.interpretations = input.interpretations.map(x => str(x, 400)).filter(Boolean).slice(0, 20);
    if (input.notes !== undefined) c.notes = str(input.notes, 1500);
    c.revision = (c.revision || 0) + 1; c.updatedAt = new Date().toISOString(); c.by = actor.clientName || (actor.agent ? 'agent' : 'user');
    run.contract = c;
    ap.save(run, { by: c.by, change: `contrato r${c.revision}` });
    return { contract: this.build(pid, run), fidelity: this.fidelity(pid, run) };
  },

  /** Mede a timeline contra os critérios. pass | warn | fail | unknown, com o valor medido. */
  fidelity(pid, run = this.production(pid)) {
    if (!run) fail('PRODUCTION_NOT_FOUND', 'Sem produção', 404);
    const tl = timelineEngine.getTimeline(pid);
    const tracks = new Map(tl.tracks.map(t => [t.id, t]));
    const live = tl.clips.filter(c => !c.disabled && !tracks.get(c.trackId)?.muted);
    const checks = [];
    for (const k of this.criteria(pid, run, { tl })) {
      const ck = { id: k.id, kind: k.kind, label: k.label, hard: Boolean(k.hard), source: k.source };
      if (k.kind === 'duration') {
        const tol = k.tolerance ?? Math.max(5, k.target * 0.15), off = r2(tl.duration - k.target);
        Object.assign(ck, { target: k.target, measured: r2(tl.duration), status: Math.abs(off) <= tol ? 'pass' : Math.abs(off) <= tol * 2 ? 'warn' : 'fail', detail: `${r2(tl.duration)} s para ~${k.target} s (tolerância ±${r2(tol)} s)` });
      } else if (k.kind === 'shot-length') {
        const s = shots(tl).sort((a, b) => a - b), med = s.length ? s[Math.floor(s.length / 2)] : 0;
        const outside = s.filter(x => x < k.min * 0.75 || x > k.max * 1.35).length;
        const share = s.length ? outside / s.length : 0;
        Object.assign(ck, { target: [k.min, k.max], measured: { shots: s.length, median: r2(med), outsideShare: r2(share) }, status: !s.length ? 'unknown' : med >= k.min * 0.8 && med <= k.max * 1.25 && share <= 0.35 ? 'pass' : share <= 0.5 ? 'warn' : 'fail', detail: `${s.length} plano(s), mediana ${r2(med)} s; ${Math.round(share * 100)}% fora de ${k.min}–${k.max} s (bordas de clipe)` });
      } else if (k.kind === 'captions') {
        const caps = live.filter(c => c.type === 'caption' || c.type === 'captions' || tracks.get(c.trackId)?.type === 'caption');
        const ok = k.mode === 'none' ? !caps.length : caps.length > 0;
        Object.assign(ck, { measured: caps.length, status: ok ? 'pass' : 'fail', detail: `${caps.length} clipe(s) de legenda` });
      } else if (k.kind === 'required-media') {
        const used = live.some(c => c.mediaName === k.mediaName);
        Object.assign(ck, { measured: used, status: used ? 'pass' : 'fail', detail: used ? 'na timeline' : `${k.mediaName} não está na timeline` });
      } else if (k.kind === 'format') {
        const fmt = tl.settings?.aspectRatio || (tl.settings?.width && tl.settings?.height ? `${tl.settings.width}:${tl.settings.height}` : null);
        Object.assign(ck, { target: k.target, measured: fmt, status: !fmt ? 'unknown' : fold(fmt) === fold(k.target) ? 'pass' : 'fail', detail: `projeto ${fmt || '?'}` });
      } else if (k.kind === 'sound') {
        const isAudio = c => tracks.get(c.trackId)?.type === 'audio';
        const sfx = live.filter(c => isAudio(c) && (tracks.get(c.trackId)?.role === 'sfx' || /^a3/.test(c.trackId)));
        const music = live.filter(c => isAudio(c) && (tracks.get(c.trackId)?.role === 'music' || c.trackId === 'a2'));
        const bad = [];
        if (k.sfx === 'none' && sfx.length) bad.push(`${sfx.length} efeito(s) sonoro(s)`);
        if ((k.music === 'none' || k.music === 'source') && music.length) bad.push(`${music.length} clipe(s) de trilha adicionada`);
        if ((k.music === 'bed' || k.music === 'led') && !music.length) bad.push('sem trilha');
        Object.assign(ck, { measured: { sfx: sfx.length, music: music.length }, status: bad.length ? 'fail' : 'pass', detail: bad.length ? bad.join('; ') : 'postura sonora respeitada' });
      } else {
        Object.assign(ck, { status: 'unknown', detail: 'não mensurável: julgamento do modelo (creative_direction assess) ou humano' });
      }
      checks.push(ck);
    }
    for (const d of run.decisions.filter(x => x.review === 'approved-by-user')) {
      const ids = new Set(tl.clips.map(c => c.id)), lost = (d.artifacts?.clipIds || []).filter(id => !ids.has(id));
      // o que o próprio usuário removeu à mão é a vontade dele (edição manual respeitada), não violação do agente
      const byUser = lost.length ? removedByUser(pid, lost) : new Set(), agentLost = lost.filter(id => !byUser.has(id));
      checks.push({ id: `approved-${d.id}`, kind: 'approved', label: `Decisão aprovada ${d.id}`, hard: agentLost.length > 0, source: 'usuário',
        status: agentLost.length ? 'fail' : lost.length ? 'warn' : 'pass',
        detail: agentLost.length ? `perdeu ${agentLost.join(', ')}` : lost.length ? `você removeu ${lost.join(', ')} à mão (respeitado)` : 'intacta' });
    }
    const hardFail = checks.filter(c => c.hard && c.status === 'fail');
    const soft = checks.filter(c => !c.hard && ['fail', 'warn'].includes(c.status));
    return {
      at: new Date().toISOString(), revision: tl.revision, verdict: hardFail.length ? 'fail' : soft.length ? 'attention' : 'pass',
      checks, hardFailures: hardFail.map(c => c.id), attention: soft.map(c => c.id),
      notMeasured: ['se a peça cumpre o objetivo e a narrativa do pedido', 'qualidade visual e sonora', 'aprovação humana'],
      note: 'Fidelidade mede o que dá para medir contra o pedido; o resto é julgamento (modelo com evidência ou pessoa).'
    };
  }
};

module.exports = { creativeContract, soundFromText, shotBandFromText, shots };
