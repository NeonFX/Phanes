'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { storage, timelineEngine, mediaService, renderService, mediaIntelligenceService: mi, productionService, creativePlanService } = require('../../core');
const { speechEditingService: speech, fold } = require('../../core/speech/speech-editing');
const styleProfiles = require('../../core/direction/style-profiles');
const soundLibrary = require('../../core/audio/sound-library');
const graphicsLib = require('../../engine/graphics');
const { reviewEvidence } = require('../../core/review/review-evidence');
const { getToolCapabilities } = require('../../integrations/tool-locator');
const { DIRECTOR_TOOL_SCOPES } = require('../schemas/director');

const SPEECH_EDIT_READ = new Set(['document', 'overdub-plan', 'overdub-preview']);
const SPEECH_EDIT_EDIT = new Set(['cut', 'first-cut', 'remove-pauses', 'remove-candidates', 'highlight-keyword', 'overdub-apply']);

function directorActionScope(toolName, actionOrArgs) {
  if (!Object.hasOwn(DIRECTOR_TOOL_SCOPES, toolName)) return null;
  if (toolName === 'speech_edit') {
    const action = typeof actionOrArgs === 'string' ? actionOrArgs : actionOrArgs?.action;
    const dryRun = typeof actionOrArgs === 'object' && actionOrArgs?.dryRun === true;
    if (dryRun || SPEECH_EDIT_READ.has(action)) return 'read';
    if (SPEECH_EDIT_EDIT.has(action)) return 'edit';
    return 'read';
  }
  if (toolName === 'audio_balance' && typeof actionOrArgs === 'object' && actionOrArgs?.dryRun === true) {
    return 'read';
  }
  return DIRECTOR_TOOL_SCOPES[toolName];
}

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const fin = v => v !== null && v !== '' && Number.isFinite(Number(v));
const r2 = v => Math.round((Number(v) || 0) * 100) / 100;
const r3 = v => Math.round((Number(v) || 0) * 1000) / 1000;
const image = (buffer, mimeType = 'image/jpeg') => ({ data: Buffer.isBuffer(buffer) ? buffer.toString('base64') : buffer, mimeType });

function ffmpeg(args, timeout = 120000) {
  const bin = getToolCapabilities().ffmpeg?.path;
  if (!bin) return Promise.reject(new Error('FFmpeg não encontrado.'));
  return new Promise((resolve, reject) => {
    const p = spawn(bin, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { windowsHide: true });
    let err = '';
    p.stderr.on('data', d => { err += d; });
    const timer = setTimeout(() => { p.kill(); reject(new Error('FFmpeg excedeu o tempo limite')); }, timeout);
    p.on('close', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(err.slice(-400) || `FFmpeg saiu com código ${code}`)); });
  });
}

let canvasLib = null;
function canvas() {
  if (!canvasLib) { canvasLib = require('@napi-rs/canvas'); require('../../core/fonts').registerBundledFonts(canvasLib); }
  return canvasLib;
}

/** Perfil do plano ativo do projeto (ou o pedido). */
function profileFor(projectId, profileId, overrides) {
  const ws = projectId ? styleProfiles.workspaceOf(projectId) : null;
  if (profileId) return styleProfiles.resolveProfile(profileId, overrides, ws);
  if (!projectId) return null;
  const st = productionService.loadState(projectId);
  try {
    const plan = st.activePlanId ? creativePlanService.load(projectId, st.activePlanId) : null;
    if (plan?.direction?.styleProfile) return styleProfiles.resolveProfile(plan.direction.styleProfile, plan.direction.styleOverrides, ws);
  } catch {}
  return null;
}

/** Instante (timeline) em que um trecho é falado na edição atual. */
function spokenAt(timeline, text, { after = 0, mediaName } = {}) {
  const words = reviewEvidence.editedWords(timeline).filter(w => !mediaName || w.mediaName === mediaName);
  const toks = String(text || '').split(/\s+/).map(t => fold(t).replace(/[^a-z0-9%$]/g, '')).filter(Boolean);
  if (!toks.length) return null;
  for (let i = 0; i + toks.length <= words.length; i++) {
    if (words[i].start < after) continue;
    if (toks.every((t, j) => words[i + j].token === t)) return { time: words[i].start, end: words[i + toks.length - 1].end, clipId: words[i].clipId };
  }
  return null;
}

async function overview(pid, args) {
  const ov = await mi.overview(pid);
  const chars = clamp(Number(args.speechChars) || 280, 60, 2000);
  const medias = [];
  const cells = [];
  const perMedia = clamp(Math.round(Number(args.framesPerMedia) || 2), 1, 4);
  const librarySounds = (ov.medias || []).filter(m => m.analysis === 'library').map(m => m.mediaName);
  for (const m of (ov.medias || []).filter(x => x.analysis !== 'library')) {
    const rec = mi.loadRecord(pid, m.mediaName);
    const item = { mediaName: m.mediaName, kind: m.kind, duration: m.duration, resolution: m.width ? `${m.width}x${m.height}` : null, analysis: m.analysis, segments: m.segments, scenes: m.sceneCount, audio: m.audio, technicalIssues: m.technicalIssues };
    if (rec?.transcript?.available && rec.utterances?.length) {
      const text = rec.utterances.map(u => u.text).join(' ');
      const speechSec = rec.utterances.reduce((n, u) => n + (u.end - u.start), 0);
      item.speech = {
        words: rec.transcript.wordCount, wordsPerMinute: speechSec ? Math.round(rec.transcript.wordCount / (speechSec / 60)) : null,
        speechRatio: m.duration ? r2(speechSec / m.duration) : null, confidence: rec.transcript.confidence,
        opening: text.slice(0, Math.ceil(chars / 2)), closing: text.length > chars ? text.slice(-Math.floor(chars / 2)) : undefined,
        firstWordAt: r2(rec.utterances[0].start)
      };
      try {
        const c = speech.candidates(pid, m.mediaName);
        item.speech.editCandidates = { ...c.counts, recommendedCutSeconds: c.recommendedCutSeconds };
      } catch {}
    } else if (rec?.transcript && !rec.transcript.available) item.speech = { available: false, reason: rec.transcript.reason };
    if (args.images !== false && rec?.info?.hasVideo && cells.length < 12) {
      const frames = rec.frames || [];
      const pick = frames.length ? Array.from({ length: Math.min(perMedia, frames.length) }, (_, i) => frames[Math.floor((i + 0.5) * frames.length / Math.min(perMedia, frames.length))]) : [];
      for (const f of pick) {
        try { const fr = await mi.extractFrame(pid, m.mediaName, f.time, 480); cells.push({ file: fr.file, label: `${m.mediaName.slice(0, 22)} · ${f.time.toFixed(1)}s` }); } catch {}
      }
    } else if (m.kind === 'image' && args.images !== false && cells.length < 12) {
      try { const fr = await mi.extractFrame(pid, m.mediaName, 0, 480); cells.push({ file: fr.file, label: m.mediaName.slice(0, 28) }); } catch {}
    }
    medias.push(item);
  }
  const out = {
    projectId: pid, analysis: ov.status, mediaCount: medias.length, librarySoundsInProject: librarySounds.length ? librarySounds : undefined, totalSeconds: r2(medias.reduce((n, m) => n + (m.duration || 0), 0)), medias,
    nextSteps: ov.status !== 'ready'
      ? ['media_analyze_project (transcrição + cenas + áudio)']
      : ['speech_find_edit_candidates (hesitações e retomadas)', 'media_get_storyboard / media_get_transcript_range nos trechos promissores', 'style_list_profiles → escolher o estilo', 'creative_plan_create com direction + structure']
  };
  if (cells.length) {
    const sheet = await mi.sheetFromFiles(cells, 9 / 16);
    out.contactSheet = { frames: cells.map((c, i) => ({ index: i + 1, label: c.label })) };
    out._images = [image(sheet.buffer, sheet.mime)];
  }
  return out;
}

async function clipExcerpt(pid, args) {
  const start = Math.max(0, Number(args.start) || 0);
  const end = Math.min(start + 20, Math.max(start + 0.2, Number(args.end) || start + 5));
  const dir = path.join(storage.projectPaths(pid).analysis, 'clips');
  fs.mkdirSync(dir, { recursive: true });
  const out = { ok: true, source: args.source === 'timeline' ? 'timeline' : 'media', start: r3(start), end: r3(end), duration: r3(end - start) };
  let file;
  if (out.source === 'timeline') {
    const { job, completionPromise } = renderService.enqueueRenderJob(pid, { mode: 'preview', resolution: '720p', range: { start, end }, client: 'media_get_clip' });
    const done = await completionPromise;
    if (done.status !== 'completed') throw new Error(`Render do trecho falhou: ${done.error || done.status}`);
    file = done.outputPath;
    out.jobId = job.id;
  } else {
    if (!args.mediaName) throw new Error('Informe mediaName (ou source="timeline").');
    const name = (await mi.resolveMedia(pid, args.mediaName)).name;
    const src = mediaService.resolveMediaFile(pid, name);
    file = path.join(dir, `${name.replace(/[^\w.-]/g, '_')}-${Math.round(start * 1000)}-${Math.round(end * 1000)}.mp4`);
    if (!fs.existsSync(file)) await ffmpeg(['-ss', start.toFixed(3), '-t', (end - start).toFixed(3), '-i', src, '-vf', 'scale=-2:min(720\\,ih)', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', file]);
    out.mediaName = name;
  }
  out.path = file;
  out.bytes = fs.statSync(file).size;
  const images = [];
  const n = clamp(Math.round(fin(args.frames) ? +args.frames : 4), 0, 8);
  if (n > 0) {
    const cells = [];
    for (let i = 0; i < n; i++) {
      const t = (end - start) * ((i + 0.5) / n);
      const f = path.join(dir, `strip-${path.basename(file, '.mp4')}-${i}.jpg`);
      try { await ffmpeg(['-ss', t.toFixed(3), '-i', file, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '5', f]); cells.push({ file: f, label: `${(start + t).toFixed(2)}s` }); } catch {}
    }
    if (cells.length) { const sheet = await mi.sheetFromFiles(cells, 9 / 16); images.push(image(sheet.buffer, sheet.mime)); }
  }
  if (images.length) out._images = images;
  if (args.includeAudio) {
    const mp3 = file.replace(/\.mp4$/, '.mp3');
    await ffmpeg(['-i', file, '-vn', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '96k', mp3]);
    out._audio = [{ data: fs.readFileSync(mp3).toString('base64'), mimeType: 'audio/mpeg' }];
    out.audioPath = mp3;
  }
  out.note = 'O MP4 fica salvo localmente (path). Clientes sem suporte a vídeo/áudio usam a tira de quadros e a transcrição do trecho.';
  return out;
}

async function graphicsPreview(ids, profile) {
  const { createCanvas } = canvas();
  const W = 640, H = 360;
  const cells = [];
  const theme = profile ? styleProfiles.graphicsTheme(profile) : undefined;
  for (const id of ids) {
    const comp = graphicsLib.COMPONENTS[id];
    const cv = createCanvas(W, H);
    const ctx = cv.getContext('2d');
    const g = ctx.createLinearGradient(0, 0, W, H);
    g.addColorStop(0, '#2a2d33'); g.addColorStop(1, '#14161a');
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    const clip = { type: 'graphic', component: id, params: graphicsLib.normalizeParams(id, {}), theme, duration: comp.defaultDuration };
    ctx.save();
    graphicsLib.draw(ctx, clip, comp.defaultDuration * 0.62, W, H);
    ctx.restore();
    cells.push({ buffer: await cv.encode('jpeg', 82), label: id });
  }
  return mi.sheetFromFiles(cells, 9 / 16);
}

/** Operações de importação + clipes para sons da biblioteca. */
function placeSounds(pid, items, timeline) {
  return require('../../core/audio/sound-placement').placeSounds(pid, items, timeline, { spokenAt, profile: profileFor(pid) });
}

async function executeDirectorTool(toolName, args = {}, { clientName, transport, scopes } = {}) {
  const pid = args.projectId;
  switch (toolName) {
    case 'media_get_overview':
      return overview(pid, args);

    case 'speech_find_edit_candidates': {
      const ov = await mi.overview(pid);
      const names = args.mediaName ? [(await mi.resolveMedia(pid, args.mediaName)).name] : (ov.medias || []).map(m => m.mediaName).filter(n => mi.loadRecord(pid, n)?.transcript?.file);
      if (!names.length) return { ok: false, reason: 'Nenhuma mídia com transcrição. Rode media_analyze_project (transcribe=true).' };
      const results = names.map(n => {
        const c = speech.candidates(pid, n, { start: fin(args.start) ? +args.start : 0, end: fin(args.end) ? +args.end : 1e9, minConfidence: args.minConfidence || 'low' });
        if (args.phrases) c.phrases = speech.phrases(pid, n).filter(p => (!fin(args.start) || p.end >= +args.start) && (!fin(args.end) || p.start <= +args.end)).map(p => ({ start: p.start, end: p.end, cutIn: p.cutIn, cutOut: p.cutOut, text: p.text }));
        return c;
      });
      return { ok: true, projectId: pid, medias: results, howToApply: 'No item do plano: removeDisfluencies: "recommended" (só "cut"), "high", "all" ou lista de IDs de candidatos; ou removeRanges com os intervalos "cut". snapToPhrases: true encaixa as bordas do item em silêncios.' };
    }

    case 'speech_edit': {
      const action = args.action;
      if (!SPEECH_EDIT_READ.has(action) && !SPEECH_EDIT_EDIT.has(action)) {
        throw Object.assign(new Error(`Ação inválida em speech_edit: "${action}"`), { code: 'INVALID_ACTION' });
      }
      if (SPEECH_EDIT_EDIT.has(action) && args.dryRun !== true) {
        require('../security').authorizeToolCall('timeline_apply_operations', scopes);
      }
      const { textEditingService } = require('../../core/speech/text-editing-service');
      const { overdubService } = require('../../core/voice/overdub-service');
      // testAudioPath é um gancho interno dos verificadores (lê um arquivo local arbitrário): nunca via MCP/REST
      const { testAudioPath: _internalOnly, ...publicArgs } = args;
      const ctx = { ...publicArgs, client: clientName, transport };
      switch (action) {
        case 'document':
          return textEditingService.getDocument(pid, ctx);
        case 'cut':
          return textEditingService.cutRanges(pid, ctx);
        case 'first-cut':
          return textEditingService.firstCut(pid, ctx);
        case 'remove-pauses':
          return textEditingService.removePauses(pid, ctx);
        case 'remove-candidates':
          return textEditingService.removeCandidates(pid, ctx);
        case 'highlight-keyword':
          return textEditingService.highlightKeyword(pid, ctx);
        case 'overdub-plan':
          return overdubService.plan(pid, ctx);
        case 'overdub-preview':
          return overdubService.preview(pid, ctx);
        case 'overdub-apply':
          return overdubService.apply(pid, ctx);
      }
      break;
    }

    case 'media_get_clip':
      return clipExcerpt(pid, args);

    case 'style_list_profiles': {
      const ws = pid ? styleProfiles.workspaceOf(pid) : null;
      if (args.profileId) return { ok: true, profile: styleProfiles.resolveProfile(args.profileId, args.overrides, ws) };
      // o gênero declarado (edit_brief) indica os perfis: na interface o estilo não é escolhido à parte, vem do tipo de vídeo
      let recommended; try { const G = require('../../core/direction/edit-genres'), b = pid ? G.editBrief.get(pid) : null; if (b?.explicit && b.genre) recommended = G.describe(b.genre, b.level).styleProfiles; } catch {}
      return { ok: true, profiles: styleProfiles.listProfiles(ws), ...(recommended?.length ? { recommended } : {}), note: 'Use o id em direction.styleProfile do plano (com direction.styleOverrides para ajustes pontuais) ou style_apply_profile numa edição pronta. Perfis combinam via "extends". recommended: os perfis do gênero declarado em edit_brief.' };
    }

    case 'style_save_profile': {
      const ws = styleProfiles.workspaceOf(pid);
      if (args.delete) return { ok: true, deleted: styleProfiles.deleteProfile(ws, args.delete) };
      if (!args.profile || typeof args.profile !== 'object') throw new Error('Informe "profile" ({ id, name, extends, … }).');
      const saved = styleProfiles.saveProfile(ws, args.profile);
      return { ok: true, workspaceId: saved.workspaceId, saved: saved.profile, profile: saved.resolved };
    }

    case 'style_apply_profile': {
      const profile = styleProfiles.resolveProfile(args.profileId, args.overrides, styleProfiles.workspaceOf(pid));
      const timeline = timelineEngine.getTimeline(pid);
      const ops = [];
      if (args.captions !== false && timeline.clips.some(c => c.type === 'caption')) {
        const cs = styleProfiles.captionStyle(profile, timeline.settings);
        for (const trackId of [...new Set(timeline.clips.filter(c => c.type === 'caption').map(c => c.trackId))]) ops.push({ type: 'styleAllCaptions', trackId, style: cs.style, transform: cs.transform });
      }
      const theme = styleProfiles.graphicsTheme(profile);
      if (args.graphics !== false) for (const g of timeline.clips.filter(c => c.type === 'graphic')) ops.push({ type: 'updateGraphic', clipId: g.id, theme });
      if (args.color !== false && profile.color) for (const c of timeline.clips.filter(c => (c.trackId === 'v1' || c.trackId === 'v2') && c.mediaKind === 'video')) ops.push({ type: 'setEffects', clipId: c.id, color: profile.color });
      if (!ops.length) return { ok: true, applied: false, note: 'Nada a restilizar (sem legendas, componentes ou cor).' };
      const res = timelineEngine.applyOperations(pid, ops, { expectedRevision: args.expectedRevision, summary: `Estilo "${profile.name}" aplicado`, client: clientName, transport, tool: 'style_apply_profile' });
      return { ok: true, applied: true, profile: { id: profile.id, name: profile.name }, operations: ops.length, previousRevision: res.previousRevision, revision: res.revision, note: 'Para que novos planos usem o estilo, defina direction.styleProfile no plano.' };
    }

    case 'graphics_list_components': {
      let list = graphicsLib.catalog();
      if (args.category) list = list.filter(c => c.category === args.category);
      if (Array.isArray(args.components) && args.components.length) list = list.filter(c => args.components.includes(c.id));
      const out = { ok: true, count: list.length, components: list, usage: 'Plano: graphics [{ component, params, atItem + atWord | atItem + offset | start, duration }] ou structure[].items[].graphics. Direto: graphics_add. Edição: timeline_apply_operations { type: "updateGraphic", clipId, params }.' };
      if (args.preview) {
        const profile = args.profileId ? styleProfiles.resolveProfile(args.profileId, null, pid ? styleProfiles.workspaceOf(pid) : null) : null;
        const sheet = await graphicsPreview(list.slice(0, 16).map(c => c.id), profile);
        out._images = [image(sheet.buffer, sheet.mime)];
      }
      return out;
    }

    case 'graphics_add': {
      const timeline = timelineEngine.getTimeline(pid);
      const profile = profileFor(pid, args.profileId);
      const theme = profile ? styleProfiles.graphicsTheme(profile) : undefined;
      const ops = [];
      const report = [];
      const warnings = [];
      for (const [i, it] of (args.items || []).entries()) {
        const existing = it.clipId && timeline.clips.find(c => c.id === it.clipId && c.type === 'graphic');
        let start = fin(it.start) ? +it.start : undefined;
        if (it.atWord) {
          const w = spokenAt(timeline, it.atWord, { after: fin(it.after) ? +it.after : 0, mediaName: it.mediaName });
          if (!w) throw Object.assign(new Error(`Item ${i}: "${it.atWord}" não é dito na timeline editada (confira com review_get_evidence → editedTranscript).`), { code: 'WORD_NOT_FOUND' });
          start = Math.max(0, w.time - (fin(it.lead) ? +it.lead : 0.25));
        }
        const compId = it.component || existing?.component;
        const unknown = graphicsLib.unknownParams(compId, it.params);
        if (unknown.length) warnings.push(`Item ${i} (${compId}): parâmetro(s) ${unknown.join(', ')} não existem e foram ignorados. Válidos: ${Object.keys(graphicsLib.COMPONENTS[compId]?.params || {}).join(', ')}.`);
        if (existing) {
          ops.push({ type: 'updateGraphic', clipId: existing.id, component: it.component, params: it.params, theme: it.theme, start, duration: it.duration, transform: it.transform, label: it.label });
          report.push({ index: i, clipId: existing.id, action: 'updated', start: start ?? existing.start });
          continue;
        }
        if (!graphicsLib.COMPONENTS[it.component]) throw Object.assign(new Error(`Item ${i}: componente desconhecido "${it.component}". Veja graphics_list_components.`), { code: 'COMPONENT_UNKNOWN' });
        const clipId = it.clipId || `gfx-${it.component}-${Math.round((start || 0) * 1000)}`;
        ops.push({ type: 'addGraphic', clipId, component: it.component, params: it.params || {}, theme: it.theme || theme, start: start || 0, duration: it.duration, trackId: it.trackId, transform: it.transform, animation: it.animation, label: it.label, notes: it.rationale, pass: 'visual' });
        report.push({ index: i, clipId, action: 'added', start: r3(start || 0) });
      }
      const res = timelineEngine.applyOperations(pid, ops, { expectedRevision: args.expectedRevision, summary: `${ops.length} componente(s) gráfico(s)`, client: clientName, transport, tool: 'graphics_add' });
      return { ok: true, items: report, warnings: warnings.length ? warnings : undefined, previousRevision: res.previousRevision, revision: res.revision, next: 'Confira com render_frame nos instantes dos componentes.' };
    }

    case 'sound_library_list': {
      const limit = Number.isFinite(+args.limit) && +args.limit > 0 ? Math.min(400, Math.floor(+args.limit)) : 120;
      const offset = Number.isFinite(+args.offset) && +args.offset > 0 ? Math.floor(+args.offset) : 0;
      let items = args.source === 'local' ? [] : soundLibrary.listSounds({ category: args.category, mood: args.mood, source: args.source, query: args.query, maxIntensity: args.maxIntensity });
      // bibliotecas locais autorizadas (ex.: Sonniss importado pelo usuário): mesmo catálogo, com licença e medições
      if (!args.source || args.source === 'local') {
        const norm = v => String(v || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
        const cats = args.category ? String(args.category).split(',').map(x => x.trim()) : null;
        const terms = args.query ? norm(args.query).split(/\s+/).filter(Boolean) : [];
        const local = require('../../core/audio/sound-design-service').soundDesignService.localSounds()
          .filter(x => (!cats || cats.includes(x.category) || cats.includes(x.role)) && terms.every(t => norm(`${x.name} ${x.category} ${x.role} ${x.context}`).includes(t)))
          .sort((a, b) => (b.quality ?? 0) - (a.quality ?? 0))
          .map(x => ({ id: x.id, category: x.category, role: x.role, duration: Math.round(x.durationMs) / 1000, hit: Math.round(x.hitMs) / 1000, name: x.name, use: x.context, source: 'local', library: x.libraryName, license: x.rights?.license?.split(' — ')[0], redistribution: x.rights?.redistribution, momentaryMaxLufs: x.analysis?.momentaryMaxLufs, attackMs: x.analysis?.attackMs, tailMs: x.analysis?.tailMs, brightness: x.analysis?.brightness, quality: x.quality }));
        items = [...local, ...items]; // gravações profissionais primeiro
      }
      // o catálogo passa de 400 com bibliotecas importadas: em páginas, com o total e de onde seguir
      const total = items.length;
      items = items.slice(offset, offset + limit);
      const nextOffset = offset + items.length < total ? offset + items.length : undefined;
      return { ok: true, count: items.length, total, offset, nextOffset, sounds: items, levels: 'O nível é automático: alvo do papel (impact −3, boom/drop −4, whoosh/riser −7, glitch −8, chime −9, pop/ui −10, click −12, typing −14 dB) relativo à voz; use "level" para deslocar.', note: 'source=generated: sintetizado localmente (original). source=pack: gravação CC0 vendorizada (Kenney; crédito opcional). Varie entre ids da mesma categoria para não repetir o mesmo som. Coloque com sound_library_place (syncPeak alinha o pico ao instante) ou no plano: audio [{ library: "<id>", atItem|start, syncPeak }].' };
    }

    case 'sound_library_place': {
      const timeline = timelineEngine.getTimeline(pid);
      const { ops, placed, warnings } = await placeSounds(pid, args.items || [], timeline);
      const res = timelineEngine.applyOperations(pid, ops, { expectedRevision: args.expectedRevision, summary: `${placed.length} som(ns) da biblioteca`, client: clientName, transport, tool: 'sound_library_place' });
      return { ok: true, placed, warnings: warnings.length ? warnings : undefined, previousRevision: res.previousRevision, revision: res.revision, next: 'Níveis relativos à voz atual. Antes de exportar rode audio_balance (preset do formato): leva a voz ao alvo e move trilha e efeitos junto.' };
    }

    case 'audio_balance': {
      const r = await require('../../core/audio/audio-balance').balance(pid, {
        preset: args.preset,
        treatVoice: args.treatVoice,
        denoise: args.denoise,
        voiceLufs: args.voiceLufs,
        duckingMode: args.duckingMode,
        carveDb: args.carveDb,
        carveFreqHz: args.carveFreqHz,
        music: args.music,
        effects: args.effects,
        master: args.master,
        dryRun: args.dryRun === true,
        expectedRevision: args.expectedRevision,
        client: clientName,
        transport
      });
      return r;
    }

    case 'review_get_evidence': {
      const ev = reviewEvidence.gather(pid, { include: args.include, planId: args.planId });
      const limit = clamp(Number(args.transcriptLimit) || 60, 5, 400);
      if (ev.editorial?.editedTranscript?.length > limit) { ev.editorial.editedTranscriptTruncated = ev.editorial.editedTranscript.length; ev.editorial.editedTranscript = ev.editorial.editedTranscript.slice(0, limit); }
      if (args.frames) {
        const times = (Array.isArray(args.cutTimes) && args.cutTimes.length ? args.cutTimes : ev.cutTimes).slice(0, 6);
        const cells = [];
        for (const t of times) {
          for (const dt of [-0.2, 0.2]) {
            try { const s = await renderService.renderStill(pid, Math.max(0, t + dt), { width: 480, format: 'jpeg' }); cells.push({ buffer: s.buffer, label: `${dt < 0 ? 'antes' : 'depois'} ${t.toFixed(2)}s` }); } catch {}
          }
        }
        if (cells.length) { const sheet = await mi.sheetFromFiles(cells, timelineEngine.getTimeline(pid).settings.height / timelineEngine.getTimeline(pid).settings.width); ev._images = [image(sheet.buffer, sheet.mime)]; }
      }
      productionService.recordEvidence(pid, { revision: ev.revision, errors: ev.summary.errors, warnings: ev.summary.warnings, client: clientName });
      return ev;
    }

    default:
      return undefined;
  }
}

module.exports = { executeDirectorTool, spokenAt, directorActionScope };
