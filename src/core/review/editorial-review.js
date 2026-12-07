'use strict';

/**
 * Revisor de Qualidade Criativa — avaliação EDITORIAL e visual, não só técnica.
 *
 * Mede cada cena narrativa em três camadas:
 *   1. Plano/geometria (narrative-scenes report): legibilidade (px mínimos), estouro de texto,
 *      escala/ocupação, densidade simultânea, estados e continuidade, ritmo de leitura.
 *   2. Significado: o texto da cena aparece na fala daquele trecho? duplica a fala literalmente?
 *      números estão na narração (sem dados inventados)? evidência é real?
 *      revelações acontecem quando a palavra é dita?
 *   3. Quadros reais: início/meio/fim de cada cena (render isolado) e a passagem base→cena→base
 *      no compositor da timeline (o mesmo do preview/export): vazio, poluição, evolução entre
 *      estados, salto abrupto, legendas por cima.
 * Mais: consistência de estilo (hash da direção de arte), cobertura/ritmo global, som × movimento,
 * e o QA técnico existente (adaptive-qa) como uma camada a mais.
 *
 * Nada é aprovado só por estar tecnicamente correto: sem aprovação visual registrada por cena
 * o veredito é `needs-visual-review`. autofix() corrige localmente o que é mecânico (rótulo
 * longo, conclusão apressada, flash de base, revelação fora da fala, deriva de estilo) e
 * reconstrói só as cenas afetadas, com limite de ciclos por cena e por projeto.
 */
const fs = require('node:fs');
const path = require('node:path');
const { timelineEngine } = require('../timeline/timeline-engine');
const { reviewEvidence } = require('./review-evidence');
const { artDirection } = require('../direction/art-direction');
const { editorialDirector: director } = require('../direction/editorial-director');

const r3 = v => Math.round(v * 1000) / 1000;
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const clean = s => fold(s).replace(/[^a-z0-9% ]+/g, ' ').replace(/\s+/g, ' ').trim();
const STOP = new Set('a o as os um uma de da do das dos em no na nos nas por para com e ou que se nao mais isso esse essa este esta ele ela voce ja so como quando mas entao the of and to in is it that for on with'.split(' '));
const stems = s => new Set(clean(s).split(' ').filter(w => w.length > 2 && !STOP.has(w)).map(w => w.slice(0, 4)));
const LIMITS = { cyclesPerScene: 2, reviewCycles: 3, readWps: 3.4, minOccupancy: 0.18, lateReveal: 0.8 };
const CRITERIA = ['comunica', 'hierarquia', 'legibilidade', 'escala', 'densidade', 'continuidade', 'estilo', 'transicoes', 'legendas', 'som-movimento', 'honestidade', 'ritmo'];

// FFmpeg do localizador (pelo nome, sem FFmpeg no PATH de quem compra, estas checagens sumiam em silêncio) e fora da thread principal
async function lumaStats(file) {
  try {
    const ff = require('../../integrations/tool-locator').getToolCapabilities().ffmpeg?.path || 'ffmpeg';
    const r = await require('../lib/off-thread-spawn').runTool(ff, ['-v', 'error', '-i', file, '-vf', 'scale=160:90,format=gray', '-f', 'rawvideo', '-']);
    if (r.status !== 0 || r.stdout.length > (1 << 20)) return null;
    const raw = r.stdout;
    let sum = 0, sq = 0, edges = 0;
    for (let i = 0; i < raw.length; i++) { sum += raw[i]; sq += raw[i] * raw[i]; if (i % 160 && Math.abs(raw[i] - raw[i - 1]) > 40) edges++; }
    const n = raw.length, mean = sum / n;
    return { mean: r3(mean), std: r3(Math.sqrt(Math.max(0, sq / n - mean * mean))), edges: r3(edges / n), raw };
  } catch { return null; }
}
const diff = (a, b) => { if (!a?.raw || !b?.raw || a.raw.length !== b.raw.length) return null; let d = 0; for (let i = 0; i < a.raw.length; i++) d += Math.abs(a.raw[i] - b.raw[i]); return r3(d / a.raw.length); };

async function review(pid, { sheet = true, technical = true, exportFile } = {}) {
  const plan = director.get(pid);
  const an = JSON.parse(fs.readFileSync(director.files(pid).analysis, 'utf8'));
  const art = artDirection.get(pid);
  const tl = timelineEngine.getTimeline(pid); tl.projectId = pid;
  const words = reviewEvidence.editedWords(tl);
  const spoken = clean(words.map(w => w.text).join(' '));
  const issues = [];
  const add = (severity, code, criterion, message, extra = {}) => issues.push({ severity, code, criterion, message, ...extra });
  const scenes = plan.scenes.filter(s => s.decision === 'scene');
  const trackIdx = id => tl.tracks.find(t => t.id === id)?.index ?? -1;

  for (const s of scenes) {
    const where = { sceneId: s.id, kind: s.kind, at: s.start };
    if (s.status === 'failed') { add('error', 'SCENE_FAILED', 'comunica', `Cena ${s.id} falhou ao renderizar: ${s.error}`, where); continue; }
    if (!s.report) { add('info', 'SCENE_NOT_BUILT', 'comunica', `Cena ${s.id} ainda não foi construída`, where); continue; }
    const R = s.report, c = s.content;
    if (R.firstMeaningfulAt > 1.2) add('warning', 'EARLY_EMPTY_SCENE', 'escala', `O conteúdo explicativo começa em ${R.firstMeaningfulAt}s; inspecione os primeiros quadros em vez de só o hero frame.`, { ...where, evidence: (s.frames || []).filter(f => f.t <= 1.2).map(f => f.file) });
    // o mapa de capítulos resume o vídeo inteiro: o apoio dos rótulos é a fala toda, não só o trecho
    const win = s.kind === 'roadmap' ? words : words.filter(w => w.start >= s.start - 0.3 && w.end <= s.end + 0.3);
    const winStems = stems(win.map(w => w.text).join(' '));
    // 1. significado: cada texto da cena precisa ter apoio na fala daquele trecho
    // callback (recap): itens retomados de uma cena anterior já foram ditos e lidos lá; não são texto novo
    // marcador de capítulo: só o item atual é texto novo; os demais já foram lidos no mapa
    const recalled = t => (Boolean(c.recap) && (c.items || []).some(i => i.label === t.text || i.sub === t.text)) || (s.kind === 'roadmap' && Boolean(c.current) && !t.id.startsWith(`chapter${c.current}-`));
    const texts = R.texts.filter(t => ['item', 'label', 'title', 'value', 'conclusion'].includes(t.role) && t.id !== 'eyebrow' && !/-title$/.test(t.id) && !/^\d+$/.test(t.text));
    const off = texts.filter(t => { const st = stems(t.text); return st.size && ![...st].some(k => winStems.has(k)); });
    if (texts.length && off.length === texts.length && s.kind !== 'evidence') add('error', 'SCENE_OFF_TOPIC', 'comunica', `Nada do texto da cena ${s.id} aparece na fala do trecho — a cena não acompanha o que está sendo dito.`, where);
    else for (const t of off) if (!recalled(t)) add('warning', 'ITEM_OFF_SPEECH', 'comunica', `"${t.text}" não tem apoio na fala deste trecho.`, { ...where, element: t.id });
    // 2. duplicação literal da fala
    for (const t of R.texts.filter(t => ['title', 'conclusion', 'item'].includes(t.role))) {
      const tw = clean(t.text).split(' ');
      if (tw.length >= 6 && spoken.includes(clean(t.text))) add('warning', 'TEXT_DUPLICATES_SPEECH', 'hierarquia', `"${t.text}" repete a fala palavra por palavra; condense (a cena deve resumir, não legendar).`, { ...where, element: t.id, fix: 'condense' });
    }
    // 3. legibilidade e leitura
    if (R.minTextPx < art.rules.minTextPx) add('error', 'TEXT_TOO_SMALL', 'legibilidade', `Texto de ${R.minTextPx}px (< ${art.rules.minTextPx}px) na cena ${s.id}.`, where);
    for (const o of R.textOverflow) add('error', 'TEXT_OVERFLOW', 'legibilidade', `"${o.text}" não cabe na caixa mesmo no tamanho mínimo.`, { ...where, element: o.element, fix: 'condense' });
    for (const t of R.texts.filter(t => ['item', 'label'].includes(t.role))) if (t.text.split(' ').length > art.rules.maxWordsPerLabel + 1) add('warning', 'LABEL_VERBOSE', 'hierarquia', `Rótulo longo (${t.text.split(' ').length} palavras): "${t.text}".`, { ...where, element: t.id, fix: 'condense' });
    const readWords = R.texts.filter(t => t.role !== 'source' && !recalled(t)).reduce((n, t) => n + t.text.split(' ').length, 0), readTime = Math.max(0.5, R.exitAt - (R.firstRevealAt ?? 0));
    if (readWords / readTime > LIMITS.readWps) add('warning', 'TEXT_READ_TIME', 'legibilidade', `${readWords} palavras em ${r3(readTime)} s (${r3(readWords / readTime)} p/s) — pouco tempo de leitura.`, where);
    // 4. escala e ocupação
    if (R.occupancy < LIMITS.minOccupancy && s.kind !== 'statement') add('warning', 'SCENE_UNDERFILLED', 'escala', `Composição ocupa ${Math.round(R.occupancy * 100)}% do quadro; elementos pequenos para tela cheia.`, where);
    if (R.outOfFrame.length) add('error', 'OUT_OF_FRAME', 'escala', `Elementos fora do quadro: ${R.outOfFrame.join(', ')}`, where);
    if (s.kind === 'evidence') { const m = s.report.texts && s.frames ? null : null; void m; }
    // 5. densidade
    if (R.maxVisible > (s.kind === 'roadmap' ? Math.max(13, art.rules.maxVisibleElements) : art.rules.maxVisibleElements)) add('warning', 'CLUTTER', 'densidade', `${R.maxVisible} blocos simultâneos (máx. ${art.rules.maxVisibleElements}).`, where);
    // 6. continuidade e estados
    if (R.states < 2 && s.duration > 5) add('warning', 'STATIC_SCENE', 'continuidade', `Cena de ${s.duration}s com um único estado — não evolui com a fala.`, where);
    if (R.lastRevealAt != null && R.exitAt - R.lastRevealAt < 1.0) add('warning', 'CONCLUSION_RUSHED', 'continuidade', `Último estado entra ${r3(R.exitAt - R.lastRevealAt)} s antes da saída: não dá tempo de ler.`, { ...where, fix: 'extend' });
    // 7. revelação × fala: o item aparece quando a palavra é dita
    for (const it of c.items || []) {
      const st = stems(it.label);
      const hit = win.find(w => st.has(clean(w.text).slice(0, 4)));
      if (hit && !c.recap) { const dt = r3(it.at - (hit.start - s.start)); if (Math.abs(dt) > LIMITS.lateReveal) add('warning', 'REVEAL_OFF_SPEECH', 'som-movimento', `"${it.label}" aparece ${dt > 0 ? 'depois' : 'antes'} (${dt} s) de ser dito.`, { ...where, fix: 'retime', item: it.label, to: r3(hit.start - s.start) }); }
    }
    // 8. estilo
    if (s.artHash && art && s.artHash !== art.hash) add('error', 'STYLE_DRIFT', 'estilo', `Cena ${s.id} foi construída com outra direção de arte (${s.artHash} ≠ ${art.hash}).`, { ...where, fix: 'rebuild' });
    // 9. honestidade: dados e evidência
    for (const it of (s.kind === 'data' ? c.items : [])) for (const n of String(it.value).match(/\d+/g) || []) {
      const said = an.sentences.some(x => (x.numbers || []).some(k => String(k.value) === n || String(k.of) === n));
      if (!said) add('error', 'INVENTED_DATA', 'honestidade', `O valor ${n} não foi dito na narração nem vem de uma medição registrada.`, where);
    }
    if (s.kind === 'evidence' && s.content.media?.synthetic) add('error', 'FICTIONAL_EVIDENCE', 'honestidade', 'Interface sintética usada como demonstração real.', where);
    // 10. quadros reais da cena
    const st = [];
    for (let i = 0; i < (s.frames || []).length; i += 4) st.push(...await Promise.all(s.frames.slice(i, i + 4).map(f => lumaStats(f.file))));
    if (st.length >= 3) {
      if (st.some((x, i) => s.frames[i].t >= .6 && x && x.std < 5)) add('warning', 'FRAME_EMPTY', 'escala', `Quadro quase vazio na cena ${s.id}.`, where);
      if (st.some(x => x && x.edges > 0.16)) add('warning', 'FRAME_BUSY', 'densidade', `Quadro com detalhe excessivo na cena ${s.id}.`, where);
      const evo = diff(st[Math.min(4, st.length - 2)], st[st.length - 2]);
      if (evo != null && evo < 1.2 && !['statement', 'evidence', 'data'].includes(s.kind)) add('warning', 'NO_EVOLUTION', 'continuidade', `Início e meio da cena ${s.id} quase iguais (Δ ${evo}): a composição não evolui.`, where);
      s._frameStats = st.map(x => x && { mean: x.mean, std: x.std, edges: x.edges }); s._evolution = evo;
    }
    // 11. legendas competindo com a cena
    const caps = tl.clips.filter(k => k.type === 'caption' && !k.disabled && k.start < s.end - 0.2 && k.start + k.duration > s.start + 0.2);
    const sceneClip = tl.clips.find(k => k.scene?.sceneId === s.id);
    if (sceneClip && caps.length) {
      const capTrack = caps[0].trackId;
      if (trackIdx(capTrack) < trackIdx(sceneClip.trackId)) add(  // índice menor = mais à frente
      'error', 'CAPTIONS_OVER_SCENE', 'legendas', `Legendas por cima da cena ${s.id}: disputam leitura com o texto da cena.`, { ...where, fix: 'hide-captions' });
    }
    // 12. som × movimento
    if (sceneClip) {
      const sfx = tl.clips.filter(k => k.sfx && !k.disabled && k.sfx.eventClipId === sceneClip.id);
      if (sfx.length > 3) add('warning', 'SFX_BUSY', 'som-movimento', `${sfx.length} efeitos sonoros numa cena; som pontual é mais profissional.`, where);
    }
  }
  // globais: transições/ritmo/cobertura
  const applied = scenes.filter(s => s.start != null).sort((a, b) => a.start - b.start);
  for (let i = 1; i < applied.length; i++) {
    const gap = r3(applied[i].start - applied[i - 1].end);
    if (gap > 0.02 && gap < 0.6) add('warning', 'FLASH_OF_BASE', 'transicoes', `${gap}s de plano base entre ${applied[i - 1].id} e ${applied[i].id}: vira um piscar. Una as cenas ou dê respiro.`, { sceneId: applied[i].id, at: applied[i].start, fix: 'join', prev: applied[i - 1].id });
    if (gap < -0.02) add('error', 'SCENES_OVERLAP', 'transicoes', `${applied[i - 1].id} e ${applied[i].id} se sobrepõem.`, { sceneId: applied[i].id });
  }
  for (const s of applied) {
    const sent = an.sentences.find(x => x.start < s.end - 0.05 && x.end > s.end + 1.2);
    if (sent) add('info', 'RETURN_MID_SENTENCE', 'transicoes', `${s.id} sai no meio de uma frase ("${sent.text.slice(0, 50)}…").`, { sceneId: s.id, at: s.end });
  }
  const total = an.total, coverage = applied.reduce((n, s) => n + s.duration, 0) / total;
  if (coverage > plan.coverageBudget + 0.05) add('warning', 'OVER_DIRECTED', 'ritmo', `Cenas cobrem ${Math.round(coverage * 100)}% do vídeo (orçamento ${Math.round(plan.coverageBudget * 100)}%).`);
  let cursor = 0, longest = 0;
  for (const s of applied) { longest = Math.max(longest, s.start - cursor); cursor = s.end; }
  longest = Math.max(longest, total - cursor);
  if (longest > 30) add('info', 'LONG_BASE_STRETCH', 'ritmo', `Trecho de ${r3(longest)} s sem apoio visual; confira se a fala sustenta.`);
  // QA técnico existente como camada adicional
  let tech = null;
  if (technical) {
    try {
      const { adaptiveQa } = require('./adaptive-qa');
      const q = await adaptiveQa.review(pid, { mode: plan.mode === 'motion' ? 'motion' : plan.mode, export: Boolean(exportFile), sheet: false });
      tech = q.summary;
      for (const i of (q.issues || []).filter(i => i.severity === 'error' || /SFX_SYNC|WORD_SYNC|AUDIO_ENDS|BLACK|FREEZE/.test(i.code))) add(i.severity, i.code, 'tecnico', i.message, { at: i.at });
    } catch (e) { tech = { error: e.code || e.message }; }
  }
  // folha: por cena, 3 quadros da cena + passagem base→cena→base no compositor da timeline
  let sheetFile = null;
  if (sheet && applied.length) {
    try {
      const { renderStill } = require('../export/frame-exporter');
      const { mediaIntelligenceService } = require('../vision/media-intelligence-service');
      const cells = [];
      for (const s of applied) {
        for (const f of s.frames || []) cells.push({ buffer: fs.readFileSync(f.file), label: `${s.id} ${s.kind} +${f.t}s` });
        if (tl.clips.some(k => k.scene?.sceneId === s.id)) for (const t of [s.start - 0.25, s.end + 0.3]) { if (t < 0 || t > tl.duration) continue; const st = await renderStill(pid, tl, t, { width: 640, format: 'jpeg' }); cells.push({ buffer: st.buffer, label: `${s.id} timeline ${r3(t)}s` }); }
      }
      const sh = await mediaIntelligenceService.sheetFromFiles(cells, art.height / art.width);
      sheetFile = path.join(path.dirname(director.files(pid).plan), 'editorial-review-sheet.jpg');
      fs.writeFileSync(sheetFile, sh.buffer);
    } catch (e) { sheetFile = null; add('info', 'SHEET_FAILED', 'tecnico', `Folha de revisão não gerada: ${e.message}`); }
  }
  // notas por critério (1 = sem problemas)
  const W = { error: 0.45, warning: 0.15, info: 0.03 };
  const scores = Object.fromEntries(CRITERIA.map(k => [k, r3(Math.max(0, 1 - issues.filter(i => i.criterion === k).reduce((n, i) => n + W[i.severity], 0)))]));
  const unapproved = applied.filter(s => !s.visualReview?.approved).map(s => s.id);
  const errors = issues.filter(i => i.severity === 'error').length, warnings = issues.filter(i => i.severity === 'warning').length;
  const verdict = errors ? 'blocked' : unapproved.length ? 'needs-visual-review' : warnings ? 'approved-with-notes' : 'approved';
  plan.reviews = (plan.reviews || 0) + 1;
  plan.lastReview = { at: new Date().toISOString(), verdict, errors, warnings, scores, sheet: sheetFile, cycle: plan.reviews };
  for (const s of plan.scenes) { if (s._frameStats) { s.frameStats = s._frameStats; s.evolution = s._evolution; } delete s._frameStats; delete s._evolution; }
  fs.writeFileSync(director.files(pid).plan, JSON.stringify(plan, null, 2));
  return {
    verdict, cycle: plan.reviews, maxCycles: LIMITS.reviewCycles, scores, coverage: r3(coverage), unapproved,
    summary: { scenes: applied.length, errors, warnings, info: issues.filter(i => i.severity === 'info').length, technical: tech },
    issues, sheet: sheetFile,
    note: verdict === 'approved' ? 'Critérios medidos e aprovação visual registrada em todas as cenas.' : verdict === 'needs-visual-review' ? 'Medições sem erro, mas aprovação técnica não basta: inspecione os quadros e aprove cena a cena.' : 'Corrija os problemas (autofix resolve os mecânicos) e revise de novo.'
  };
}

/** Correções locais e mecânicas; reconstrói só as cenas tocadas. Limite de ciclos por cena. */
async function autofix(pid, issues, { build = true } = {}) {
  const plan = director.get(pid);
  const touched = new Set(), done = [], refused = [];
  const byId = id => plan.scenes.find(s => s.id === id);
  for (const i of issues.filter(x => x.fix && x.sceneId)) {
    const s = byId(i.sceneId); if (!s) continue;
    if ((s.cycles || 0) >= LIMITS.cyclesPerScene) { refused.push({ sceneId: s.id, code: i.code, reason: `limite de ${LIMITS.cyclesPerScene} correções por cena` }); continue; }
    const c = s.content;
    if (i.fix === 'condense') {
      const shorten = t => director.condense(t, Math.max(3, Math.min(5, String(t).split(' ').length - 1)));
      const patchText = (obj, k) => { if (obj && obj[k] && (!i.element || true)) { const before = obj[k]; obj[k] = shorten(obj[k]); return before !== obj[k]; } return false; };
      let changed = false;
      for (const it of c.items || []) if (String(it.label).split(' ').length > 5 || i.code !== 'LABEL_VERBOSE') changed = patchText(it, 'label') || changed;
      if (c.sides) for (const k of ['before', 'after']) for (const it of c.sides[k].items) if (String(it.label).split(' ').length > 5) changed = patchText(it, 'label') || changed;
      if (c.conclusion?.text && String(c.conclusion.text).split(' ').length > 6) changed = patchText(c.conclusion, 'text') || changed;
      if (changed) { touched.add(s.id); done.push({ sceneId: s.id, code: i.code, fix: 'rótulos condensados' }); }
    } else if (i.fix === 'extend') {
      const next = plan.scenes.filter(x => x.decision === 'scene' && x.start > s.start).sort((a, b) => a.start - b.start)[0];
      const room = (next ? next.start : Infinity) - s.end;
      const add = Math.min(0.9, room - 0.05);
      if (add > 0.2) { s.end = r3(s.end + add); s.duration = r3(s.end - s.start); c.duration = s.duration; touched.add(s.id); done.push({ sceneId: s.id, code: i.code, fix: `+${r3(add)} s de leitura` }); }
      else refused.push({ sceneId: s.id, code: i.code, reason: 'sem espaço até a próxima cena' });
    } else if (i.fix === 'join') {
      const prev = byId(i.prev);
      if (prev) { prev.end = s.start; prev.duration = r3(prev.end - prev.start); prev.content.duration = prev.duration; touched.add(prev.id); done.push({ sceneId: prev.id, code: i.code, fix: `estendida até ${s.id}` }); }
    } else if (i.fix === 'retime') {
      const it = (c.items || []).find(x => x.label === i.item);
      if (it) { it.at = r3(Math.max(0.2, Math.min(s.duration - 1, i.to))); touched.add(s.id); done.push({ sceneId: s.id, code: i.code, fix: `"${it.label}" em ${it.at}s` }); }
    } else if (i.fix === 'rebuild') { touched.add(s.id); done.push({ sceneId: s.id, code: i.code, fix: 'reconstruir com a direção atual' }); }
    else if (i.fix === 'hide-captions') {
      // a cena em tela cheia carrega o texto: legendas daquele trecho saem (as demais ficam)
      const tl = timelineEngine.getTimeline(pid);
      const ops = tl.clips.filter(k => k.type === 'caption' && !k.disabled && k.start + k.duration / 2 > s.start && k.start + k.duration / 2 < s.end).map(k => ({ type: 'setClipProps', clipId: k.id, props: { disabled: true } }));
      if (ops.length) { timelineEngine.applyOperations(pid, ops, { client: 'editorial-review', summary: `Ocultar legendas sob ${s.id}` }); done.push({ sceneId: s.id, code: i.code, fix: `${ops.length} legenda(s) ocultas` }); }
    }
  }
  for (const id of touched) { const s = byId(id); s.cycles = (s.cycles || 0) + 1; s.status = 'planned'; s.by = 'reviewer'; delete s.visualReview; }
  plan.log.push({ at: new Date().toISOString(), by: 'reviewer', action: 'autofix', done, refused });
  fs.writeFileSync(director.files(pid).plan, JSON.stringify(plan, null, 2));
  const rebuilt = build && touched.size ? await director.build(pid, { sceneIds: [...touched] }) : null;
  return { done, refused, rebuilt: rebuilt?.scenes || [] };
}

// The same reviewer also inspects explicit workflow compositions. It collects
// evidence and proven constraints; it never invents a professional-quality score.
async function professional(pid, { run } = {}) {
  const { projectDir, creativeEngine } = require('../creative/creative-engine');
  const { qaService } = require('./qa-service');
  const { renderService } = require('../export/render-service');
  const { mediaIntelligenceService } = require('../vision/media-intelligence-service');
  const tl = timelineEngine.getTimeline(pid), issues = [], times = new Set([0, .2, .6, 1.2, Math.max(0, tl.duration - .2)]);
  const add = (severity, code, message, extra = {}) => issues.push({ severity, code, message, ...extra });
  const prefs = require('../direction/editorial-learning').editorialLearning.applicable(pid, { profileId: run.inputs.profileId, materialType: run.inputs.materialType });
  const emptyLimits = prefs.map(p => p.rules?.maxEmptyIntroSeconds).filter(Number.isFinite);
  const maxEmpty = emptyLimits.length ? Math.min(...emptyLimits) : 1.2;
  for (const s of run.results.build?.scenes || []) {
    const id = s.compositionId || `ed-${s.id}`, spec = creativeEngine.get(pid, id), R = spec.professionalReport || s.report;
    if (R?.firstMeaningfulAt > maxEmpty) add('warning', 'EARLY_EMPTY_SCENE', `Content starts at ${R.firstMeaningfulAt}s`, { sceneId: s.id });
    for (const t of R?.sampleTimes || [0, .2, .6, 1.2, s.duration / 2, s.duration - .1]) if (t >= 0 && t < s.duration) times.add((s.start || 0) + t);
    if (!spec.review?.approved || spec.review.sourceHash !== spec.sourceHash) add('error', 'VISUAL_REVIEW_MISSING', `Scene ${s.id} lacks current rendered evidence approval`, { sceneId: s.id });
  }
  for (const c of tl.clips.filter(c => c.trackId === 'v1')) {
    for (const dt of [-2 / tl.settings.fps, -1 / tl.settings.fps, 0, 1 / tl.settings.fps, 2 / tl.settings.fps]) times.add(c.start + dt);
  }
  const candidates = [...times].filter(t => Number.isFinite(t) && t >= 0 && t < tl.duration).sort((a, b) => a - b);
  // Preserve opening and scene state samples; evenly sample cut windows if the
  // rough cut contains many joins. The cap is a declared review limit.
  const selected = candidates.length <= 40 ? candidates : candidates.filter((_, i) => i < 4 || i % Math.ceil(candidates.length / 34) === 0).slice(0, 40);
  const evidenceDir = path.join(projectDir(pid).analysis, 'professional-workflows', `${run.id}-frames`); fs.mkdirSync(evidenceDir, { recursive: true });
  const frames = [];
  for (let i = 0; i < selected.length; i++) {
    const t = selected[i], still = await renderService.renderStill(pid, t, { width: 960, format: 'jpeg' });
    const file = path.join(evidenceDir, `frame-${String(i).padStart(3, '0')}.jpg`); fs.writeFileSync(file, still.buffer);
    frames.push({ time: t, file });
  }
  let sheet;
  if (frames.length) { const contact = await mediaIntelligenceService.sheetFromFiles(frames.map(f => ({ file: f.file, label: `${f.time.toFixed(3)}s` })), tl.settings.height / tl.settings.width); sheet = path.join(evidenceDir, 'review.jpg'); fs.writeFileSync(sheet, contact.buffer); }
  const technical = await qaService.analyzeProject(pid);
  for (const i of technical.issues || []) if (i.severity === 'error') issues.push(i);
  for (const r of run.results.assemble?.evidenceFraming || []) {
    const minText = Math.max(r.minOutputTextPx || 24, ...prefs.map(p => p.rules?.minUiTextPx).filter(Number.isFinite));
    if (r.outputTextPx < minText) add('error', 'SOFTWARE_TEXT_TOO_SMALL', `Estimated UI text ${r.outputTextPx}px < ${minText}px. Inspect source and reframe or recapture.`, { region: r.action });
  }
  return { kind: 'professional-editorial-review', revision: tl.revision, issues, frames, sheet, sampledFrames: frames.length, candidateFrames: candidates.length,
    verdict: issues.some(i => i.severity === 'error') ? 'changes-required' : 'needs-contextual-review',
    deterministic: 'Geometry, words, source maps and technical checks only', perceptive: 'Agent must inspect actual opening/state/cut frames and the encoded MP4; no automatic professional score', listening: 'not-inferred-from-signal-analysis', preferences: prefs.map(p => p.id) };
}
module.exports = { editorialReview: { review, autofix, professional, LIMITS, CRITERIA } };
