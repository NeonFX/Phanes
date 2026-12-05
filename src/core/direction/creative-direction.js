'use strict';
/**
 * Direção criativa (creative_direction): a camada onde o agente PENSA a edição antes e durante a
 * execução, e onde o usuário dirige o agente sem escrever especificação técnica.
 *
 * Não executa nada sozinha e não tem vocabulário fechado. Ela registra e conecta:
 *   - brief: sobre o que o vídeo é, mensagem, público, o que precisa ser mostrado, onde respirar,
 *     linguagem visual (tipografia, cor, movimento, enquadramento, ritmo, som) em texto livre;
 *   - beats: trechos da timeline com intenção narrativa, tratamento escolhido (qualquer coisa: ficar no
 *     rosto, punch-in, B-roll, evidência real, mundo autoral, silêncio...), relação fala/imagem, papel
 *     do áudio, material de origem, objetos que persistem, transições, critérios de revisão, estado,
 *     artefatos (clipes, composições, planos de mundo, revisões, versões) e observações;
 *   - necessidades de asset ainda ausentes (nunca inventar evidência);
 *   - pedidos do usuário por trecho ("deixa essa parte mais interessante") e versões (takes) de
 *     trechos para comparar, escolher e reverter.
 * As decisões são executadas pelas ferramentas existentes (timeline canônica, Creative Engine,
 * creative_world, sound design, legendas). O plano pode mudar a qualquer momento; mudar um beat
 * aprovado exige motivo, e trechos protegidos pelo usuário não são tocados.
 *
 * Análises do plano são MEDIÇÕES estruturais (cobertura, repetição de tratamento, trechos sem
 * intenção), não notas de qualidade.
 */
const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteJsonSync } = require('../lib/atomic-fs');
const { uid } = require('../lib/ids');
const { timelineEngine } = require('../timeline/timeline-engine');
const { projectDir, readJson, fail, sha, stable } = require('../creative/creative-engine');
const protection = require('../timeline/range-protection');
const intent = require('./editorial-intent');
const LOOP_VERDICTS = ['better', 'worse', 'same', 'inconclusive'];
const LOOP_CLOSE = ['criteria-met', 'budget', 'no-improvement', 'abandoned', 'superseded', 'user'];
const VERDICTS = ['keep', 'adjust', 'rebuild'];
// perguntas editoriais (respostas livres; o agente responde olhando o resultado)
const CRITERIA = ['communicates-intent', 'clear-visual-idea', 'treatment-fits', 'uses-frame', 'organized', 'distraction', 'rhythm', 'transition-purpose', 'tiring-repetition', 'generic', 'better-different-approach', 'narration-relation', 'continuity', 'legibility', 'sound'];
const CAUSES = ['semantic-understanding', 'treatment-choice', 'framing', 'timing', 'missing-material', 'composition-limit', 'typography', 'pacing', 'continuity', 'sound', 'review-evidence', 'other'];
const CAUSE_FIX = {
  'semantic-understanding': 'Leia o material antes de escolher (media_semantics pending/record; match para casar fala→imagem) em vez de escolher por tipo técnico.',
  'treatment-choice': 'Reavalie a decisão de tratamento por beat (intenção antes do efeito): demonstração real, apresentador, composição, silêncio — e varie a linguagem.',
  framing: 'Use regiões medidas/salient boxes (frameRegions, keepVisible) ao enquadrar e reenquadrar, inclusive em formato vertical.',
  timing: 'Ancore eventos na fala (atWord/cue/startQuote) e confira com observação temporal (sync-report).',
  'missing-material': 'Registre need-asset e escolha um tratamento que não finja evidência; peça o material ao usuário.',
  'composition-limit': 'Falta primitiva de autoria: identifique qual (máscara, rastreio, profundidade, objeto persistente) antes de improvisar em cada cena.',
  typography: 'Reveja a política de texto (editorial_preferences) e a hierarquia tipográfica da direção de arte.',
  pacing: 'Meça o ritmo (language) e ajuste duração de planos e respiros na montagem, não em cada efeito.',
  continuity: 'Use objetos persistentes/mundos (creative_world) ou reduza mudanças de linguagem entre beats vizinhos.',
  sound: 'Revise mix e sound design por trecho (sync-report de sons, audio_balance).',
  'review-evidence': 'A revisão precisa de evidência melhor: observação temporal (take-save observe=true), quadros densos, MP4 do trecho.',
  other: 'Descreva a causa na nota e trate como hipótese.'
};

const r3 = v => Math.round(v * 1000) / 1000;
const clone = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v));
const str = (v, n) => v === undefined || v === null ? undefined : String(v).slice(0, n);
const STATUSES = ['idea', 'planned', 'building', 'built', 'needs-revision', 'approved', 'dropped'];
function dir(pid, ...sub) { const d = path.join(projectDir(pid).analysis, 'direction', ...sub); fs.mkdirSync(d, { recursive: true }); return d; }
const planFile = pid => path.join(dir(pid), 'plan.json');
const requestsFile = pid => path.join(dir(pid), 'requests.json');
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9%$]+/g, ' ').trim();

function words(pid) { const tl = timelineEngine.getTimeline(pid); tl.projectId = pid; return require('../review/review-evidence').reviewEvidence.editedWords(tl).sort((a, b) => a.start - b.start); }
function locate(ws, quote, after = 0, edge = 'start') {
  const needle = fold(quote).split(' ').filter(Boolean);
  if (!needle.length) return null;
  for (let i = 0; i + needle.length <= ws.length; i++) {
    if (ws[i].start < after - 1e-3) continue;
    if (needle.every((n, k) => fold(ws[i + k].text) === n)) return edge === 'end' ? ws[i + needle.length - 1].end : ws[i].start;
  }
  return null;
}
/** Frases (por pontuação/pausa) da fala editada, com tempos — leitura compacta do material. */
function sentences(ws, gap = .55, maxSeconds = 12) {
  const out = []; let cur = null;
  for (const w of ws) {
    if (cur && (w.start - cur.end > gap || /[.!?…]$/.test(cur.words[cur.words.length - 1]) || (w.start - cur.start > maxSeconds && /[,;:]$/.test(cur.words[cur.words.length - 1])) || w.start - cur.start > maxSeconds * 1.5)) { out.push(cur); cur = null; }
    if (!cur) cur = { start: w.start, end: w.end, words: [] };
    cur.words.push(w.text); cur.end = w.end;
  }
  if (cur) out.push(cur);
  return out.map(s => ({ start: r3(s.start), end: r3(s.end), text: s.words.join(' ').replace(/\s+([,.!?…])/g, '$1') }));
}

class CreativeDirection {
  /* ------------------------------------------------------------ material */
  /** Contexto para decidir: fala editada em frases, pausas, mídias, composições, mundos, proteções, plano e pedidos. */
  async context(pid, input = {}) {
    const tl = timelineEngine.getTimeline(pid);
    const start = Number(input.start ?? 0), end = Number(input.end ?? tl.duration);
    const ws = words(pid).filter(w => w.end > start && w.start < end);
    const sents = sentences(ws);
    const pauses = []; for (let i = 1; i < ws.length; i++) { const g = ws[i].start - ws[i - 1].end; if (g >= .45) pauses.push({ at: r3(ws[i - 1].end), seconds: r3(g) }); }
    let media = []; try { media = (await require('../media/media-service').mediaService.listMedia(pid)).filter(m => !/^comp-|^w-/.test(m.name)).map(m => ({ name: m.name, kind: m.kind, duration: m.duration, width: m.width, height: m.height, audio: Boolean(m.audio), transcript: m.hasTranscript, scenes: m.hasScenesAnalysis, duplicateOf: m.duplicateOf })); } catch {}
    const mi = require('../vision/media-intelligence-service').mediaIntelligenceService;
    // descrição/etiquetas registradas (creative_assets register) ajudam a achar evidência real antes de inventar animação
    let registry = {}; try { const h = require('../creative/creative-assets').creativeAssets.load(pid); for (const a of h.assets || h.items || []) if (a.mediaName) registry[a.mediaName] = { description: a.description, tags: a.tags, license: a.license, origin: a.origin }; } catch {}
    const intelligence = media.map(m => { try { const r = mi.loadRecord(pid, m.name); return { name: m.name, ...(registry[m.name] || {}), summary: r?.summary || r?.description || undefined }; } catch { return null; } }).filter(x => x && (x.description || x.tags || x.summary || x.license));
    let compositions = []; try { compositions = require('../creative/creative-engine').creativeEngine.list(pid).map(c => ({ id: c.id, name: c.name, mode: c.mode, duration: c.duration, world: c.world?.id, reviewed: Boolean(c.review?.approved && c.review.sourceHash === c.sourceHash), rendered: Boolean(c.renderedMediaName) })); } catch {}
    let worlds = []; try { worlds = require('../creative/creative-world').creativeWorld.list(pid).map(w => ({ id: w.id, name: w.name, intent: w.intent, objects: (w.objects || []).map(o => o.id), shots: w.shots.map(s => ({ id: s.id, from: s.from, to: s.to })) })); } catch {}
    const clips = tl.clips.filter(c => c.start < end && c.start + c.duration > start).map(c => ({ id: c.id, trackId: c.trackId, type: c.type, start: r3(c.start), end: r3(c.start + c.duration), mediaName: c.mediaName, compositionId: c.compositionId, text: c.text ? String(c.text).slice(0, 80) : undefined, locked: c.locked || undefined }));
    const plan = this.plan(pid);
    return {
      revision: tl.revision, duration: tl.duration, range: { start, end }, settings: { width: tl.settings.width, height: tl.settings.height, fps: tl.settings.fps, aspectRatio: tl.settings.aspectRatio },
      speech: { sentences: sents.slice(0, input.limit || 400), wordCount: ws.length, pauses: pauses.slice(0, 200) },
      tracks: tl.tracks.map(t => ({ id: t.id, type: t.type, name: t.name, locked: t.locked || undefined, hidden: t.hidden || undefined })),
      clips: clips.slice(0, 400), clipCount: clips.length, media, intelligence, compositions, worlds,
      protectedRanges: protection.active(tl).filter(r => r.end > start && r.start < end),
      preferences: (() => { try { return require('./editorial-preferences').editorialPreferences.digest(pid); } catch { return null; } })(),
      plan: { brief: plan.brief, beats: plan.beats.filter(b => b.end > start && b.start < end).map(b => ({ id: b.id, start: b.start, end: b.end, intent: b.intent, intents: b.intents, treatment: b.treatment, status: b.status })), assetNeeds: plan.assetNeeds.filter(n => n.status === 'open') },
      openRequests: this.requests(pid).requests.filter(r => !['accepted', 'rejected', 'cancelled'].includes(r.status) && r.end > start && r.start < end),
      guidance: 'Comece pelo material: o que é dito, onde há demonstração/evidência real, onde a fala se sustenta sozinha. Escreva o brief e os beats (creative_direction plan-brief / beat) antes de construir: intents = o que o trecho faz pelo espectador (intents-suggest propõe a partir da fala); treatment = como você escolheu mostrar, com rationale e alternativas rejeitadas. Nada obriga a usar composição, 3D ou texto. Ficar no apresentador é uma decisão válida. Para refinar: loop-start → loop-step(s) → loop-close; language e sync-report medem variedade e sincronia.'
    };
  }

  /* ------------------------------------------------------------ plano */
  plan(pid) { return readJson(planFile(pid), { version: 1, revision: 0, brief: null, beats: [], objects: [], assetNeeds: [], log: [] }); }
  savePlan(pid, plan, entry) {
    plan.revision = (plan.revision || 0) + 1; plan.updatedAt = new Date().toISOString();
    plan.log = [...(plan.log || []), { rev: plan.revision, at: plan.updatedAt, ...entry }].slice(-300);
    atomicWriteJsonSync(planFile(pid), plan);
    return plan;
  }
  cas(plan, expected) { if (expected !== undefined && expected !== plan.revision) fail('PLAN_CONFLICT', `O plano está na revisão ${plan.revision}; recarregue`, 409); }
  setBrief(pid, input, by) {
    const plan = this.plan(pid); this.cas(plan, input.expectedPlanRevision);
    const b = input.brief; if (!b || typeof b !== 'object') fail('BRIEF_REQUIRED', 'brief: { about, message, audience, audienceKnows, mustShow, emphasis, breathe, evidence, leaveAlone, visualLanguage, userIntent }');
    const prev = plan.brief || {};
    plan.brief = { ...prev, ...clone(b), updatedAt: new Date().toISOString() };
    if (Buffer.byteLength(stable(plan.brief)) > 32 * 1024) fail('BRIEF_TOO_LARGE', 'brief excede 32 KiB');
    return { plan: this.savePlan(pid, plan, { by, change: 'brief', reason: str(input.reason, 500) }) };
  }
  /** Cria/atualiza beats (patch). Âncoras por citação (startQuote/endQuote) acompanham a fala editada. */
  upsertBeats(pid, input, by) {
    const plan = this.plan(pid); this.cas(plan, input.expectedPlanRevision);
    const list = Array.isArray(input.beats) ? input.beats : input.beat ? [input.beat] : [];
    if (!list.length || list.length > 200) fail('BEATS_REQUIRED', 'Envie 1–200 beats');
    const tl = timelineEngine.getTimeline(pid); let ws = null; const changed = [];
    for (const raw of list) {
      const id = String(raw.id || uid('beat')).replace(/[^\w-]/g, '').slice(0, 64);
      const old = plan.beats.find(b => b.id === id);
      if (old?.status === 'approved' && !raw.reason && !input.reason) fail('APPROVED_BEAT', `O beat ${id} foi aprovado; informe reason para revisá-lo (a mudança fica no histórico)`);
      const next = { ...(old || { id, status: 'planned', artifacts: {}, observations: [], createdAt: new Date().toISOString(), createdBy: by }), ...clone(raw), id };
      for (const k of ['startQuote', 'endQuote']) if (raw[k]) { ws ||= words(pid); }
      if (raw.startQuote) { const t = locate(ws, raw.startQuote, raw.after ?? 0, 'start'); if (t === null) fail('QUOTE_NOT_FOUND', `Citação não encontrada na fala editada: ${raw.startQuote}`); next.start = t; }
      if (raw.endQuote) { const t = locate(ws, raw.endQuote, next.start ?? 0, 'end'); if (t === null) fail('QUOTE_NOT_FOUND', `Citação não encontrada na fala editada: ${raw.endQuote}`); next.end = t; }
      next.start = r3(Number(next.start)); next.end = r3(Number(next.end));
      if (!Number.isFinite(next.start) || !Number.isFinite(next.end) || next.start < 0 || next.end <= next.start) fail('INVALID_BEAT', `Beat ${id}: start/end (ou startQuote/endQuote) inválidos`);
      if (next.end > tl.duration + 2) fail('INVALID_BEAT', `Beat ${id} passa do fim da timeline (${tl.duration.toFixed(2)} s)`);
      if (next.status && !STATUSES.includes(next.status)) fail('INVALID_STATUS', `status: ${STATUSES.join(', ')}`);
      if (next.treatment && typeof next.treatment === 'string') next.treatment = { kind: next.treatment };
      // intenções (vocabulário aberto) ≠ tratamento: o que o trecho faz pelo espectador vs como é mostrado
      if (raw.intents !== undefined) next.intents = intent.normalizeIntents(raw.intents);
      next.updatedAt = new Date().toISOString(); next.updatedBy = by;
      if (Buffer.byteLength(stable(next)) > 24 * 1024) fail('BEAT_TOO_LARGE', `Beat ${id} excede 24 KiB`);
      const conflicts = protection.conflicts(tl, next.start, next.end);
      next.protected = conflicts.length ? conflicts.map(r => r.id) : undefined;
      plan.beats = [...plan.beats.filter(b => b.id !== id), next];
      changed.push({ id, created: !old, protectedRanges: next.protected });
    }
    plan.beats.sort((a, b) => a.start - b.start);
    const saved = this.savePlan(pid, plan, { by, change: `beats ${changed.map(c => c.id).join(',')}`.slice(0, 300), reason: str(input.reason, 500) });
    let intentChecks = [];
    try { const ctx = intent.intentContext(pid); for (const c of changed) { const b = saved.beats.find(x => x.id === c.id); if (b?.intents?.length) intentChecks.push(...intent.checkBeat(b, saved, ctx)); } } catch (e) { intentChecks = [{ code: 'INTENT_CHECK_FAILED', kind: 'technical', severity: 'info', detail: e.message }]; }
    return { plan: { revision: saved.revision }, changed, intentChecks, warnings: changed.filter(c => c.protectedRanges).map(c => `Beat ${c.id} cruza trecho protegido (${c.protectedRanges.join(', ')}): não altere a timeline ali sem liberação do usuário.`) };
  }
  removeBeat(pid, input, by) {
    const plan = this.plan(pid); this.cas(plan, input.expectedPlanRevision);
    const b = plan.beats.find(x => x.id === input.beatId); if (!b) fail('BEAT_NOT_FOUND', 'Beat não encontrado');
    if (b.status === 'approved' && !input.reason) fail('APPROVED_BEAT', 'Beat aprovado: informe reason');
    plan.beats = plan.beats.filter(x => x.id !== input.beatId);
    return { plan: { revision: this.savePlan(pid, plan, { by, change: `remover ${b.id}`, reason: str(input.reason, 500) }).revision }, note: 'Artefatos do beat (clipes, composições) não são apagados.' };
  }
  observe(pid, input, by) {
    const plan = this.plan(pid), b = plan.beats.find(x => x.id === input.beatId); if (!b) fail('BEAT_NOT_FOUND', 'Beat não encontrado');
    if (!String(input.text || '').trim()) fail('OBSERVATION_REQUIRED', 'Descreva o que foi observado');
    b.observations = [...(b.observations || []), { at: new Date().toISOString(), by, text: String(input.text).slice(0, 3000), evidence: clone(input.evidence) || null, verdict: str(input.verdict, 40) }].slice(-40);
    if (input.status) { if (!STATUSES.includes(input.status)) fail('INVALID_STATUS', STATUSES.join(', ')); b.status = input.status; }
    return { beat: b, plan: { revision: this.savePlan(pid, plan, { by, change: `observação ${b.id}` }).revision } };
  }
  /**
   * Avaliação editorial de um beat/trecho: o agente responde aos critérios olhando a evidência real
   * (observação temporal, take, quadros). Fonte separada: 'model' (agente), 'human' (usuário pela
   * interface). Verificações técnicas ficam nos relatórios técnicos; nada aqui é nota estética.
   * verdict: keep | adjust | rebuild (rebuild = descartar a abordagem e criar outra, com take para comparar).
   * causes: por que está fraco — base para o diagnóstico sistêmico (assessments).
   */
  assess(pid, input, actor = {}) {
    const plan = this.plan(pid);
    const b = input.beatId ? plan.beats.find(x => x.id === input.beatId) : null;
    if (input.beatId && !b) fail('BEAT_NOT_FOUND', 'Beat não encontrado');
    const start = b ? b.start : Number(input.start), end = b ? b.end : Number(input.end);
    if (!(end > start)) fail('RANGE_REQUIRED', 'beatId ou start/end');
    if (!VERDICTS.includes(input.verdict)) fail('INVALID_VERDICT', 'verdict: ' + VERDICTS.join(' | '));
    const answers = {};
    for (const [k, v] of Object.entries(input.criteria || {})) if (CRITERIA.includes(k) && v !== undefined && v !== null) answers[k] = typeof v === 'object' ? { answer: str(v.answer ?? v.value, 20), note: str(v.note, 400) } : { answer: str(v, 400) };
    const unknown = Object.keys(input.criteria || {}).filter(k => !CRITERIA.includes(k));
    const causes = (Array.isArray(input.causes) ? input.causes : []).map(c => typeof c === 'string' ? { kind: c } : c).filter(c => c && CAUSES.includes(c.kind)).map(c => ({ kind: c.kind, note: str(c.note, 400) })).slice(0, 8);
    if (input.verdict !== 'keep' && !causes.length) fail('CAUSE_REQUIRED', 'Diga por que está fraco: causes [{kind, note}] com kind em ' + CAUSES.join(', '));
    const source = actor.agent === false ? 'human' : 'model';
    const evidence = clone(input.evidence) || {};
    if (source === 'model' && !evidence.observationId && !evidence.takeId && !evidence.frames && !evidence.sheet) fail('EVIDENCE_REQUIRED', 'Avalie olhando o resultado: evidence { observationId | takeId | frames | sheet } (take-save/observe gera a observação temporal)');
    const file = path.join(dir(pid), 'assessments.json');
    const db = readJson(file, { assessments: [] });
    const a = { id: uid('asm'), at: new Date().toISOString(), by: actor.clientName || 'agent', source, beatId: b ? b.id : undefined, start: r3(start), end: r3(end), verdict: input.verdict, criteria: answers, causes, alternative: str(input.alternative, 800), summary: str(input.summary || input.text, 1200), evidence, planRevision: plan.revision };
    db.assessments = [...db.assessments, a].slice(-500);
    atomicWriteJsonSync(file, db);
    if (b && input.verdict !== 'keep' && b.status !== 'approved') { b.status = 'needs-revision'; this.savePlan(pid, plan, { by: a.by, change: 'avaliação ' + b.id + ': ' + a.verdict }); }
    const next = a.verdict === 'rebuild' ? 'take-save do estado atual → construa OUTRA abordagem (não só ajuste de coordenadas/cores) → take-compare → loop-step com o que você viu'
      : a.verdict === 'adjust' ? 'ajuste dirigido + nova observação; se duas tentativas não melhorarem, considere rebuild' : undefined;
    return { assessment: a, unknownCriteria: unknown.length ? unknown : undefined, next, systemic: this.assessments(pid).systemic };
  }
  /** Avaliações + diagnóstico: a mesma causa em vários trechos aponta para uma capacidade, não para a cena. */
  assessments(pid, { beatId } = {}) {
    const db = readJson(path.join(dir(pid), 'assessments.json'), { assessments: [] });
    const key = a => (a.beatId || (a.start + '-' + a.end));
    const latest = new Map();
    for (const a of db.assessments) latest.set(key(a) + '|' + a.source, a);
    const cur = [...latest.values()];
    const counts = {};
    for (const a of cur.filter(x => x.verdict !== 'keep')) for (const c of a.causes) (counts[c.kind] ||= []).push({ id: a.id, beatId: a.beatId, start: a.start, end: a.end, note: c.note });
    const assessed = new Set(cur.map(key)).size;
    const systemic = Object.entries(counts).filter(([, l]) => l.length >= 2 && l.length / Math.max(1, assessed) >= 0.3).map(([kind, l]) => ({ cause: kind, occurrences: l.length, of: assessed, where: l.slice(0, 12), fix: CAUSE_FIX[kind] }));
    return {
      assessments: (beatId ? db.assessments.filter(a => a.beatId === beatId) : db.assessments).slice(-100),
      current: { assessed, keep: cur.filter(a => a.verdict === 'keep').length, adjust: cur.filter(a => a.verdict === 'adjust').length, rebuild: cur.filter(a => a.verdict === 'rebuild').length, bySource: { model: cur.filter(a => a.source === 'model').length, human: cur.filter(a => a.source === 'human').length } },
      systemic,
      note: 'Fontes separadas: model = julgamento do agente sobre evidência; human = usuário; verificações técnicas ficam em qa_analyze_*. Sem nota estética.'
    };
  }
  upsertObjects(pid, input, by) {
    const plan = this.plan(pid);
    for (const o of input.objects || []) { const id = String(o.id || '').replace(/[^\w-]/g, ''); if (!id) fail('OBJECT_ID', 'id obrigatório'); plan.objects = [...plan.objects.filter(x => x.id !== id), { ...clone(o), id }]; }
    return { objects: plan.objects, plan: { revision: this.savePlan(pid, plan, { by, change: 'objetos persistentes' }).revision } };
  }
  /** Material que falta: o agente pede em vez de inventar captura, dado ou resultado. */
  needAsset(pid, input, by) {
    const plan = this.plan(pid);
    if (input.needId) {
      const n = plan.assetNeeds.find(x => x.id === input.needId); if (!n) fail('NEED_NOT_FOUND', 'Pedido de asset não encontrado');
      Object.assign(n, { status: input.status || n.status, mediaName: input.mediaName ?? n.mediaName, resolution: str(input.resolution, 500) ?? n.resolution });
    } else {
      if (!input.description || !input.why) fail('NEED_REQUIRED', 'description e why são obrigatórios');
      plan.assetNeeds.push({ id: uid('need'), description: String(input.description).slice(0, 800), why: String(input.why).slice(0, 800), kind: str(input.kind, 40), beatId: str(input.beatId, 64), status: 'open', at: new Date().toISOString(), by });
    }
    return { assetNeeds: plan.assetNeeds, plan: { revision: this.savePlan(pid, plan, { by, change: 'necessidade de asset' }).revision } };
  }
  /** Medições estruturais do plano (não notas). */
  analyze(pid) {
    const plan = this.plan(pid), tl = timelineEngine.getTimeline(pid), beats = plan.beats.filter(b => b.status !== 'dropped');
    const total = Math.max(1e-6, tl.duration), byKind = {};
    for (const b of beats) { const k = fold(b.treatment?.kind || 'sem-tratamento') || 'sem-tratamento'; byKind[k] = r3((byKind[k] || 0) + (b.end - b.start)); }
    const runs = []; let cur = null;
    for (const b of beats) { const k = fold(b.treatment?.kind || ''); if (cur && cur.kind === k) { cur.count++; cur.end = b.end; } else { if (cur) runs.push(cur); cur = { kind: k, count: 1, start: b.start, end: b.end }; } }
    if (cur) runs.push(cur);
    const covered = beats.reduce((s, b) => s + (b.end - b.start), 0);
    const overlaps = []; for (let i = 1; i < beats.length; i++) if (beats[i].start < beats[i - 1].end - .01) overlaps.push([beats[i - 1].id, beats[i].id]);
    const flags = [];
    if (!plan.brief) flags.push({ code: 'NO_BRIEF', kind: 'structural', detail: 'Sem brief: o plano não registra sobre o que o vídeo é nem a mensagem.' });
    for (const r of runs) if (r.kind && r.count >= 4) flags.push({ code: 'REPEATED_TREATMENT', kind: 'heuristic', detail: `${r.count} beats seguidos com o mesmo tratamento "${r.kind}" (${r.start.toFixed(1)}–${r.end.toFixed(1)} s). Intencional ou sequência previsível?` });
    for (const b of beats) {
      if (!b.intent) flags.push({ code: 'NO_INTENT', kind: 'structural', beatId: b.id, detail: 'Beat sem intenção narrativa.' });
      if (!b.reviewCriteria?.length && ['built', 'approved'].includes(b.status)) flags.push({ code: 'NO_REVIEW_CRITERIA', kind: 'structural', beatId: b.id, detail: 'Construído sem critério de revisão declarado.' });
      if (['built', 'approved'].includes(b.status) && !Object.values(b.artifacts || {}).some(v => Array.isArray(v) ? v.length : v)) flags.push({ code: 'NO_ARTIFACTS', kind: 'structural', beatId: b.id, detail: 'Marcado como construído, mas sem artefatos vinculados.' });
      if (b.status === 'approved' && !(b.observations || []).length) flags.push({ code: 'APPROVED_UNOBSERVED', kind: 'structural', beatId: b.id, detail: 'Aprovado sem observação registrada do resultado renderizado.' });
      const missingClips = (b.artifacts?.clipIds || []).filter(id => !tl.clips.some(c => c.id === id));
      if (missingClips.length) flags.push({ code: 'ARTIFACT_MISSING', kind: 'technical', beatId: b.id, detail: `Clipes vinculados não existem mais: ${missingClips.slice(0, 5).join(', ')}` });
    }
    for (const n of plan.assetNeeds.filter(n => n.status === 'open')) flags.push({ code: 'ASSET_NEEDED', kind: 'structural', detail: `${n.description} (${n.why})`, beatId: n.beatId });
    // intenções: obrigações verificáveis + intenção sempre mapeada ao mesmo tratamento
    const byIntent = {};
    try {
      const ctx = intent.intentContext(pid);
      for (const b of beats) { for (const i of b.intents || []) byIntent[i.kind] = r3((byIntent[i.kind] || 0) + (b.end - b.start)); flags.push(...intent.checkBeat(b, plan, ctx)); }
      flags.push(...intent.mappingLocks(beats));
    } catch (e) { flags.push({ code: 'INTENT_CHECK_FAILED', kind: 'technical', detail: e.message }); }
    for (const b of beats) if (b.intent && !(b.intents || []).length && b.treatment?.kind) flags.push({ code: 'INTENT_UNSTRUCTURED', kind: 'structural', severity: 'info', beatId: b.id, detail: 'Intenção só em texto livre: declare intents [{kind, ...}] para que as obrigações (evidência real, callback, payoff, citações) sejam verificadas.' });
    return { revision: plan.revision, beats: beats.length, coverage: r3(covered / total), secondsByTreatment: byKind, secondsByIntent: byIntent, runs: runs.map(r => ({ ...r, start: r3(r.start), end: r3(r.end) })), overlaps, flags, note: 'Medições estruturais. Trechos sem beat são o material base (não é falha). Nenhuma nota estética é atribuída.' };
  }

  /* ------------------------------------------------------------ intenção e linguagem */
  /** Intenções sugeridas pela estrutura da fala (sem tratamento). save=true grava como beats "idea". */
  suggestIntents(pid, input = {}, by) {
    const r = intent.suggest(pid, input);
    if (input.save) {
      const plan = this.plan(pid), keep = r.suggestions.filter(s => !plan.beats.some(b => b.id === s.id));
      if (keep.length) this.upsertBeats(pid, { beats: keep.map(({ id, start, end, intents, rationale, speech }) => ({ id, start, end, intents, rationale, speech, status: 'idea' })), reason: 'intenções sugeridas pela estrutura da fala' }, by);
      r.saved = keep.map(s => s.id);
    }
    return r;
  }
  language(pid, input = {}) { return intent.language(pid, input, this.plan(pid)); }
  syncReport(pid, input = {}) { return require('../review/sync-report').syncReport(pid, input); }

  /* ------------------------------------------------------------ ciclo de refinamento com orçamento */
  loopPath(pid, id) { return path.join(dir(pid, 'loops'), `${String(id).replace(/[^\w-]/g, '')}.json`); }
  getLoop(pid, id) { const l = readJson(this.loopPath(pid, id), null); if (!l) fail('LOOP_NOT_FOUND', 'Ciclo não encontrado'); return l; }
  loops(pid, input = {}) { const d = dir(pid, 'loops'); return { loops: fs.readdirSync(d).filter(f => f.endsWith('.json')).map(f => readJson(path.join(d, f), null)).filter(Boolean).filter(l => !input.beatId || l.beatId === input.beatId).map(l => ({ id: l.id, beatId: l.beatId, start: l.start, end: l.end, intent: l.intent, status: l.status, iterations: l.iterations.length, bestTakeId: l.bestTakeId, spentSeconds: r3(l.spent.ms / 1000), closedReason: l.closedReason })).sort((a, b) => String(b.id).localeCompare(String(a.id))) }; }
  /**
   * Abre um ciclo intenção → implementar → observar → criticar → refinar sobre um trecho.
   * Salva a versão atual como linha de base (com observação), fixa orçamento e critérios de parada.
   */
  async loopStart(pid, input, actor) {
    const tl = timelineEngine.getTimeline(pid);
    const plan = this.plan(pid), beat = input.beatId ? plan.beats.find(b => b.id === input.beatId) : null;
    if (input.beatId && !beat) fail('BEAT_NOT_FOUND', 'Beat não encontrado');
    const start = Number(input.start ?? beat?.start), end = Math.min(tl.duration, Number(input.end ?? beat?.end));
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) fail('INVALID_RANGE', 'start/end (ou beatId) obrigatórios');
    const intentText = str(input.intent, 1000) || beat?.intent || (beat?.intents || []).map(i => i.kind).join(', ');
    if (!intentText) fail('INTENT_REQUIRED', 'Declare a intenção que o ciclo persegue (ou use um beat com intenção)');
    const criteria = (Array.isArray(input.stopCriteria) ? input.stopCriteria : beat?.reviewCriteria || []).map(c => String(c).slice(0, 300)).slice(0, 12);
    if (!criteria.length) fail('STOP_CRITERIA_REQUIRED', 'Declare 1–12 critérios de parada observáveis (o que precisa ser verdade para parar)');
    const budget = { maxIterations: Math.max(1, Math.min(8, Number(input.budget?.maxIterations) || 4)), maxSeconds: Math.max(30, Math.min(7200, Number(input.budget?.maxSeconds) || 900)) };
    const t0 = Date.now();
    const base = input.baselineTakeId ? { take: this.getTake(pid, input.baselineTakeId) } : await this.saveTake(pid, { start, end, label: `Linha de base · ${intentText.slice(0, 60)}`, beatId: beat?.id, observe: input.observe !== false, note: 'Versão antes do ciclo de refinamento' }, actor);
    const loop = { id: uid('loop'), beatId: beat?.id || null, start: r3(start), end: r3(end), intent: intentText, stopCriteria: criteria, budget, status: 'open', createdAt: new Date().toISOString(), by: actor.clientName,
      baselineTakeId: base.take.id, bestTakeId: base.take.id, iterations: [], spent: { iterations: 0, ms: Date.now() - t0 } };
    atomicWriteJsonSync(this.loopPath(pid, loop.id), loop);
    return { loop, next: 'Implemente UMA mudança (creative_composition/world/timeline), renderize o necessário e registre com loop-step: hipótese, mudança, critica do que foi visto, veredito e keep.' };
  }
  /** Registra uma tentativa: salva/observa a versão, cobra o orçamento, mantém a melhor ou volta a ela. */
  async loopStep(pid, input, actor) {
    const loop = this.getLoop(pid, input.loopId);
    if (loop.status !== 'open') fail(loop.status === 'budget-exhausted' ? 'BUDGET_EXHAUSTED' : 'LOOP_CLOSED', `Ciclo ${loop.status}: feche (loop-close) ou abra outro com nova intenção`);
    const hypothesis = str(input.hypothesis, 1000), change = str(input.change, 2000), critique = str(input.critique, 3000);
    if (!hypothesis || !change) fail('STEP_REQUIRED', 'hypothesis (por que deve melhorar) e change (o que foi alterado) são obrigatórios');
    if (!critique) fail('CRITIQUE_REQUIRED', 'Registre o que você VIU/ouviu no resultado (critique). Sem observação não há passo de revisão.');
    if (!LOOP_VERDICTS.includes(input.verdict)) fail('INVALID_VERDICT', `verdict: ${LOOP_VERDICTS.join(', ')}`);
    const t0 = Date.now();
    const saved = await this.saveTake(pid, { start: loop.start, end: loop.end, label: `Tentativa ${loop.iterations.length + 1} · ${hypothesis.slice(0, 50)}`, beatId: loop.beatId, observe: input.observe !== false, note: change }, actor);
    const take = saved.take, observeMs = Date.now() - t0, renderMs = Math.max(0, Number(input.renderMs) || 0);
    const it = { n: loop.iterations.length + 1, at: new Date().toISOString(), hypothesis, change, artifacts: clone(input.artifacts) || null, takeId: take.id, observationId: take.observationId || null, flags: take.flags ?? null,
      critique, verdict: input.verdict, criteriaMet: Array.isArray(input.criteriaMet) ? input.criteriaMet.map(c => String(c).slice(0, 300)) : [], kept: input.keep === true, cost: { renderMs, observeMs, totalMs: renderMs + observeMs } };
    if (it.kept) loop.bestTakeId = take.id;
    else if (input.restore !== false && loop.bestTakeId) {
      // descartar a ideia: volta o trecho à melhor versão conhecida numa transação canônica (desfazível)
      try { it.restored = this.restoreTake(pid, { takeId: loop.bestTakeId }, actor); } catch (e) { it.restoreError = { code: e.code, message: e.message }; }
    }
    loop.iterations.push(it); loop.spent.iterations++; loop.spent.ms += it.cost.totalMs;
    const outOfBudget = loop.spent.iterations >= loop.budget.maxIterations || loop.spent.ms >= loop.budget.maxSeconds * 1000;
    if (outOfBudget) loop.status = 'budget-exhausted';
    atomicWriteJsonSync(this.loopPath(pid, loop.id), loop);
    const allMet = loop.stopCriteria.every(c => it.criteriaMet.includes(c));
    return { iteration: it, loop: { id: loop.id, status: loop.status, bestTakeId: loop.bestTakeId, spent: { iterations: loop.spent.iterations, seconds: r3(loop.spent.ms / 1000) }, budget: loop.budget },
      next: allMet ? 'Todos os critérios de parada foram marcados como atendidos: feche com loop-close reason=criteria-met.' : outOfBudget ? 'Orçamento esgotado: feche com loop-close (a melhor versão é restaurada).' : 'Continue com uma nova hipótese, ou feche se não há melhora plausível (no-improvement).' };
  }
  /** Fecha o ciclo e garante que a timeline fique com a melhor versão escolhida. */
  closeLoop(pid, input, actor) {
    const loop = this.getLoop(pid, input.loopId);
    if (loop.status === 'closed') fail('LOOP_CLOSED', 'Ciclo já fechado');
    if (!LOOP_CLOSE.includes(input.reason)) fail('INVALID_REASON', `reason: ${LOOP_CLOSE.join(', ')}`);
    let restored = null;
    if (input.restoreBest !== false && loop.bestTakeId) {
      const best = this.getTake(pid, loop.bestTakeId), tl = timelineEngine.getTimeline(pid);
      const now = tl.clips.filter(c => c.start < best.end && c.start + c.duration > best.start);
      if (sha(stable(now)) !== best.contentHash) restored = this.restoreTake(pid, { takeId: best.id }, actor);
    }
    const metKept = [...new Set(loop.iterations.filter(i => i.kept).flatMap(i => i.criteriaMet || []))];
    loop.status = 'closed'; loop.closedReason = input.reason; loop.closedAt = new Date().toISOString();
    loop.summary = { iterations: loop.iterations.length, kept: loop.iterations.filter(i => i.kept).map(i => i.n), chosenTakeId: loop.bestTakeId, baselineKept: loop.bestTakeId === loop.baselineTakeId,
      // critérios atendidos = união das iterações MANTIDAS (cada uma parte da melhor anterior); descartadas não contam
      criteriaMet: metKept, criteriaOpen: loop.stopCriteria.filter(c => !metKept.includes(c)), spentSeconds: r3(loop.spent.ms / 1000), note: str(input.note, 2000) };
    atomicWriteJsonSync(this.loopPath(pid, loop.id), loop);
    if (loop.beatId) { try { this.observe(pid, { beatId: loop.beatId, text: `Ciclo ${loop.id} fechado (${input.reason}): ${loop.summary.iterations} tentativa(s), mantida ${loop.summary.baselineKept ? 'a linha de base' : `a tentativa ${loop.summary.kept[loop.summary.kept.length - 1]}`}. ${loop.summary.note || ''}`.trim(), evidence: { loopId: loop.id, takeId: loop.bestTakeId } }, actor.clientName); } catch {} }
    return { loop: { id: loop.id, status: loop.status, summary: loop.summary }, restored };
  }

  /* ------------------------------------------------------------ pedidos do usuário */
  requests(pid) { return readJson(requestsFile(pid), { version: 1, requests: [] }); }
  async createRequest(pid, input, actor) {
    const tl = timelineEngine.getTimeline(pid);
    let start = Number(input.start), end = Number(input.end);
    if (!Number.isFinite(start) || start < 0) fail('INVALID_RANGE', 'start obrigatório');
    if (input.scope === 'next' && Number.isFinite(Number(input.seconds))) end = start + Number(input.seconds);
    if (!Number.isFinite(end) || end <= start) fail('INVALID_RANGE', 'end > start obrigatório');
    end = Math.min(end, tl.duration);
    const instruction = String(input.instruction || '').trim(); if (!instruction) fail('INSTRUCTION_REQUIRED', 'Escreva a instrução em linguagem natural');
    const data = this.requests(pid);
    const ws = words(pid).filter(w => w.end > start && w.start < end);
    const req = {
      id: uid('dreq'), start: r3(start), end: r3(end), instruction: instruction.slice(0, 2000), intent: str(input.intent, 40) || null,
      preserve: input.preserve === true, status: 'open', from: actor.agent ? 'agent' : 'user', by: actor.clientName, at: new Date().toISOString(), revision: tl.revision,
      // local = o agente só mexe no trecho enquanto o pedido estiver aberto (refinement.agentScopes)
      scope: ['local', 'global'].includes(input.scope) ? input.scope : undefined, locator: input.locator && typeof input.locator === 'object' ? clone(input.locator) : undefined,
      context: this.requestContext(pid, tl, start, end, ws),
      takes: [], responses: [], revisions: []
    };
    // "mantenha exatamente como está" vindo do usuário é uma decisão: protege o trecho
    if (req.preserve && !actor.agent) {
      timelineEngine.applyOperations(pid, [{ type: 'protectRange', rangeId: `keep-${req.id}`, start: req.start, end: req.end, note: instruction.slice(0, 300), reason: 'user-keep' }], { client: actor.clientName, tool: 'creative_direction', summary: 'Trecho protegido pelo usuário' });
      req.status = 'accepted'; req.protectedRangeId = `keep-${req.id}`;
    }
    else {
      // linha de base: o estado do trecho quando o pedido foi feito; "Rejeitar" volta a ele
      try { const b = await this.saveTake(pid, { start: req.start, end: req.end, label: 'Antes do pedido', observe: false, note: instruction.slice(0, 300) }, actor); req.baselineTakeId = b.take.id; } catch (e) { req.baselineError = e.message; }
    }
    data.requests.push(req); data.requests = data.requests.slice(-500);
    atomicWriteJsonSync(requestsFile(pid), data);
    return { request: req, next: req.preserve ? 'Trecho protegido.' : 'O agente lê com creative_direction requests, muda a timeline/composições de verdade (a mudança já é a prévia), salva a nova versão com take-save requestId=… e marca proposed; o usuário aceita, rejeita (volta à linha de base) ou pede revisão.' };
  }
  /** O que o agente precisa para atender o pedido sem perguntar de novo. */
  requestContext(pid, tl, start, end, ws) {
    const clips = tl.clips.filter(c => c.start < end && c.start + c.duration > start);
    const ce = require('../creative/creative-engine').creativeEngine;
    const compositions = [...new Set(clips.map(c => c.compositionId).filter(Boolean))].slice(0, 20).map(id => { try { const s = ce.get(pid, id); return { id, name: s.name, mode: s.mode, world: s.world ? { id: s.world.id, shotId: s.world.shotId } : undefined, parameters: Object.keys(s.parameters || {}).slice(0, 40), reviewed: Boolean(s.review?.approved && s.review.sourceHash === s.sourceHash), sourceHash: s.sourceHash }; } catch { return { id, missing: true }; } });
    const plan = this.plan(pid);
    return {
      speech: ws.map(w => w.text).join(' ').slice(0, 2000),
      clips: clips.map(c => ({ id: c.id, trackId: c.trackId, type: c.type, start: r3(c.start), end: r3(c.start + c.duration), mediaName: c.mediaName, compositionId: c.compositionId, locked: c.locked || undefined })).slice(0, 80),
      media: [...new Set(clips.map(c => c.mediaName).filter(n => n && !/^comp-|^w-/.test(n)))].slice(0, 40),
      compositions,
      beats: plan.beats.filter(b => b.end > start && b.start < end).map(b => ({ id: b.id, intent: b.intent, intents: (b.intents || []).map(i => i.kind), treatment: b.treatment?.kind, status: b.status })),
      protectedRanges: protection.active(tl).filter(r => r.end > start && r.start < end).map(r => ({ id: r.id, start: r.start, end: r.end, note: r.note })),
      previousRequests: this.requests(pid).requests.filter(r => r.end > start && r.start < end).slice(-5).map(r => ({ id: r.id, instruction: r.instruction, status: r.status }))
    };
  }
  /** Campos derivados gravados depois da criação (ex.: observação do "antes" renderizada em segundo plano). */
  patchRequest(pid, requestId, patch) {
    const data = this.requests(pid), r = data.requests.find(x => x.id === requestId); if (!r) return null;
    for (const k of ['baselineObservationId', 'baselineObservedRange']) if (patch[k] !== undefined) r[k] = patch[k];
    atomicWriteJsonSync(requestsFile(pid), data);
    return r;
  }
  updateRequest(pid, input, actor) {
    const data = this.requests(pid), r = data.requests.find(x => x.id === input.requestId); if (!r) fail('REQUEST_NOT_FOUND', 'Pedido não encontrado');
    const allowedAgent = ['in-progress', 'proposed', 'needs-user'], allowedUser = ['accepted', 'rejected', 'cancelled', 'open', 'revise'];
    let restored = null;
    if (input.status) {
      if (actor.agent && !allowedAgent.includes(input.status)) fail('USER_DECISION_REQUIRED', 'Aceitar/rejeitar/revisar é decisão do usuário');
      if (!actor.agent && ![...allowedAgent, ...allowedUser].includes(input.status)) fail('INVALID_STATUS', 'Status desconhecido');
      if (input.status === 'revise') {
        // revisão: o pedido volta para o agente com a nova instrução; a versão atual fica como proposta anterior
        const text = String(input.message || '').trim(); if (!text) fail('INSTRUCTION_REQUIRED', 'Diga o que mudar na proposta');
        r.revisions = [...(r.revisions || []), { at: new Date().toISOString(), instruction: text.slice(0, 2000), afterTakes: [...r.takes] }];
        r.status = 'open';
      } else if (input.status === 'rejected') {
        // rejeitar devolve o trecho ao estado de antes do pedido (transação canônica, desfazível). Pedido com
        // escopo e sem edição manual no meio: volta à revisão exata (o ripple depois do trecho também volta).
        if (input.restore !== false) {
          const manual = r.scope ? timelineEngine.getHistory(pid).filter(h => Date.parse(h.savedAt || 0) > Date.parse(r.at) && /desktop-user|web-ui|user/i.test(h.updatedBy || '')) : [];
          const cur = timelineEngine.getTimeline(pid);
          if (r.scope && !manual.length && cur.revision !== r.revision) {
            try { const rr = timelineEngine.restoreRevision(pid, r.revision, { client: actor.clientName, transport: actor.transport }); restored = { ok: true, revision: rr.revision, previousRevision: rr.previousRevision, rollbackTo: r.revision }; } catch (e) { r.rollbackError = e.message; }
          }
          if (!restored && r.baselineTakeId) restored = this.restoreTake(pid, { takeId: r.baselineTakeId }, actor);
        }
        r.status = 'rejected';
      } else if (input.status === 'accepted') {
        const chosen = input.chosenTakeId || r.chosenTakeId;
        if (chosen) { restored = this.restoreTake(pid, { takeId: chosen }, actor); r.chosenTakeId = chosen; }
        r.status = 'accepted';
      } else r.status = input.status;
      if (restored && !restored.unchanged) r.restoredAt = { takeId: restored.take?.id || input.chosenTakeId || r.baselineTakeId, revision: restored.revision };
    }
    if (input.message || input.takeId) r.responses.push({ at: new Date().toISOString(), by: actor.clientName, from: actor.agent ? 'agent' : 'user', message: str(input.message, 3000) || '', takeId: str(input.takeId, 64) });
    if (input.takeId && !r.takes.includes(input.takeId)) r.takes.push(input.takeId);
    if (input.chosenTakeId && input.status !== 'accepted') { if (actor.agent) fail('USER_DECISION_REQUIRED', 'A escolha da versão é do usuário'); r.chosenTakeId = input.chosenTakeId; }
    atomicWriteJsonSync(requestsFile(pid), data);
    return { request: r, restored };
  }

  /* ------------------------------------------------------------ versões de trecho (takes) */
  takePath(pid, id) { return path.join(dir(pid, 'takes'), `${String(id).replace(/[^\w-]/g, '')}.json`); }
  async saveTake(pid, input, actor) {
    const tl = timelineEngine.getTimeline(pid);
    const start = Number(input.start), end = Number(input.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || start < 0) fail('INVALID_RANGE', 'start < end');
    const clips = tl.clips.filter(c => c.start < end && c.start + c.duration > start);
    const comps = [...new Set(clips.map(c => c.compositionId).filter(Boolean))].map(id => { try { const s = require('../creative/creative-engine').creativeEngine.get(pid, id); return { id, sourceHash: s.sourceHash, renderedMediaName: s.renderedMediaName }; } catch { return { id, missing: true }; } });
    const take = { id: uid('take'), label: str(input.label, 200) || `${start.toFixed(1)}–${end.toFixed(1)} s`, start: r3(start), end: r3(end), revision: tl.revision, duration: tl.duration, at: new Date().toISOString(), by: actor.clientName, from: actor.agent ? 'agent' : 'user', requestId: str(input.requestId, 64), beatId: str(input.beatId, 64), note: str(input.note, 2000), clips: clone(clips), compositions: comps, contentHash: sha(stable(clips)) };
    if (input.observe !== false) {
      try { const obs = await require('../review/perceptual-review').perceptualReview.observe(pid, { start: take.start, end: Math.min(take.end, tl.duration), label: `take ${take.label}`, analysisFps: input.analysisFps, stripFps: input.stripFps }); take.observationId = obs.id; take.flags = obs.flags.length; }
      catch (e) { take.observationError = e.message; }
    }
    atomicWriteJsonSync(this.takePath(pid, take.id), take);
    if (take.requestId) { try { this.updateRequest(pid, { requestId: take.requestId, takeId: take.id }, actor); } catch {} }
    return { take: { ...take, clips: take.clips.length } };
  }
  takes(pid, input = {}) {
    const d = dir(pid, 'takes');
    return { takes: fs.readdirSync(d).filter(f => f.endsWith('.json')).map(f => readJson(path.join(d, f), null)).filter(Boolean).filter(t => (!input.requestId || t.requestId === input.requestId) && (!input.beatId || t.beatId === input.beatId)).map(t => ({ ...t, clips: t.clips.length })).sort((a, b) => String(b.at).localeCompare(String(a.at))) };
  }
  getTake(pid, id) { const t = readJson(this.takePath(pid, id), null); if (!t) fail('TAKE_NOT_FOUND', 'Versão não encontrada'); return t; }
  /** Restaura o conteúdo de um trecho a partir de uma versão salva (transação canônica; proteções valem). */
  restoreTake(pid, input, actor) {
    const take = this.getTake(pid, input.takeId), tl = timelineEngine.getTimeline(pid);
    if (input.expectedRevision && input.expectedRevision !== tl.revision) fail('REVISION_CONFLICT', 'A timeline mudou; recarregue', 409);
    const now = tl.clips.filter(c => c.start < take.end && c.start + c.duration > take.start);
    const byId = new Map(tl.clips.map(c => [c.id, c]));
    const same = (a, b) => a && b && stable(a) === stable(b);
    const remove = new Set(), add = [];
    for (const c of now) { const t = take.clips.find(x => x.id === c.id); if (!same(c, t)) remove.add(c.id); }
    for (const t of take.clips) { const c = byId.get(t.id); if (!same(c, t)) { if (c) remove.add(c.id); add.push(t); } }
    if (!remove.size && !add.length) return { unchanged: true, take: { id: take.id } };
    const warnings = [];
    if (Math.abs(tl.duration - take.duration) > .02) warnings.push(`A duração da timeline mudou desde a versão (${take.duration.toFixed(2)} → ${tl.duration.toFixed(2)} s). Clipes posteriores podem ter se deslocado; confira as bordas do trecho.`);
    for (const t of add) if (t.start + t.duration > take.end + .01 || t.start < take.start - .01) warnings.push(`${t.id} se estende além do trecho (${t.start.toFixed(2)}–${(t.start + t.duration).toFixed(2)} s) e foi restaurado inteiro.`);
    for (const c of add) for (const o of tl.clips) if (!remove.has(o.id) && o.trackId === c.trackId && o.id !== c.id && o.start < c.start + c.duration - .01 && o.start + o.duration > c.start + .01 && !['ov1', 'sc1'].includes(c.trackId) && tl.tracks.find(t => t.id === c.trackId)?.type !== 'text') warnings.push(`${c.id} sobrepõe ${o.id} em ${c.trackId}.`);
    const result = timelineEngine.applyOperations(pid, [{ type: 'restoreClips', removeClipIds: [...remove], clips: add }], { expectedRevision: input.expectedRevision || tl.revision, client: actor.clientName, tool: 'creative_direction', summary: `Restaurar versão "${take.label}"` });
    return { ok: true, revision: result.revision, previousRevision: result.previousRevision, restored: add.length, replaced: remove.size, warnings: warnings.slice(0, 20), note: 'Composições referenciadas precisam estar renderizadas e revisadas na versão do take; confira compositions do take.' , compositions: take.compositions };
  }
  async compareTakes(pid, input) {
    const a = this.getTake(pid, input.a), b = this.getTake(pid, input.b);
    if (!a.observationId || !b.observationId) fail('OBSERVATION_REQUIRED', 'As duas versões precisam ter observação (take-save com observe)');
    const r = await require('../review/perceptual-review').perceptualReview.compare(pid, { a: a.observationId, b: b.observationId, samples: input.samples });
    const diff = { added: b.clips.filter(c => !a.clips.some(x => x.id === c.id)).map(c => c.id), removed: a.clips.filter(c => !b.clips.some(x => x.id === c.id)).map(c => c.id), changed: b.clips.filter(c => { const o = a.clips.find(x => x.id === c.id); return o && stable(o) !== stable(c); }).map(c => c.id) };
    return { ...r, a: { ...r.a, take: a.id, label: a.label }, b: { ...r.b, take: b.id, label: b.label }, clipDiff: diff };
  }
}
module.exports = { creativeDirection: new CreativeDirection(), sentences, locateQuote: locate };
