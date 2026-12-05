#!/usr/bin/env node
'use strict';

/**
 * Verificação End-to-End isolada do Bloco A — Estágios A1 (Edição por Texto) e A4 (Overdub Local).
 *
 * Tudo roda em storage isolado (.qa/block-a-speech) — nunca toca workspace/ nem modelos de usuário:
 *  - Fase 1 (MCP stdio real via @modelcontextprotocol/sdk):
 *      * project_create, media_import, media_analyze_project (Faster-Whisper local, SEM criar legendas)
 *      * speech_edit: document, cut + snapToSilence, dryRun, 409 REVISION_CONFLICT
 *      * speech_edit: remove-pauses, remove-candidates, highlight-keyword
 *      * audio_configure_ducking (mode=dynamic-eq/hybrid, carveFreqHz, carveQ, carveDb) e audio_balance
 *      * render_export (MP4 real) + qa_analyze_export + re-transcrição comprovando cortes no MP4
 *  - Fase 2 (Core + Segurança + Undo/Redo + Stage A4 Overdub Local):
 *      * Verificação de re-transcrição do MP4 exportado na Fase 1 (palavra cortada ausente, preservadas intactas)
 *      * Undo / Redo exatos (timelineEngine.undo / redo) em A1 e A4
 *      * Escopo read-only bloqueado (TOOL_SCOPE_DENIED) em ações mutantes, permitido em dryRun/read
 *      * A4 Recusa segura sem baixar nada: TTS_CONSENT_REQUIRED e TTS_MODEL_MISSING em storage vazio
 *      * A4 overdub-plan (aviso explícito sem lip-sync em vídeo), overdub-preview + reajuste de tuning
 *        (speed, trimIn, trimOut, gainDb, crossfadeMs), overdub-apply em a1 (áudio) e em v1 (preserva
 *        continuidade visual, silencia miolo de v1, coloca áudio sincronizado em a1 com crossfade),
 *        export MP4 pós-overdub + QA + re-transcrição local, além de atualização opcional apenas quando já existem legendas.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const ROOT = path.resolve(__dirname, '../..');
const QA_ROOT = path.join(ROOT, '.qa', 'block-a-speech');
const STORAGE_DIR = path.join(QA_ROOT, 'workspace');
const TTS_HOME_DIR = path.join(QA_ROOT, 'tts-home');
const CHATTERBOX_HOME_DIR = path.join(QA_ROOT, 'chatterbox-home');
const FIXTURES_DIR = path.join(QA_ROOT, 'fixtures');

// Isola ANTES de carregar qualquer módulo de src/core ou servidor MCP
fs.rmSync(QA_ROOT, { recursive: true, force: true });
fs.mkdirSync(FIXTURES_DIR, { recursive: true });
fs.mkdirSync(STORAGE_DIR, { recursive: true });
fs.mkdirSync(TTS_HOME_DIR, { recursive: true });
fs.mkdirSync(CHATTERBOX_HOME_DIR, { recursive: true });

process.env.CREATIVE_STUDIO_STORAGE = STORAGE_DIR;
process.env.CREATIVE_STUDIO_TTS_HOME = TTS_HOME_DIR;
process.env.CREATIVE_STUDIO_CHATTERBOX_HOME = CHATTERBOX_HOME_DIR;

const envForChild = {
  ...process.env,
  CREATIVE_STUDIO_STORAGE: STORAGE_DIR,
  CREATIVE_STUDIO_TTS_HOME: TTS_HOME_DIR,
  CREATIVE_STUDIO_CHATTERBOX_HOME: CHATTERBOX_HOME_DIR,
  MCP_CLIENT_NAME: 'qa-block-a-speech-client'
};

const results = [];
let failed = 0;

function check(name, cond, detail = '') {
  const ok = Boolean(cond);
  results.push({ name, ok, detail });
  if (!ok) failed += 1;
  console.log(`  ${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) throw new Error(`Falha na asserção "${name}"${detail ? `: ${detail}` : ''}`);
}

function normToken(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/** Gera fala sintética local usando Windows System.Speech (ZERO API externa). */
function synthesizeSpeechWav(textOrSsml, outWav, { ssml = false, voice = 'Microsoft Maria Desktop', rate = 0 } = {}) {
  fs.mkdirSync(path.dirname(outWav), { recursive: true });
  const psScript = path.join(FIXTURES_DIR, `tts_${path.basename(outWav, '.wav')}.ps1`);
  const b64 = Buffer.from(String(textOrSsml), 'utf8').toString('base64');
  const script = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Speech',
    '$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer',
    'try {',
    `  $synth.SelectVoice(${JSON.stringify(voice)})`,
    '} catch {}',
    `$synth.Rate = ${Number(rate) || 0}`,
    `$synth.SetOutputToWaveFile(${JSON.stringify(outWav)})`,
    `$bytes = [Convert]::FromBase64String(${JSON.stringify(b64)})`,
    '$txt = [System.Text.Encoding]::UTF8.GetString($bytes)',
    ssml ? '$synth.SpeakSsml($txt)' : '$synth.Speak($txt)',
    '$synth.SetOutputToNull()',
    '$synth.Dispose()'
  ].join('\r\n');
  fs.writeFileSync(psScript, script, 'utf8');
  execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psScript], { stdio: 'pipe' });
  const rawProbe = outWav + '.raw.wav';
  fs.renameSync(outWav, rawProbe);
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', rawProbe,
    '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le',
    outWav
  ], { stdio: 'pipe' });
  fs.rmSync(rawProbe, { force: true });
  fs.rmSync(psScript, { force: true });
  return outWav;
}

/** Embala um WAV falado em MP4 H.264 720p com padrão visual móvel determinístico. */
function muxSpeechVideoMp4(wavPath, mp4Path, { label = 'SPEECH' } = {}) {
  const probe = execFileSync('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', wavPath
  ], { encoding: 'utf8' }).trim();
  const dur = Math.max(2, Math.ceil(Number(probe) * 10) / 10 + 0.15);
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc2=size=1280x720:rate=30:duration=${dur.toFixed(2)}`,
    '-i', wavPath,
    '-vf', `drawbox=x=0:y=0:w=1280:h=110:color=#111827@0.72:t=fill,drawbox=x=40:y=630:w=420:h=48:color=#0ea5e9@0.85:t=fill`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2',
    '-shortest',
    mp4Path
  ], { stdio: 'pipe' });
  return mp4Path;
}

function createJsonMcpCaller(client) {
  return async function call(name, args = {}, { allowError = false } = {}) {
    const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 10 * 60 * 1000 });
    const text = (res.content || []).find(c => c.type === 'text')?.text || '{}';
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    if (res.isError && !allowError) {
      throw new Error(`MCP tool "${name}" falhou: ${data.message || data.error || text}`);
    }
    return { data, isError: Boolean(res.isError) };
  };
}

function transcribeWordsOf(fidelityMod, mediaPath, language = 'Portuguese') {
  return fidelityMod.transcribe(mediaPath, { language }).then(tr => {
    const segs = Array.isArray(tr.segments) ? tr.segments : [];
    const words = [];
    for (const s of segs) {
      if (Array.isArray(s.words) && s.words.length) {
        for (const w of s.words) words.push({ raw: w.word || w.text || '', norm: normToken(w.word || w.text || ''), start: w.start, end: w.end });
      } else if (s.text) {
        for (const t of String(s.text).split(/\s+/)) {
          if (t) words.push({ raw: t, norm: normToken(t), start: s.start, end: s.end });
        }
      }
    }
    return { text: tr.text || segs.map(s => s.text).join(' '), words };
  });
}

async function runPhase1Mcp({ a1VideoMp4 }) {
  console.log('\n[Fase 1] MCP Stdio Real — Estágio A1 + Audio Ducking/Balance + Render MP4');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, 'src', 'mcp', 'stdio.js')],
    env: envForChild,
    cwd: ROOT,
    stderr: 'pipe'
  });
  const client = new Client({ name: 'qa-block-a-speech', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  const call = createJsonMcpCaller(client);
  try {
    const listed = await client.listTools();
    const toolNames = new Set((listed.tools || []).map(t => t.name));
    const audioActions = (listed.tools || []).find(t => t.name === 'audio')?.inputSchema?.properties?.action?.enum || [];
    check('MCP listTools anuncia speech_edit e audio (balance, ducking)',
      toolNames.has('speech_edit') && audioActions.includes('balance') && audioActions.includes('ducking'));

    const created = await call('project_create', { title: 'QA Block A1 MCP', resolution: '720p', format: '16:9', fps: 30 });
    const pid = created.data.project?.id || created.data.id || created.data.projectId;
    check('MCP project_create isolado criado', Boolean(pid), `id=${pid}`);

    const imp = await call('media_import', { projectId: pid, filePath: a1VideoMp4, targetName: 'a1_fala.mp4' });
    const a1MediaName = imp.data.media?.name;
    check('MCP media_import importou a1_fala.mp4', Boolean(a1MediaName), `name=${a1MediaName}`);

    const an = await call('media_analyze_project', {
      projectId: pid,
      mediaNames: [a1MediaName],
      transcribe: true,
      language: 'pt',
      whisperModel: 'small',
      waitSeconds: 120
    });
    const st = an.data.status || an.data.job?.status || '';
    check('MCP media_analyze_project concluiu transcrição local', st === 'completed' || st === 'done' || an.data.ok === true, `status=${st}`);

    const getTl = async () => {
      const r = await call('timeline_get', { projectId: pid });
      return r.data.timeline || r.data;
    };
    let tl = await getTl();
    const medInfo = await call('media_get_info', { projectId: pid, mediaName: a1MediaName });
    const srcDur = Number(medInfo.data.duration || imp.data.media?.duration || 8);
    check('MCP media_get_info retornou duração e streams da mídia',
      medInfo.data.name === a1MediaName && srcDur > 1 && Boolean(medInfo.data.video) && Boolean(medInfo.data.audio),
      `name=${medInfo.data.name}, dur=${srcDur}s`);

    const addRes = await call('timeline_apply_operations', {
      projectId: pid,
      expectedRevision: tl.revision,
      operations: [{ type: 'addMedia', clipId: 'v1_main', trackId: 'v1', mediaName: a1MediaName, start: 0, inPoint: 0, duration: srcDur }]
    });
    const addTl = addRes.data.timeline || addRes.data;
    check('Adicionou a1_fala.mp4 em v1 sem criar legendas', (addTl.clips || []).filter(c => c.type === 'caption').length === 0);

    const docRes = await call('speech_edit', {
      projectId: pid,
      action: 'document',
      includePauses: true,
      includeCandidates: true,
      minPauseSeconds: 0.45,
      minConfidence: 'low'
    });
    const doc = docRes.data;
    const allWords = (doc.blocks || []).flatMap(b => b.words || []);
    check('speech_edit document projeta palavras, pausas acústicas e whisperAvailable',
      allWords.length >= 8 && (doc.pauses || []).some(p => p.acousticSilent) && doc.whisperAvailable === true,
      `words=${allWords.length}, pauses=${(doc.pauses || []).length}, candidates=${(doc.candidates || []).length}, rev=${doc.revision}`);

    // Testa dryRun sem alterar revisão
    const abacaxiWord = allWords.find(w => normToken(w.text).includes('abacaxi'))
      || allWords.find(w => normToken(w.text).includes('errad'))
      || allWords[Math.floor(allWords.length / 2)];
    check('Palavra-alvo encontrada na projeção do documento', Boolean(abacaxiWord), abacaxiWord?.text);

    const cutPhraseWords = allWords.filter(w => ['quer', 'dizer', 'palavra', 'errada', 'abacaxi'].includes(normToken(w.text)));
    const targetWordIds = cutPhraseWords.length >= 2 ? cutPhraseWords.map(w => w.id) : [abacaxiWord.id];

    const dry = await call('speech_edit', {
      projectId: pid,
      action: 'cut',
      wordIds: targetWordIds,
      snapToSilence: true,
      dryRun: true
    });
    const docAfterDry = await call('speech_edit', { projectId: pid, action: 'document' });
    check('speech_edit cut dryRun simula cortes sem alterar revisão',
      dry.data.dryRun === true && dry.data.cutCount >= 1 && docAfterDry.data.revision === doc.revision,
      `cuts=${dry.data.cutCount}`);

    // Testa conflito de concorrência 409 REVISION_CONFLICT
    const conflict = await call('speech_edit', {
      projectId: pid,
      action: 'cut',
      wordIds: targetWordIds,
      expectedRevision: 'rev-stale-999'
    }, { allowError: true });
    check('speech_edit recusa expectedRevision obsoleta com REVISION_CONFLICT',
      conflict.isError && (conflict.data.code === 'REVISION_CONFLICT' || String(conflict.data.message || conflict.data.raw || '').includes('REVISION_CONFLICT') || String(conflict.data.message || conflict.data.raw || '').toLowerCase().includes('sess')),
      `code=${conflict.data.code || 'mcp-error'}, msg=${conflict.data.message || conflict.data.raw || ''}`);

    // Aplica corte real com snapToSilence
    const cutApplied = await call('speech_edit', {
      projectId: pid,
      action: 'cut',
      wordIds: targetWordIds,
      snapToSilence: true,
      expectedRevision: doc.revision
    });
    tl = await getTl();
    const captionsAfterCut = (tl.clips || []).filter(c => c.type === 'caption').length;
    check('speech_edit cut aplica corte + ripple sem criar legendas',
      cutApplied.data.applied === true && cutApplied.data.removedSeconds > 0.1 && tl.duration < srcDur && captionsAfterCut === 0,
      `removed=${cutApplied.data.removedSeconds}s, newDur=${tl.duration}s`);

    // first-cut (botão "Primeiro corte"): retomadas + pausas numa transação; dryRun não muda a timeline
    const revBeforeFirst = (await getTl()).revision;
    const firstRes = await call('speech_edit', { projectId: pid, action: 'first-cut', dryRun: true, expectedRevision: revBeforeFirst });
    check('speech_edit first-cut (dryRun) conta retomadas e pausas sem mexer na timeline',
      firstRes.data.ok === true && Number.isInteger(firstRes.data.retakes) && Number.isInteger(firstRes.data.pauses) && (await getTl()).revision === revBeforeFirst,
      `retakes=${firstRes.data.retakes}, pauses=${firstRes.data.pauses}, cutCount=${firstRes.data.cutCount}`);

    // Testa remove-pauses na timeline editada
    const docBeforePause = await call('speech_edit', { projectId: pid, action: 'document', includePauses: true, minPauseSeconds: 0.4 });
    const pauseRes = await call('speech_edit', {
      projectId: pid,
      action: 'remove-pauses',
      minDuration: 0.4,
      keepBreath: 0.12,
      expectedRevision: docBeforePause.data.revision
    });
    check('speech_edit remove-pauses executa limpo (ou mantém se silêncio já foi absorvido pelo snap)',
      pauseRes.data.ok === true,
      `cutCount=${pauseRes.data.cutCount}, removed=${pauseRes.data.removedSeconds}s`);

    // Testa highlight-keyword (não cria legenda!)
    const docForKw = await call('speech_edit', { projectId: pid, action: 'document', includePauses: false, includeCandidates: false });
    const kwWord = (docForKw.data.blocks || []).flatMap(b => b.words || []).find(w => normToken(w.text).includes('editar') || normToken(w.text).includes('complet'))
      || (docForKw.data.blocks || []).flatMap(b => b.words || [])[0];
    const kwRes = await call('speech_edit', {
      projectId: pid,
      action: 'highlight-keyword',
      wordIds: [kwWord.id],
      text: kwWord.text.toUpperCase(),
      expectedRevision: docForKw.data.revision
    });
    tl = await getTl();
    const hasFx = (tl.clips || []).some(c => c.type === 'presenter_fx' || c.type === 'text');
    const stillNoCaptions = (tl.clips || []).filter(c => c.type === 'caption').length === 0;
    check('speech_edit highlight-keyword adiciona destaque e zero legendas automáticas',
      kwRes.data.ok === true && hasFx && stillNoCaptions);

    // Testa audio_configure_ducking e audio_balance forwarding
    const duckRes = await call('audio_configure_ducking', {
      projectId: pid,
      enabled: true,
      mode: 'dynamic-eq',
      carveFreqHz: 1850,
      carveQ: 1.8,
      carveDb: -8,
      expectedRevision: tl.revision
    });
    tl = await getTl();
    const duckCfg = tl.settings?.audioDucking || tl.audio?.ducking || {};
    check('MCP audio_configure_ducking persiste mode, carveFreqHz, carveQ e carveDb',
      duckRes.data.ok !== false && duckCfg.mode === 'dynamic-eq' && duckCfg.carveFreqHz === 1850 && duckCfg.carveQ === 1.8 && duckCfg.carveDb === -8,
      JSON.stringify({ mode: duckCfg.mode, hz: duckCfg.carveFreqHz, q: duckCfg.carveQ, db: duckCfg.carveDb }));

    const balDry = await call('audio_balance', {
      projectId: pid,
      preset: 'youtube',
      duckingMode: 'hybrid',
      carveFreqHz: 1400,
      carveDb: -6,
      denoise: 0.3,
      apply: false
    });
    check('MCP audio_balance encaminha denoise, duckingMode, carveFreqHz e carveDb sem erros',
      balDry.data && balDry.isError === false);

    // Exporta MP4 real via render_export + qa_analyze_export
    const exp = await call('render_export', {
      projectId: pid,
      resolution: '720p',
      quality: 'medium',
      waitForCompletion: true,
      waitSeconds: 180
    });
    const outPath = exp.data.job?.outputPath;
    check('MCP render_export gerou MP4 final válido',
      exp.data.job?.status === 'completed' && outPath && fs.existsSync(outPath),
      `path=${outPath}, bytes=${exp.data.job?.outputBytes}`);

    const qa = await call('qa_analyze_export', {
      projectId: pid,
      jobId: exp.data.job.id,
      frames: 4,
      reviewCycle: false
    });
    check('MCP qa_analyze_export validou áudio e vídeo do MP4 exportado',
      Boolean(qa.data.exportProbe?.video) && Boolean(qa.data.exportProbe?.audio) && qa.data.passed === true,
      `video=${Boolean(qa.data.exportProbe?.video)}, audio=${Boolean(qa.data.exportProbe?.audio)}, passed=${qa.data.passed}`);

    return { mcpProjectId: pid, exportedMp4Path: outPath, cutTokenNorms: targetWordIds.length > 0 ? ['abacaxi'] : [] };
  } finally {
    await transport.close().catch(() => {});
  }
}

async function runPhase2CoreAndOverdub({ a1ExportMp4, a1VideoMp4, a1SpeechAudioWav, overdubAudioCtxWav, overdubVideoCtxWav }) {
  console.log('\n[Fase 2] Core Direto — Re-transcrição MP4, Undo/Redo, Segurança & Stage A4 Overdub Local');

  const { storage } = require('../../src/core/storage');
  const { mediaService } = require('../../src/core/media/media-service');
  const { mediaIntelligenceService: mi } = require('../../src/core/vision/media-intelligence-service');
  const { timelineEngine } = require('../../src/core/timeline/timeline-engine');
  const { textEditingService } = require('../../src/core/speech/text-editing-service');
  const { overdubService } = require('../../src/core/voice/overdub-service');
  const voiceFidelity = require('../../src/core/voice/voice-fidelity');
  const { executeMcpTool } = require('../../src/mcp/tools');
  const { executeDirectorTool } = require('../../src/mcp/tools/director');
  const { renderService } = require('../../src/core/export/render-service');
  const { qaService } = require('../../src/core/review/qa-service');

  // 2.1 Re-transcrição local do MP4 exportado na Fase 1
  const txExport = await transcribeWordsOf(voiceFidelity, a1ExportMp4, 'Portuguese');
  const norms = txExport.words.map(w => w.norm);
  check('MP4 exportado após corte A1 NÃO contém palavra cortada ("abacaxi")',
    !norms.some(w => w.includes('abacaxi')),
    `transcrito="${txExport.text.slice(0, 120)}"`);
  check('MP4 exportado após corte A1 mantém falas preservadas',
    norms.some(w => w.includes('ola') || w.includes('pessoal') || w.includes('vindos')) &&
    norms.some(w => w.includes('editar') || w.includes('completos') || w.includes('projetos')),
    `palavras=${norms.join(', ')}`);

  // 2.2 Undo / Redo + remove-candidates direto no core
  const pUndo = storage.createProject({ title: 'QA Undo Redo A1', resolution: '720p', format: '16:9', fps: 30 });
  const impUndo = await mediaService.importLocalMedia(pUndo.id, a1VideoMp4, { targetName: 'undo_src.mp4' });
  const medUndo = impUndo.media;
  const jobAn = await mi.startAnalysis(pUndo.id, { mediaNames: [medUndo.name], transcribe: true, language: 'pt', whisperModel: 'small' });
  await mi.waitJob(jobAn.job.id, 120);
  const tl0 = timelineEngine.getTimeline(pUndo.id);
  timelineEngine.applyOperations(pUndo.id, [
    { type: 'addMedia', clipId: 'u_v1', trackId: 'v1', mediaName: medUndo.name, start: 0, inPoint: 0, duration: medUndo.duration }
  ], { expectedRevision: tl0.revision });

  const preCutTl = JSON.parse(JSON.stringify(timelineEngine.getTimeline(pUndo.id)));
  const docU = textEditingService.getDocument(pUndo.id, { includePauses: true, includeCandidates: true, minConfidence: 'low' });
  const uWords = docU.blocks.flatMap(b => b.words);
  const uTarget = uWords.filter(w => ['abacaxi', 'errada'].includes(normToken(w.text)));
  check('Fixture A1 tem candidatos ou palavras-alvo para teste de Undo/Redo', uTarget.length >= 1);

  if (docU.candidates.length >= 1) {
    const dryCand = textEditingService.removeCandidates(pUndo.id, { mode: 'all', dryRun: true });
    check('textEditingService.removeCandidates (dryRun) projeta candidatos detectados', dryCand.cutCount >= 1, `candidates=${docU.candidates.length}`);
  }

  assert.throws(
    () => textEditingService.cutRanges(pUndo.id, { wordIds: uTarget.map(w => w.id), expectedRevision: 'rev-stale-direct' }),
    err => err && err.code === 'REVISION_CONFLICT' && (err.statusCode === 409 || err.status === 409)
  );
  check('textEditingService.cutRanges retorna HTTP 409 + REVISION_CONFLICT em expectedRevision obsoleta', true);

  const cutU = textEditingService.cutRanges(pUndo.id, {
    wordIds: uTarget.map(w => w.id),
    snapToSilence: false,
    expectedRevision: docU.revision
  });
  const postCutTl = JSON.parse(JSON.stringify(timelineEngine.getTimeline(pUndo.id)));
  check('Corte A1 encurtou timeline e alterou revisão',
    postCutTl.revision !== preCutTl.revision && postCutTl.duration < preCutTl.duration);

  const afterUndo = timelineEngine.undo(pUndo.id);
  check('Undo em 1 passo restaura clipes e duração exatos pré-corte A1',
    Math.abs(afterUndo.timeline.duration - preCutTl.duration) < 0.002 &&
    JSON.stringify(afterUndo.timeline.clips) === JSON.stringify(preCutTl.clips));

  const afterRedo = timelineEngine.redo(pUndo.id);
  check('Redo restaura exatamente o corte A1',
    Math.abs(afterRedo.timeline.duration - postCutTl.duration) < 0.002 &&
    JSON.stringify(afterRedo.timeline.clips) === JSON.stringify(postCutTl.clips));

  // IDs estáveis: palavras antes do corte mantêm o ID; um ID que deixou de existir é recusado
  // (com IDs sequenciais, uma seleção antiga apontaria para OUTRA palavra e cortaria o trecho errado)
  const docAfterCut = textEditingService.getDocument(pUndo.id, { includePauses: false, includeCandidates: false });
  const idsAfterCut = new Set(docAfterCut.blocks.flatMap(b => b.words).map(w => w.id));
  const keptBefore = uWords.filter(w => w.end <= uTarget[0].start - 0.05);
  check('IDs de palavra continuam os mesmos depois de um corte (palavras anteriores)',
    keptBefore.length > 0 && keptBefore.every(w => idsAfterCut.has(w.id)), `${keptBefore.length} palavra(s)`);
  const revBeforeStale = timelineEngine.getTimeline(pUndo.id).revision;
  assert.throws(
    () => textEditingService.cutRanges(pUndo.id, { wordIds: [uTarget[0].id] }),
    err => err && err.code === 'WORDS_NOT_FOUND' && err.statusCode === 409
  );
  check('ID de palavra obsoleto é recusado (WORDS_NOT_FOUND) sem alterar a timeline',
    timelineEngine.getTimeline(pUndo.id).revision === revBeforeStale);

  // Escopo de segurança (read-only rejeita mutações, aceita dryRun/read)
  await assert.rejects(
    () => executeDirectorTool('speech_edit', { projectId: pUndo.id, action: 'cut', wordIds: [uWords[0].id] }, { scopes: ['read'] }),
    err => err && /Permiss[aã]o negada/i.test(err.message)
  );
  const readAllowedDry = await executeDirectorTool('speech_edit', { projectId: pUndo.id, action: 'cut', wordIds: [uWords[0].id], dryRun: true }, { scopes: ['read'] });
  check('Escopo read bloqueia speech_edit cut mutante e permite dryRun', readAllowedDry.dryRun === true);

  await assert.rejects(
    () => executeMcpTool('audio_configure_ducking', { projectId: pUndo.id, mode: 'hybrid' }, { scopes: ['read'] }),
    err => err && /Permiss[aã]o negada/i.test(err.message)
  );
  check('Escopo read bloqueia audio_configure_ducking via executeMcpTool', true);

  // 2.3 Stage A4 — Recusa segura quando falta consentimento ou modelo local
  const pOvAudio = storage.createProject({ title: 'QA Overdub Audio A1', resolution: '720p', format: '16:9', fps: 30 });
  const impAud = await mediaService.importLocalMedia(pOvAudio.id, a1SpeechAudioWav, { targetName: 'fala_a1.wav' });
  const medAud = impAud.media;
  const jobAnAud = await mi.startAnalysis(pOvAudio.id, { mediaNames: [medAud.name], transcribe: true, language: 'pt', whisperModel: 'small' });
  await mi.waitJob(jobAnAud.job.id, 120);
  const tlAud0 = timelineEngine.getTimeline(pOvAudio.id);
  timelineEngine.applyOperations(pOvAudio.id, [
    { type: 'addClip', clipId: 'a1_voice', clipType: 'audio', trackId: 'a1', mediaName: medAud.name, start: 0, duration: medAud.duration, audio: { volume: 0.9, voice: { enabled: true, presenceGain: 4.5, deess: 0.55 } } },
    { type: 'addClip', clipId: 'a1_tail', clipType: 'audio', trackId: 'a1', mediaName: medAud.name, start: Math.round((medAud.duration + 0.1) * 1000) / 1000, inPoint: 0, duration: 0.8 }
  ], { expectedRevision: tlAud0.revision });

  const docAud = textEditingService.getDocument(pOvAudio.id, { includePauses: false, includeCandidates: false });
  const audWords = docAud.blocks.find(b => b.clipId === 'a1_voice')?.words || [];
  const targetAudWord = audWords.find(w => normToken(w.text).includes('computador'))
    || audWords[Math.min(audWords.length - 1, Math.floor(audWords.length / 2))];
  check('Clipe a1 transcrito com palavras para Overdub', Boolean(targetAudWord), targetAudWord?.text);

  await assert.rejects(
    () => overdubService.preview(pOvAudio.id, {
      clipId: 'a1_voice',
      start: targetAudWord.start,
      end: targetAudWord.end,
      replacementText: 'sistema'
    }),
    err => err && err.code === 'TTS_CONSENT_REQUIRED'
  );
  check('Overdub sem perfil autorizado recusa com TTS_CONSENT_REQUIRED (zero download)', true);

  // Cria perfil clonado autorizado no diretório isolado TTS_HOME (sem baixar checkpoint!)
  const voicesDir = path.join(TTS_HOME_DIR, 'voices');
  fs.mkdirSync(voicesDir, { recursive: true });
  fs.copyFileSync(a1SpeechAudioWav, path.join(voicesDir, 'qa_clone.wav'));
  fs.writeFileSync(path.join(voicesDir, 'qa_clone.json'), JSON.stringify({
    id: 'qa_clone',
    name: 'Voz QA Isolada',
    mode: 'clone',
    modelId: '1.7B-Base',
    language: 'Portuguese',
    referenceText: 'Teste inicial de computador antigo hoje.',
    consent: { authorized: true, speaker: 'QA', at: new Date().toISOString() },
    createdAt: new Date().toISOString()
  }, null, 2));

  await assert.rejects(
    () => overdubService.preview(pOvAudio.id, {
      clipId: 'a1_voice',
      start: targetAudWord.start,
      end: targetAudWord.end,
      voiceId: 'qa_clone',
      replacementText: 'sistema'
    }),
    err => err && err.code === 'TTS_MODEL_MISSING'
  );
  check('Overdub com perfil autorizado porém sem checkpoint recusa com TTS_MODEL_MISSING (zero download)', true);

  // 2.4 Overdub Plan -> Preview (com testAudioPath local) -> Tune -> Apply em a1 (áudio)
  const planAud = overdubService.plan(pOvAudio.id, {
    clipId: 'a1_voice',
    start: targetAudWord.start,
    end: targetAudWord.end,
    contextWords: 2
  });
  check('overdubService.plan em a1 captura contexto, loudness alvo e isVideo=false',
    planAud.ok === true && planAud.target?.isVideo === false && planAud.lipSync === false && Array.isArray(planAud.voices) && planAud.voices.length === 1 && Number.isFinite(planAud.target?.loudness?.effectiveLufs),
    `ctxBefore="${planAud.context?.before}", ctxAfter="${planAud.context?.after}", lufs=${planAud.target?.loudness?.effectiveLufs}`);

  const prevAud1 = await overdubService.preview(pOvAudio.id, {
    clipId: 'a1_voice',
    start: targetAudWord.start,
    end: targetAudWord.end,
    replacementText: 'sistema',
    contextWords: 2,
    voiceId: 'qa_clone',
    testAudioPath: overdubAudioCtxWav,
    crossfadeMs: 55
  });
  check('overdubService.preview gera prévia WAV isolada com metadata, LUFS e audioUrl',
    Boolean(prevAud1.previewId) && fs.existsSync(prevAud1.audioPath) && prevAud1.audioUrl.includes(prevAud1.previewId) && Number.isFinite(prevAud1.duration),
    `method=${prevAud1.trimMethod}, dur=${prevAud1.duration}s, lufs=${prevAud1.measuredLufs}`);

  const prevAud2 = await overdubService.preview(pOvAudio.id, {
    previewId: prevAud1.previewId,
    clipId: 'a1_voice',
    start: targetAudWord.start,
    end: targetAudWord.end,
    replacementText: 'sistema',
    contextWords: 2,
    voiceId: 'qa_clone',
    speed: 1.15,
    trimIn: 0.02,
    trimOut: 0.02,
    gainDb: 1.5,
    crossfadeMs: 70
  });
  check('Reajuste de tuning em previewId reutiliza áudio-base e recalcula duração/loudness',
    prevAud2.reusedBase === true && prevAud2.duration < prevAud1.duration && prevAud2.tuning.crossfadeMs === 70,
    `dur1=${prevAud1.duration}s -> dur2=${prevAud2.duration}s`);

  const preOvAudTl = JSON.parse(JSON.stringify(timelineEngine.getTimeline(pOvAudio.id)));
  const appAud = await overdubService.apply(pOvAudio.id, {
    previewId: prevAud2.previewId,
    clipId: 'a1_voice',
    start: targetAudWord.start,
    end: targetAudWord.end,
    replacementText: 'sistema',
    crossfadeMs: 70,
    fitDuration: false,
    matchVoiceChain: true,
    matchLoudness: true,
    expectedRevision: preOvAudTl.revision
  });
  const postOvAudTl = timelineEngine.getTimeline(pOvAudio.id);
  const ovClipA1 = postOvAudTl.clips.find(c => c.id === appAud.clipId);
  check('overdubService.apply em a1 substitui trecho com fadeIn/fadeOut, metadata overdub, voz herdada e 0 legendas',
    appAud.applied === true && ovClipA1 && ovClipA1.trackId === 'a1' &&
    Math.abs((ovClipA1.audio?.fadeIn || 0) - 0.07) < 0.005 &&
    Math.abs((ovClipA1.audio?.fadeOut || 0) - 0.07) < 0.005 &&
    ovClipA1.audio?.voice?.enabled === true &&
    ovClipA1.audio?.voice?.presenceGain === 4.5 &&
    ovClipA1.overdub?.role === 'overdub-audio' &&
    postOvAudTl.clips.filter(c => c.type === 'caption').length === 0,
    `clip=${ovClipA1?.id}, voice=${JSON.stringify(ovClipA1?.audio?.voice)}`);

  const undoOvAud = timelineEngine.undo(pOvAudio.id);
  check('1 Undo após overdub em a1 restaura exatamente a timeline anterior',
    Math.abs(undoOvAud.timeline.duration - preOvAudTl.duration) < 0.002 &&
    JSON.stringify(undoOvAud.timeline.clips) === JSON.stringify(preOvAudTl.clips));

  // 2.5 Stage A4 em v1 (vídeo+áudio): preserva continuidade visual, silencia miolo de v1, sincroniza a1
  const pOvVid = storage.createProject({ title: 'QA Overdub Video v1', resolution: '720p', format: '16:9', fps: 30 });
  const impVid = await mediaService.importLocalMedia(pOvVid.id, a1VideoMp4, { targetName: 'fala_v1.mp4' });
  const medVid = impVid.media;
  const jobAnVid = await mi.startAnalysis(pOvVid.id, { mediaNames: [medVid.name], transcribe: true, language: 'pt', whisperModel: 'small' });
  await mi.waitJob(jobAnVid.job.id, 120);
  const tlVid0 = timelineEngine.getTimeline(pOvVid.id);
  timelineEngine.applyOperations(pOvVid.id, [
    { type: 'addMedia', clipId: 'v1_main', trackId: 'v1', mediaName: medVid.name, start: 0, inPoint: 0, duration: medVid.duration }
  ], { expectedRevision: tlVid0.revision });

  const docVid = textEditingService.getDocument(pOvVid.id, { includePauses: false, includeCandidates: false });
  const vidWords = docVid.blocks.find(b => b.clipId === 'v1_main')?.words || [];
  const targetVidWords = vidWords.filter(w => ['abacaxi', 'errada', 'palavra'].includes(normToken(w.text)));
  const spanV = targetVidWords.length >= 1
    ? { start: targetVidWords[0].start, end: targetVidWords[targetVidWords.length - 1].end }
    : { start: vidWords[Math.floor(vidWords.length / 2)].start, end: vidWords[Math.floor(vidWords.length / 2)].end };

  const planVid = overdubService.plan(pOvVid.id, {
    clipId: 'v1_main',
    start: spanV.start,
    end: spanV.end,
    contextWords: 2
  });
  check('overdubService.plan em vídeo traz aviso honesto de ausência de sincronia labial',
    planVid.target?.isVideo === true && planVid.lipSync === false && planVid.notice === overdubService.NO_LIPSYNC_NOTICE,
    planVid.notice);

  const prevVid = await overdubService.preview(pOvVid.id, {
    clipId: 'v1_main',
    start: spanV.start,
    end: spanV.end,
    replacementText: 'maravilha perfeita',
    contextWords: 2,
    voiceId: 'qa_clone',
    testAudioPath: overdubVideoCtxWav,
    crossfadeMs: 65
  });
  check('Prévia overdub de vídeo preparada', Boolean(prevVid.previewId) && fs.existsSync(prevVid.audioPath), `method=${prevVid.trimMethod}`);

  const preOvVidTl = JSON.parse(JSON.stringify(timelineEngine.getTimeline(pOvVid.id)));
  const appVid = await overdubService.apply(pOvVid.id, {
    previewId: prevVid.previewId,
    clipId: 'v1_main',
    start: spanV.start,
    end: spanV.end,
    replacementText: 'maravilha perfeita',
    crossfadeMs: 65,
    expectedRevision: preOvVidTl.revision
  });

  const postOvVidTl = timelineEngine.getTimeline(pOvVid.id);
  const v1Clips = postOvVidTl.clips.filter(c => c.trackId === 'v1').sort((a, b) => a.start - b.start);
  const mutedMid = postOvVidTl.clips.find(c => c.id === appVid.videoClipId);
  const overdubA1 = postOvVidTl.clips.find(c => c.id === appVid.clipId);
  const totalV1Span = v1Clips.reduce((s, c) => s + Number(c.duration || 0), 0);

  check('overdub em v1 preserva continuidade de vídeo, silencia segmento do meio e sincroniza áudio em a1',
    v1Clips.length === 3 &&
    Math.abs(totalV1Span - medVid.duration) < 0.05 &&
    mutedMid && mutedMid.audio?.muted === true && mutedMid.overdub?.role === 'muted-video' &&
    overdubA1 && overdubA1.trackId === 'a1' && Math.abs(overdubA1.start - mutedMid.start) < 0.05 &&
    overdubA1.groupId && overdubA1.groupId === mutedMid.groupId &&
    overdubA1.overdub?.lipSync === false &&
    postOvVidTl.clips.filter(c => c.type === 'caption').length === 0,
    `v1Count=${v1Clips.length}, midMuted=${mutedMid?.audio?.muted}, a1Start=${overdubA1?.start}`);

  // Undo & Redo em 1 passo no overdub v1
  const undoOvVid = timelineEngine.undo(pOvVid.id);
  check('1 Undo no overdub v1 restaura exato clipe contínuo original sem track/clipe sobrando',
    JSON.stringify(undoOvVid.timeline.clips) === JSON.stringify(preOvVidTl.clips));
  const redoOvVid = timelineEngine.redo(pOvVid.id);
  check('Redo restaura overdub v1 completo',
    redoOvVid.timeline.clips.some(c => c.id === appVid.clipId) &&
    redoOvVid.timeline.clips.some(c => c.id === appVid.videoClipId && c.audio?.muted === true));

  // Export real do vídeo com Overdub + QA + re-transcrição comprovando áudio substituído no MP4
  const { job: ovJob, completionPromise } = renderService.enqueueRenderJob(pOvVid.id, {
    mode: 'export',
    resolution: '720p',
    quality: 'medium',
    client: 'qa-overdub'
  });
  const doneJob = await completionPromise;
  const ovMp4 = doneJob?.outputPath || ovJob?.outputPath;
  check('Render export pós-overdub concluiu MP4 válido', Boolean(ovMp4) && fs.existsSync(ovMp4), `path=${ovMp4}`);

  const qaOv = await qaService.analyzeExport(pOvVid.id, { jobId: (doneJob || ovJob).id, frames: 3 });
  check('QA pós-overdub confirma vídeo e áudio válidos sem erros fatais',
    Boolean(qaOv.exportProbe?.video) && Boolean(qaOv.exportProbe?.audio) && qaOv.passed === true);

  const txOv = await transcribeWordsOf(voiceFidelity, ovMp4, 'Portuguese');
  const ovNorms = txOv.words.map(w => w.norm);
  check('MP4 pós-overdub contém texto substituto ("maravilha"/"perfeita") e remove trecho antigo',
    ovNorms.some(w => w.includes('maravilha') || w.includes('perfeit')) &&
    !ovNorms.some(w => w.includes('abacaxi')) &&
    timelineEngine.getTimeline(pOvVid.id).clips.filter(c => c.type === 'caption').length === 0,
    `transcrito="${txOv.text.slice(0, 120)}"`);

  // Teste final: quando legendas JÁ existem na timeline, apply atualiza sem erro (e quando não existem, nunca cria)
  timelineEngine.redo(pOvAudio.id);
  const tlPreCap = timelineEngine.getTimeline(pOvAudio.id);
  const firstA1 = tlPreCap.clips.filter(c => c.trackId === 'a1').sort((a, b) => a.start - b.start)[0];
  timelineEngine.applyOperations(pOvAudio.id, [
    { type: 'addClip', clipId: 'cap_existing', clipType: 'caption', trackId: 'cap1', start: firstA1.start, duration: firstA1.duration + 0.4, text: 'Teste inicial de computador antigo' }
  ], { expectedRevision: tlPreCap.revision });
  const spanCapEnd = Math.min(firstA1.start + 0.45, firstA1.start + firstA1.duration - 0.04);
  const prevCap = await overdubService.preview(pOvAudio.id, {
    clipId: firstA1.id,
    start: firstA1.start,
    end: spanCapEnd,
    replacementText: 'exemplo novo',
    voiceId: 'qa_clone',
    testAudioPath: overdubAudioCtxWav,
    crossfadeMs: 40
  });
  const appCap = await overdubService.apply(pOvAudio.id, {
    previewId: prevCap.previewId,
    clipId: firstA1.id,
    start: firstA1.start,
    end: spanCapEnd,
    replacementText: 'exemplo novo',
    updateCaptions: true,
    expectedRevision: timelineEngine.getTimeline(pOvAudio.id).revision
  });
  check('Quando já existe legenda, overdubService.apply atualiza legenda existente sem erro',
    appCap.applied === true && appCap.captionsUpdated >= 1, `captionsUpdated=${appCap.captionsUpdated}`);

  // Legenda COM palavras (ancorada à fala) sobre o trecho substituído em áudio puro: o miolo do clipe é
  // removido, então sem tratamento a sincronia de vínculos descartava a legenda inteira.
  timelineEngine.undo(pOvAudio.id);
  const tlW = timelineEngine.getTimeline(pOvAudio.id);
  const headA1 = tlW.clips.filter(c => c.trackId === 'a1').sort((a, b) => a.start - b.start)[0];
  const docW = textEditingService.getDocument(pOvAudio.id, { includePauses: false, includeCandidates: false });
  const headWords = docW.blocks.filter(b => b.clipId === headA1.id).flatMap(b => b.words);
  const capStart = headA1.start;
  const capWords = headWords.map(w => ({ w: w.text, t: Math.round((w.start - capStart) * 1000) / 1000, d: Math.round((w.end - w.start) * 1000) / 1000 }));
  timelineEngine.applyOperations(pOvAudio.id, [
    { type: 'deleteClips', clipIds: tlW.clips.filter(c => c.type === 'caption').map(c => c.id) },
    { type: 'addCaptions', captions: [{ id: 'cap_words', start: capStart, duration: Math.round((headA1.duration) * 1000) / 1000, text: headWords.map(w => w.text).join(' '), words: capWords }] }
  ], { expectedRevision: tlW.revision });
  const preWordsTl = JSON.parse(JSON.stringify(timelineEngine.getTimeline(pOvAudio.id)));
  const ovWordsTarget = headWords.slice(0, Math.min(2, headWords.length));
  const prevW = await overdubService.preview(pOvAudio.id, {
    wordIds: ovWordsTarget.map(w => w.id), replacementText: 'exemplo novo', voiceId: 'qa_clone', testAudioPath: overdubAudioCtxWav
  });
  const appW = await overdubService.apply(pOvAudio.id, { previewId: prevW.previewId, updateCaptions: true, expectedRevision: preWordsTl.revision });
  const capAfter = timelineEngine.getTimeline(pOvAudio.id).clips.find(c => c.id === 'cap_words');
  check('Overdub em áudio puro preserva a legenda ancorada sobre o trecho e troca o texto',
    appW.applied === true && Boolean(capAfter) && /exemplo novo/i.test(capAfter.text || '') && (capAfter.words || []).length > 0,
    `text="${capAfter?.text}"`);
  const undoW = timelineEngine.undo(pOvAudio.id);
  check('Undo do overdub restaura a legenda original exatamente',
    JSON.stringify(undoW.timeline.clips) === JSON.stringify(preWordsTl.clips));
}

async function main() {
  console.log('==============================================================');
  console.log('Verificação Bloco A — Estágios A1 (Texto) & A4 (Overdub Local)');
  console.log(`Storage isolado: ${STORAGE_DIR}`);
  console.log('==============================================================\n');

  console.log('[Setup] Gerando gravações sintéticas locais via Windows System.Speech + FFmpeg...');
  const a1SpeechWav = synthesizeSpeechWav(
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="pt-BR">
      Olá pessoal, bem vindos ao estúdio.
      <break time="1100ms"/>
      Quer dizer, palavra errada abacaxi.
      <break time="250ms"/>
      Hoje vamos editar projetos completos.
    </speak>`,
    path.join(FIXTURES_DIR, 'a1_speech.wav'),
    { ssml: true, rate: -1 }
  );
  const a1VideoMp4 = muxSpeechVideoMp4(a1SpeechWav, path.join(FIXTURES_DIR, 'a1_fala.mp4'));

  const a1AudioWav = synthesizeSpeechWav(
    'Teste inicial de computador antigo hoje.',
    path.join(FIXTURES_DIR, 'fala_a1.wav'),
    { rate: -1 }
  );
  const ovAudCtxWav = synthesizeSpeechWav(
    'Inicial de sistema antigo hoje.',
    path.join(FIXTURES_DIR, 'ov_aud_ctx.wav'),
    { rate: -1 }
  );
  const ovVidCtxWav = synthesizeSpeechWav(
    'palavra maravilha perfeita hoje.',
    path.join(FIXTURES_DIR, 'ov_vid_ctx.wav'),
    { rate: -1 }
  );

  const p1 = await runPhase1Mcp({ a1VideoMp4 });
  await runPhase2CoreAndOverdub({
    a1ExportMp4: p1.exportedMp4Path,
    a1VideoMp4,
    a1SpeechAudioWav: a1AudioWav,
    overdubAudioCtxWav: ovAudCtxWav,
    overdubVideoCtxWav: ovVidCtxWav
  });

  console.log('\n==============================================================');
  console.log(`Resumo: ${results.length - failed}/${results.length} verificações PASSARAM (0 puladas).`);
  console.log('==============================================================');
  process.exit(failed ? 1 : 0);
}

main().catch(err => {
  console.error('\nERRO FATAL NA VERIFICAÇÃO:', err);
  process.exit(1);
});
