#!/usr/bin/env node
'use strict';

/**
 * Aceite da produção autônoma por MCP.
 *
 * Este script faz o papel de um cliente MCP externo de verdade: abre o servidor por stdio com o
 * SDK oficial (`Client` + `StdioClientTransport`) e produz um vídeo usando SOMENTE chamadas de tool.
 * As decisões "editoriais" aqui são regras fixas e simples (não há modelo de IA): o objetivo é provar
 * que o ciclo completo funciona pelo protocolo, não avaliar qualidade criativa.
 *
 * Cenários cobertos:
 *   1. principal    — projeto → análise → consulta → plano → aplicação → revisão → correção → exportação
 *   2. recuperação  — a conexão cai depois do planejamento; uma nova sessão retoma pelos IDs persistidos
 *   3. sincronização — o que o MCP altera aparece na API da interface web e vice-versa
 *
 * Uso:
 *   node scripts/verify/agent-production-acceptance.js --media <pasta com gravações> [--storage <pasta>] [--port 4199]
 *
 * O armazenamento usado é isolado (pasta temporária por padrão): seus projetos reais não são tocados
 * e as gravações de origem são apenas copiadas, nunca alteradas.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const ROOT = path.resolve(__dirname, '../..');
const argv = process.argv.slice(2);
const arg = (name, fallback = null) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : fallback; };
const mediaDir = arg('media');
const storageDir = path.resolve(arg('storage') || fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-acceptance-')));
const port = Number(arg('port', 4199));

if (!mediaDir || !fs.existsSync(mediaDir)) {
  console.error('Informe --media <pasta com arquivos de vídeo/áudio/imagem para o teste>.');
  process.exit(2);
}

const env = { ...process.env, CREATIVE_STUDIO_STORAGE: storageDir, MCP_CLIENT_NAME: 'acceptance-mcp-client' };
const calls = [];
const checks = [];
let client = null;

function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`  ${ok ? '✔' : '✘'} ${name}${detail ? ` — ${detail}` : ''}`);
  return ok;
}

async function connect() {
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, 'src', 'mcp', 'stdio.js')], env, cwd: ROOT, stderr: 'inherit' });
  client = new Client({ name: 'acceptance-mcp-client', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  return client;
}

/** Chama uma tool MCP e devolve { data (JSON do texto), images (conteúdos de imagem), isError }. */
async function call(name, args = {}, { allowError = false } = {}) {
  const t0 = Date.now();
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 15 * 60 * 1000 });
  const text = res.content.find(c => c.type === 'text')?.text || '{}';
  const images = res.content.filter(c => c.type === 'image');
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  calls.push({ tool: name, ms: Date.now() - t0, isError: Boolean(res.isError), bytes: text.length, images: images.length });
  if (res.isError && !allowError) throw new Error(`${name} falhou: ${data.message || text}`);
  return { data, images, isError: Boolean(res.isError) };
}

function rest(method, url, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(`http://127.0.0.1:${port}${url}`, { method, headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {} }, res => {
      let buf = '';
      res.on('data', d => { buf += d; });
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(buf) }); } catch { resolve({ status: res.statusCode, body: buf }); } });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitForServer() {
  for (let i = 0; i < 60; i++) {
    try { const r = await rest('GET', '/api/status'); if (r.status === 200) return true; } catch {}
    await new Promise(r => setTimeout(r, 500));
  }
  return false;
}

async function main() {
  console.log(`Armazenamento isolado: ${storageDir}`);
  console.log(`Mídias de teste: ${path.resolve(mediaDir)}\n`);

  /* ================================================================ 1. conhecer o projeto */
  console.log('A. Conectar e conhecer o projeto');
  await connect();
  const tools = (await client.listTools()).tools.map(t => t.name);
  const required = ['media_analyze_project', 'media_get_analysis_status', 'media_list_segments', 'media_get_segment', 'media_get_storyboard', 'media_get_transcript_range', 'media_search_transcript', 'media_get_audio_events', 'media_get_visual_events', 'media_get_frame', 'media_tag_segments', 'creative_plan_create', 'creative_plan_get', 'creative_plan_update', 'creative_plan_validate', 'creative_plan_apply', 'production_get_status'];
  // a lista pública agrupa as internas por área (media, plan, project…): cada uma precisa ter uma ação pública
  const { AREAS } = require(require('path').join(__dirname, '../..', 'src/mcp/surface'));
  const reachable = new Set(AREAS.filter(a => tools.includes(a.name)).flatMap(a => Object.values(a.actions).map(x => x.tool)).filter(Boolean));
  check('tools de inteligência, plano e produção anunciadas', required.every(t => reachable.has(t)), `${tools.length} tools; faltando: ${required.filter(t => !reachable.has(t)).join(', ') || 'nenhuma'}`);

  const { data: created } = await call('project_create', { title: 'Aceite · Produção por agente', format: '16:9', resolution: '720p', fps: 30, targetDurationSeconds: 20 });
  const projectId = created.project.id;
  const files = fs.readdirSync(mediaDir).filter(f => /\.(mp4|mov|mkv|webm|mp3|wav|m4a|png|jpg|jpeg)$/i.test(f));
  for (const f of files) await call('media_import', { projectId, filePath: path.join(path.resolve(mediaDir), f) });
  const { data: mediaList } = await call('media_list', { projectId });
  check('projeto criado e gravações importadas', mediaList.medias.length === files.length, `${mediaList.medias.length} mídia(s) em ${projectId}`);
  const { data: tl0 } = await call('timeline_get', { projectId });
  check('timeline inicial consultada', tl0.revision === 'revision-1' && tl0.clips.length === 0, tl0.revision);

  /* ================================================================ 2. analisar */
  console.log('\nB. Analisar o material');
  let { data: an } = await call('media_analyze_project', { projectId, language: 'auto', waitSeconds: 60 });
  const analysisJobId = an.job.id;
  let guard = 0;
  let status = null;
  while (guard++ < 60) {
    status = (await call('media_get_analysis_status', { projectId, waitSeconds: 30 })).data;
    if (status.status !== 'running') break;
  }
  check('análise concluída como job assíncrono', status.status === 'ready', `${status.analyzedCount}/${status.mediaCount} mídias, ${status.totalSegments} segmentos, whisper=${status.whisperAvailable}`);

  const { data: segs } = await call('media_list_segments', { projectId, limit: 100 });
  check('índice de segmentos com IDs estáveis e timecodes', segs.total > 0 && segs.segments.every(s => /^seg-/.test(s.id) && s.end >= s.start), `${segs.total} segmento(s)`);
  const speech = segs.segments.filter(s => s.kind === 'speech');
  const visuals = segs.segments.filter(s => s.kind === 'visual' && s.usable !== false && !(s.issues || []).includes('static_image'));
  const audios = segs.segments.filter(s => s.kind === 'audio');
  const firstVideo = mediaList.medias.find(m => m.kind === 'video');

  const sb = await call('media_get_storyboard', { projectId, mediaName: firstVideo.name, maxFrames: 6 });
  check('storyboard devolvido como imagem do protocolo', sb.images.length === 1 && sb.images[0].mimeType === 'image/jpeg' && sb.data.frames.length > 0, `${sb.data.frames.length} quadro(s), imagem de ${Math.round(sb.images[0]?.data.length * 0.75 / 1024)} KB`);
  const fr = await call('media_get_frame', { projectId, mediaName: firstVideo.name, time: 1.0, width: 480 });
  check('quadro específico da gravação', fr.images.length === 1, `t=${fr.data.time}s`);
  const { data: ve } = await call('media_get_visual_events', { projectId, mediaName: firstVideo.name });
  check('eventos visuais (cenas, resolução, FPS)', ve.available && ve.info.width > 0 && ve.summary.sceneCount >= 1, `${ve.info.width}x${ve.info.height} @ ${ve.info.fps}fps, ${ve.summary.sceneCount} cena(s)`);

  if (speech.length) {
    const sm = speech[0].media;
    const { data: tr } = await call('media_get_transcript_range', { projectId, mediaName: sm, start: 0, end: 30, words: true });
    check('transcrição por intervalo com tempos por palavra', tr.available && tr.utterances.length > 0 && tr.words.length > 0, `"${tr.utterances[0].text.slice(0, 50)}…" (${tr.words.length} palavras)`);
    const term = tr.words.find(w => w.w.replace(/[^\p{L}]/gu, '').length > 5)?.w.replace(/[^\p{L}]/gu, '') || tr.words[0].w;
    const { data: found } = await call('media_search_transcript', { projectId, query: term });
    check('busca de termo na fala', found.totalMatches > 0 && found.matches[0].segmentId, `"${term}" em ${found.matches[0]?.start}s`);
    const { data: ae } = await call('media_get_audio_events', { projectId, mediaName: sm });
    check('eventos de áudio (silêncio, pausas, loudness)', ae.available && ae.summary.loudness.integratedLufs !== null, `${ae.summary.loudness.integratedLufs} LUFS, ${ae.total} evento(s), ${ae.summary.removablePauses.count} pausa(s) cortável(is)`);
  } else {
    check('transcrição disponível', false, 'nenhuma fala detectada (Faster-Whisper ausente ou mídia sem fala): legendas e busca não foram exercitadas');
  }

  // o "agente" registra sua leitura editorial no índice
  const tagItems = [
    ...speech.map((s, i) => ({ segmentId: s.id, tags: ['fala', i === 0 ? 'abertura' : 'desenvolvimento'], role: i === 0 ? 'hook' : 'development', description: `Trecho falado ${i + 1}` })),
    ...visuals.slice(0, 2).map(s => ({ segmentId: s.id, tags: ['b-roll'], role: 'broll', description: 'Imagem de apoio' }))
  ];
  if (tagItems.length) {
    const { data: tg } = await call('media_tag_segments', { projectId, segments: tagItems });
    const { data: tagged } = await call('media_list_segments', { projectId, tagged: true });
    check('anotações editoriais gravadas e consultáveis', tg.ok && tagged.total === tagItems.length, `${tagged.total} segmento(s) anotado(s)`);
  }
  const { data: segDetail } = await call('media_get_segment', { projectId, segmentId: (speech[0] || segs.segments[0]).id, words: true });
  check('detalhe de segmento', segDetail.id && segDetail.media && Array.isArray(segDetail.frames), `${segDetail.kind} ${segDetail.start}–${segDetail.end}s`);

  /* ================================================================ 3. planejar */
  console.log('\nC. Planejar');
  const aRoll = speech.length ? speech : visuals.slice(0, 1);
  const bRoll = visuals.filter(v => !aRoll.some(a => a.media === v.media));
  const music = audios.find(a => (a.hints || []).includes('music-like')) || audios[0] || null;
  const image = segs.segments.find(s => s.kind === 'image');
  const structure = [
    {
      id: 'abertura', role: 'hook', title: 'Abertura', purpose: 'Apresentar o assunto',
      items: aRoll.slice(0, 1).map(s => ({ id: 'a1', segmentId: s.id, trimPauses: true, title: { text: 'Phanes', preset: 'cinematic', duration: 2.5 }, rationale: 'Primeira fala apresenta o tema', broll: bRoll[0] ? [{ segmentId: bRoll[0].id, at: 1.2, duration: 1.5 }] : [] }))
    },
    {
      id: 'meio', role: 'development', title: 'Desenvolvimento',
      items: aRoll.slice(1).map((s, i) => ({ id: `d${i + 1}`, segmentId: s.id, transition: i === 0 ? { type: 'dissolve', duration: 0.4 } : undefined, rationale: 'Sequência da explicação' }))
    },
    {
      id: 'fecho', role: 'outro', title: 'Encerramento',
      items: [
        ...(bRoll[1] || bRoll[0] ? [{ id: 'f1', segmentId: (bRoll[1] || bRoll[0]).id, sourceIn: 0.5, sourceOut: 3.5, muted: true, transition: { type: 'fade', duration: 0.5 }, rationale: 'Imagem final de apoio' }] : []),
        ...(image ? [{ id: 'f2', segmentId: image.id, duration: 1.5, framing: { fit: 'contain', scale: 0.5 }, rationale: 'Assinatura visual' }] : [])
      ]
    }
  ].filter(b => b.items.length);

  const planInput = {
    projectId, planId: 'plano-aceite', title: 'Vídeo de aceite', objective: 'Demonstrar o ciclo completo de produção por MCP', audience: 'Equipe técnica',
    format: { aspectRatio: '16:9', resolution: '720p', fps: 30, targetDuration: 18 },
    structure,
    audio: music ? [{ id: 'trilha', role: 'music', segmentId: music.id, start: 0, volume: 0.25, fadeOut: 1.5 }] : [],
    titles: [{ id: 'final', text: 'Obrigado por assistir', preset: 'minimal', atBeat: 'fecho', offset: 0.3, duration: 2 }],
    captions: { mode: speech.length ? 'transcript' : 'none', stylePreset: 'caption', maxChars: 38, reason: 'Aceitação de produção: legendas fazem parte do pedido' },
    rationale: 'Fala como fio condutor, imagens de apoio sobre a fala e música discreta com ducking.',
    review: { maxCycles: 2 }
  };
  const { data: pc } = await call('creative_plan_create', planInput);
  check('plano criativo persistido', pc.created && pc.plan.id === 'plano-aceite' && pc.plan.revision === 1, `${pc.plan.structure.length} beat(s)`);

  // um plano que inventa arquivo/timecode precisa ser recusado
  await call('creative_plan_create', { projectId, planId: 'plano-invalido', title: 'Inválido', structure: [{ items: [{ mediaName: 'arquivo-que-nao-existe.mp4', start: 0, end: 5 }, { mediaName: firstVideo.name, start: 0, end: firstVideo.duration + 500 }] }] });
  const { data: bad } = await call('creative_plan_validate', { projectId, planId: 'plano-invalido' });
  const badApply = await call('creative_plan_apply', { projectId, planId: 'plano-invalido' }, { allowError: true });
  check('plano com arquivo/timecode inexistente é recusado', !bad.valid && bad.errors.some(e => e.code === 'MEDIA_NOT_FOUND') && bad.errors.some(e => e.code === 'TIMECODE_OUT_OF_RANGE') && badApply.isError, bad.errors.map(e => e.code).join(', '));

  const { data: val } = await call('creative_plan_validate', { projectId, planId: 'plano-aceite' });
  check('plano validado contra mídias e timecodes reais', val.valid, `estimativa ${val.estimate.duration}s, ${val.warningCount} aviso(s)${val.errors.length ? ` — ERROS: ${val.errors.map(e => e.message).join(' | ')}` : ''}`);

  /* ================================================================ recuperação */
  console.log('\nR. Recuperação: a conexão cai depois do planejamento');
  await client.close();
  await new Promise(r => setTimeout(r, 800));
  await connect();
  const { data: rec } = await call('production_get_status', { projectId });
  check('nova sessão recupera fase, plano e análise pelos IDs persistidos', rec.phase === 'needs_apply' && rec.plans.some(p => p.id === 'plano-aceite' && p.valid === true) && rec.analysis.status === 'ready', `fase=${rec.phase}; próximo: ${rec.nextSuggestedStep}`);
  const { data: again } = await call('media_analyze_project', { projectId, waitSeconds: 30 });
  check('análise reaproveitada do cache (nada reprocessado)', again.job.cached === true && again.job.id !== analysisJobId && again.job.items.every(i => i.status === 'cached'), again.job.step);
  const { data: tagsKept } = await call('media_list_segments', { projectId, tagged: true });
  check('anotações editoriais preservadas', tagsKept.total === tagItems.length, `${tagsKept.total} anotação(ões)`);

  /* ================================================================ 4. montar */
  console.log('\nD. Montar a timeline a partir do plano');
  const { data: dry } = await call('creative_plan_apply', { projectId, planId: 'plano-aceite', dryRun: true });
  const { data: ap } = await call('creative_plan_apply', { projectId, planId: 'plano-aceite', expectedRevision: 'revision-1', clearTimeline: true });
  check('plano aplicado em uma única transação de timeline', ap.applied && ap.previousRevision === 'revision-1' && ap.revision === 'revision-2' && ap.operationsApplied === dry.operationCount, `${ap.operationsApplied} operações → ${ap.revision}; ${JSON.stringify(ap.created)}`);
  const { data: tl1 } = await call('timeline_get', { projectId });
  const planClips = tl1.clips.filter(c => c.id.startsWith('plano-aceite.'));
  check('timeline real, editável, com IDs determinísticos', planClips.length === tl1.clips.length && tl1.clips.some(c => c.trackId === 'v1') && tl1.markers.length >= structure.length, `${tl1.clips.length} clipes, ${tl1.markers.length} marcadores, ${tl1.duration}s`);
  const { data: ap2 } = await call('creative_plan_apply', { projectId, planId: 'plano-aceite' });
  const { data: tl1b } = await call('timeline_get', { projectId });
  check('reaplicar o mesmo plano é idempotente', ap2.alreadyApplied === true && tl1b.revision === tl1.revision, ap2.note);
  const stale = await call('timeline_apply_operations', { projectId, expectedRevision: 'revision-1', operations: [{ type: 'addMarker', time: 1, label: 'conflito' }] }, { allowError: true });
  check('controle de revisão recusa edição sobre revisão antiga', stale.isError && stale.data.code === 'REVISION_CONFLICT', stale.data.message);

  /* ================================================================ 5. revisar e refinar */
  console.log('\nE. Revisar e corrigir');
  // erro proposital, como um agente faria ao experimentar: um título grande demais para o quadro
  const { data: tx } = await call('timeline_add_text', { projectId, text: 'UM TÍTULO PROPOSITALMENTE LONGO DEMAIS PARA CABER', preset: 'cinematic', start: 5, duration: 2, style: { fontSize: 140, maxWidth: 1 }, transform: { x: 500 } });
  const { data: qa1 } = await call('qa_analyze_project', { projectId, reviewCycle: true });
  const textIssue = qa1.issues.find(i => i.code === 'TEXT_OUT_OF_FRAME');
  check('revisão técnica aponta problema com tempo, severidade e correção sugerida', Boolean(textIssue && textIssue.timeRange && textIssue.severity && textIssue.suggestedOperation), `${qa1.issues.length} problema(s): ${[...new Set(qa1.issues.map(i => `${i.severity}:${i.code}`))].join(', ')}`);
  check('sem nota fictícia de qualidade/retenção', qa1.technicalComplianceScore === undefined && qa1.review.cycle === 1, `ciclo ${qa1.review.cycle}/${qa1.review.maxCycles}`);
  const frames = await call('render_frame', { projectId, times: [0.5, 2, 5.5, Math.max(0, tl1.duration - 1)] });
  check('quadros da timeline editada sem exportar o vídeo', frames.images.length === 1 && frames.data.frameCount === 4, `folha ${frames.data.sheet.width}x${frames.data.sheet.height}`);

  // correção em lote: remove o título com problema e aplica as operações sugeridas que forem seguras
  const fixes = [{ type: 'deleteClips', clipIds: [textIssue.clipId] }];
  for (const i of qa1.issues) if (i.code === 'SPEECH_CUT_MID_WORD' && i.suggestedOperation) fixes.push({ ...i.suggestedOperation, ripple: false });
  const { data: fixed } = await call('timeline_apply_operations', { projectId, expectedRevision: tx.revision, operations: fixes, summary: 'Correções da revisão técnica' });
  const pv = await call('render_preview', { projectId, range: { start: 0, end: Math.min(4, tl1.duration) }, waitSeconds: 300 });
  check('preview de um trecho curto (sem exportar tudo)', pv.data.finished && pv.data.job.status === 'completed' && pv.data.job.range.end <= 4, `${pv.data.job.outputName} em ${pv.data.job.renderSeconds}s`);
  const qa2 = await call('qa_analyze_export', { projectId, jobId: pv.data.job.id });
  check('inspeção do preview com quadros para revisão visual', qa2.data.validVideo && qa2.images.length === 1 && !qa2.data.issues.some(i => i.code === 'TEXT_OUT_OF_FRAME'), `ciclo ${qa2.data.review.cycle}/${qa2.data.review.maxCycles}, limite atingido=${qa2.data.review.limitReached}; erros=${qa2.data.metrics.errorCount}`);
  check('limite padrão de dois ciclos de revisão informado ao cliente', qa2.data.review.limitReached === true && qa2.data.review.maxCycles === 2, qa2.data.review.guidance);
  const overCycle = await call('qa_analyze_project', { projectId, reviewCycle: true }, { allowError: true });
  check('servidor bloqueia novo ciclo de revisão após atingir maxCycles (REVIEW_CYCLE_LIMIT_REACHED)', overCycle.isError && overCycle.data.code === 'REVIEW_CYCLE_LIMIT_REACHED', overCycle.data.message);

  /* ================================================================ 6. exportar */
  console.log('\nF. Exportar');
  const ex = await call('render_export', { projectId, resolution: '720p', quality: 'medium', waitSeconds: 600 });
  check('exportação final concluída', ex.data.finished && ex.data.job.status === 'completed', `${ex.data.job.outputName} · ${ex.data.job.encoder} · ${ex.data.job.renderSeconds}s`);
  const qa3 = await call('qa_analyze_export', { projectId, jobId: ex.data.job.id, reviewCycle: false });
  const probe = qa3.data.exportProbe;
  const { data: tlF } = await call('timeline_get', { projectId });
  check('vídeo exportado é válido (vídeo + áudio, duração da timeline)', qa3.data.validVideo && probe.video && probe.audio && Math.abs(probe.duration - tlF.duration) < 0.3 && fs.existsSync(qa3.data.exportPath) && probe.bytes > 50000, `${probe.width}x${probe.height}, ${probe.duration.toFixed(2)}s (timeline ${tlF.duration}s), ${Math.round(probe.bytes / 1024)} KB, ${qa3.data.exportAudio.integratedLufs} LUFS`);
  check('exportação sem erros bloqueantes', qa3.data.passed, qa3.data.issues.filter(i => i.severity !== 'info').map(i => `${i.severity}:${i.code}@${i.timeRange?.[0]}`).join(', ') || 'nenhum erro ou aviso');
  const { data: fin } = await call('production_get_status', { projectId });
  check('resultado final reúne vídeo, timeline, plano, histórico e revisão', fin.phase === 'exported' && fin.finalVideo?.matchesCurrentTimeline && fin.plans.some(p => p.status === 'applied') && fin.review.history.length === 2 && fin.recentActivity.length > 5, `fase=${fin.phase}; ${fin.finalVideo?.fileName}`);
  const { data: hist } = await call('timeline_get_history', { projectId });
  check('histórico de alterações consultável', hist.revisions.length >= 4, `${hist.revisions.length} revisões`);

  /* ================================================================ sincronização */
  console.log('\nS. Sincronização com a interface web');
  const web = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env: { ...env, PORT: String(port) }, cwd: ROOT, stdio: 'ignore' });
  try {
    check('servidor web iniciado sobre o mesmo armazenamento', await waitForServer(), `porta ${port}`);
    const webTl = await rest('GET', `/api/projects/${projectId}/timeline`);
    check('alterações feitas por MCP aparecem na API da interface', webTl.body.revision === tlF.revision && webTl.body.clips.length === tlF.clips.length, `${webTl.body.revision}, ${webTl.body.clips.length} clipes`);
    const prod = await rest('GET', `/api/projects/${projectId}/production`);
    check('painel "Produção por Agente" recebe plano, operações e export', prod.body.phase === 'exported' && prod.body.recentActivity.some(a => a.tool === 'creative_plan_apply') && prod.body.finalVideo, `${prod.body.recentActivity.length} operações registradas`);
    const intel = await rest('GET', `/api/projects/${projectId}/intelligence/segments?limit=5`);
    check('painel "Inteligência de Mídia" recebe os segmentos', intel.body.total === segs.total, `${intel.body.total} segmento(s)`);
    const manual = await rest('POST', `/api/projects/${projectId}/timeline/operations`, { expectedRevision: tlF.revision, operations: [{ type: 'addMarker', time: 2, label: 'Ajuste manual', category: 'editorial' }], client: 'web-ui' });
    const { data: tlAfter } = await call('timeline_get', { projectId });
    check('alteração manual da interface é vista pelas consultas MCP seguintes', manual.status === 200 && tlAfter.revision === manual.body.revision && tlAfter.markers.some(m => m.label === 'Ajuste manual') && tlAfter.updatedBy === 'web-ui', `${tlAfter.revision} por ${tlAfter.updatedBy}`);
    const { data: st2 } = await call('production_get_status', { projectId });
    check('export antigo deixa de ser tratado como atual após a edição manual', st2.finalVideo && st2.finalVideo.matchesCurrentTimeline === false && st2.phase !== 'exported', `fase=${st2.phase}`);
  } finally {
    web.kill();
  }

  await client.close();

  /* ================================================================ relatório */
  const failed = checks.filter(c => !c.ok);
  const byTool = {};
  for (const c of calls) byTool[c.tool] = (byTool[c.tool] || 0) + 1;
  const report = {
    ranAt: new Date().toISOString(), client: 'SDK oficial @modelcontextprotocol/sdk (Client + StdioClientTransport) → node src/mcp/stdio.js',
    storage: storageDir, projectId, finalVideo: qa3.data.exportPath,
    mediaUsed: files, passed: failed.length === 0, checks,
    mcpCalls: { total: calls.length, byTool, errorsExpected: calls.filter(c => c.isError).length, largestResponseBytes: Math.max(...calls.map(c => c.bytes)) },
    note: 'Decisões editoriais deste roteiro são regras fixas. A qualidade editorial com um agente de IA real e gravações reais não é avaliada aqui.'
  };
  const reportFile = path.join(storageDir, 'acceptance-report.json');
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 2));
  console.log(`\n${checks.length - failed.length}/${checks.length} verificações aprovadas · ${calls.length} chamadas MCP · maior resposta ${Math.round(report.mcpCalls.largestResponseBytes / 1024)} KB`);
  console.log(`Vídeo final: ${qa3.data.exportPath}`);
  console.log(`Relatório:   ${reportFile}`);
  process.exit(failed.length ? 1 : 0);
}

main().catch(async err => {
  console.error('\nFalha no aceite:', err.stack || err.message);
  try { await client?.close(); } catch {}
  process.exit(1);
});
