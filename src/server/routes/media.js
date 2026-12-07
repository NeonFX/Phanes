'use strict';
// Mídia e o resto do fluxo: voz, organizador, publicação, acabamento, áudio, mídia, upload, banco de imagens, jobs,
// saídas e aprovações.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const { storage, timelineEngine, mediaService, renderService, mediaIntelligenceService } = require('../../core');
const { uid, safeId, cleanFileName } = require('../../core/lib/ids');
const { getDesktopSettings } = require('../../core/lib/desktop-settings');
const { writeFailure: storageWriteFailure } = require('../../core/lib/atomic-fs');
const { migrationService } = require('../../core/project/migration-service');
const { MAX_UPLOAD_BYTES, SUPPORTED_UPLOAD_RE } = require('../config');
const { sendJson, sendError, readJsonBody, mapErrorStatus, streamFileWithRange, NEXT } = require('../respond');
const { buildRenderEnqueueOptions } = require('../jobs');

/**
 * Ações da página Publicação. Quem chama esta rota é a interface local, então o ator é o usuário:
 * só aqui existem conectar conta, aprovar, recusar, mudar a data de um vídeo enviado e remover.
 */
async function handlePublishingAction(body) {
  const publishing = require('../../core/publishing/publishing');
  const who = publishing.HUMAN;
  const { action, id, ...args } = body && typeof body === 'object' ? body : {};
  switch (action) {
    case 'save-client': return publishing.saveClient(args.provider, { clientId: args.clientId, clientSecret: args.clientSecret }, who);
    case 'remove-client': return publishing.removeClient(args.provider, who);
    case 'connect-start': return publishing.startConnect(args.provider, { manage: args.manage !== false, analytics: args.analytics !== false }, who);
    case 'connect-status': return publishing.connectStatus(args.connectId, who);
    case 'connect-cancel': return publishing.cancelConnect(args.connectId, who);
    case 'disconnect': return publishing.disconnect(args.accountId, who);
    case 'sources': return publishing.listSources({ projectId: args.projectId, limit: args.limit });
    case 'defaults': return publishing.defaultsFor({ projectId: args.projectId, accountId: args.accountId, provider: args.provider });
    case 'account-defaults': return publishing.setAccountDefaults(args.accountId, args, who);
    case 'playlists': return publishing.listPlaylists(args.accountId, { refresh: args.refresh === true });
    case 'settings': return publishing.setSettings(args, who);
    case 'quality': return publishing.checkQuality(id, who);
    case 'performance': return publishing.channelPerformance({ accountId: args.accountId, days: args.days, refresh: args.refresh === true });
    case 'video-performance': return publishing.videoPerformance({ accountId: args.accountId, videoId: args.videoId, refresh: args.refresh === true });
    case 'retention': return publishing.retentionFor({ projectId: args.projectId, publicationId: args.publicationId, refresh: args.refresh === true });
    case 'get': return { publication: publishing.getPublication(id, { full: true }) };
    case 'prepare': return publishing.prepare(args, who);
    case 'update': return publishing.update(id, args, who);
    case 'approve': return publishing.approve(id, { fingerprint: args.fingerprint }, who);
    case 'reject': return publishing.reject(id, { reason: args.reason }, who);
    case 'cancel': return publishing.cancel(id, { confirm: true }, who);
    case 'reschedule': return publishing.reschedule(id, { publishAt: args.publishAt }, who);
    case 'refresh': return publishing.refresh({ id: id || undefined, force: args.force === true }, who);
    case 'mark-published': return publishing.markPublished(id, { url: args.url }, who);
    case 'remove': return publishing.remove(id, who);
    case 'variants': return publishing.setVariants(id, { variants: args.variants, primary: args.primary }, who);
    case 'test-start': return publishing.startTest(id, who);
    case 'test-result': return publishing.recordTestResult(id, { winner: args.winner, shares: args.shares }, who);
    case 'test-history': return publishing.testHistory({ limit: args.limit });
    default: throw Object.assign(new Error('Ação de publicação desconhecida'), { statusCode: 400, code: 'INVALID_ARGUMENTS' });
  }
}

async function handle({ req, res, url, pathname }) {
  // Rotas de Mídia, Upload e Jobs (Compatíveis com Web UI e fluxos existentes)
  // Prévia de um som do catálogo (mesmo arquivo materializado que entra na timeline).
  if (pathname === '/api/voice' && req.method === 'GET') {
    const { voiceService } = require('../../core/voice/voice-service');
    const pid = url.searchParams.get('project');
    return sendJson(res, 200, { ...require('../../core/voice/tts-model-manager').status(), ...voiceService.voices({ language: url.searchParams.get('language') || 'Portuguese', locale: url.searchParams.get('locale') || undefined, cloneMode: url.searchParams.get('cloneMode') || undefined }), ...(pid ? voiceService.list(pid) : {}), providerState: require('../../core/voice/tts-provider').ttsProvider.status() });
  }
  // Quadro kanban e roteiros: a interface usa as mesmas operações que os agentes (kanban_board, script_documents).
  if (pathname === '/api/organizer/revision' && req.method === 'GET') {
    // o Calendário do quadro mostra também as publicações com data: a revisão delas vem junto
    let publishingRevision = 0;
    try { publishingRevision = require('../../core/publishing/publishing').revision(); } catch {}
    return sendJson(res, 200, { ...require('../../core/project/organizer').revisions(), publishing: publishingRevision });
  }
  // Publicação: contas das redes e publicações. Esta rota é a interface do usuário: é por ela que ele conecta a conta
  // e aprova o envio. Os agentes usam a ferramenta MCP "publishing", que não tem essas ações.
  if (pathname === '/api/publishing' && req.method === 'GET') {
    return sendJson(res, 200, require('../../core/publishing/publishing').overview());
  }
  if (pathname === '/api/publishing' && req.method === 'POST') {
    try { return sendJson(res, 200, await handlePublishingAction(await readJsonBody(req))); }
    catch (err) {
      if (!(err instanceof require('../../core/publishing/publishing').PublishError) && err.code !== 'VAULT_UNAVAILABLE') throw err;
      return sendError(res, mapErrorStatus(err), err.message, { code: err.code, ...(err.field ? { field: err.field } : {}), ...(err.errors ? { errors: err.errors } : {}), ...(err.retryAt ? { retryAt: err.retryAt } : {}) });
    }
  }
  if (pathname === '/api/publishing/avatar' && req.method === 'GET') {
    const file = require('../../core/publishing/publishing').avatarFile(String(url.searchParams.get('account') || ''));
    if (!file) return sendError(res, 404, 'Sem foto');
    return await streamFileWithRange(req, res, file, path.basename(file));
  }
  if (pathname === '/api/publishing/thumbnail' && req.method === 'GET') {
    const file = require('../../core/publishing/publishing').thumbnailFile(String(url.searchParams.get('id') || ''), url.searchParams.get('variant') || null);
    if (!file) return sendError(res, 404, 'Sem miniatura');
    return await streamFileWithRange(req, res, file, path.basename(file));
  }
  // Exportar um texto (página Textos) para o arquivo que a pessoa escolheu no diálogo de salvar: .md como está, .txt sem formatação.
  if (pathname === '/api/organizer/export' && req.method === 'POST') {
    const { script, format, path: dest } = await readJsonBody(req);
    if (typeof dest !== 'string' || !path.isAbsolute(dest)) return sendError(res, 400, 'Caminho inválido');
    const ext = format === 'txt' ? '.txt' : '.md';
    const target = /\.(md|markdown|txt)$/i.test(dest) ? dest : `${dest}${ext}`;
    const doc = require('../../core/project/organizer').getScript(script);
    const markup = require('../../engine/script-markup');
    const content = ext === '.txt' ? `${doc.title}\n\n${markup.plainText(doc.body)}` : (doc.body.endsWith('\n') ? doc.body : `${doc.body}\n`);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, content, 'utf8');
    return sendJson(res, 200, { ok: true, path: target });
  }
  if (pathname === '/api/organizer' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const { tool, ...args } = body;
    if (!['kanban_board', 'script_documents'].includes(tool)) return sendJson(res, 400, { error: 'Domínio de organização inválido' });
    return sendJson(res, 200, await require('../../mcp/tools').executeMcpTool(tool, args, { clientName: 'web-ui', transport: 'web', scopes: ['read', 'edit'] }));
  }
  // Acabamento pela interface (tratamento de áudio, edição por texto, miniaturas, cortes verticais): as mesmas
  // ferramentas que o agente usa pelo MCP, chamadas como o usuário.
  if (pathname === '/api/finishing' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const { tool, ...args } = body;
    if (!require('../../mcp/schemas/finishing').FINISHING_TOOL_NAMES.includes(tool)) return sendJson(res, 400, { error: 'Ferramenta de acabamento inválida' });
    // imagens em base64 são para o agente; a interface busca os arquivos pela rota própria
    const scopes = tool === 'vertical_cuts' || tool === 'highlight_clips' ? ['read', 'edit', 'render'] : ['read', 'edit'];
    const { _images, _audio, ...out } = (await require('../../mcp/tools').executeMcpTool(tool, args, { clientName: 'web-ui', transport: 'web', scopes })) || {};
    return sendJson(res, 200, out);
  }
  // LUT de cor do projeto (.cube) para o preview aplicar a mesma tabela da exportação
  if (pathname === '/api/color/lut' && req.method === 'GET') {
    const pid = safeId(url.searchParams.get('project'));
    const name = String(url.searchParams.get('name') || '');
    const cg = require('../../core/color/color-grade');
    if (!pid || !cg.NAME_RE.test(name) || name.startsWith('.')) return sendError(res, 400, 'Parâmetros inválidos');
    let file;
    try { file = cg.resolve(pid, name); } catch { return sendError(res, 404, 'LUT não encontrada'); }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': fs.statSync(file).size, 'Cache-Control': 'no-cache' });
    return fs.createReadStream(file).pipe(res);
  }
  // miniaturas criadas no programa (candidatas em <projeto>/thumbnails/)
  if (pathname === '/api/thumbnails/file' && req.method === 'GET') {
    const pid = safeId(url.searchParams.get('project'));
    const id = String(url.searchParams.get('id') || '');
    if (!pid || !/^th-[a-f0-9]{10}$/.test(id)) return sendError(res, 400, 'Parâmetros inválidos');
    const file = require('../../core/publishing/thumbnail-studio').fileFor(pid, id);
    if (!fs.existsSync(file)) return sendError(res, 404, 'Miniatura não encontrada');
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': fs.statSync(file).size, 'Cache-Control': 'private, max-age=86400, immutable' });
    return fs.createReadStream(file).pipe(res);
  }
  // cortes verticais: prévia 9:16 de um instante da timeline longa (cache no projeto)
  if (pathname === '/api/vertical-cuts/poster' && req.method === 'GET') {
    const pid = safeId(url.searchParams.get('project'));
    const t = Number(url.searchParams.get('t'));
    if (!pid || !Number.isFinite(t) || t < 0) return sendError(res, 400, 'Parâmetros inválidos');
    let file;
    try { file = await require('../../core/production/vertical-cuts').poster(pid, t, url.searchParams.get('media') || null); }
    catch (err) { return sendError(res, err.status || 500, err.message || 'Falha na prévia'); }
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': fs.statSync(file).size, 'Cache-Control': 'private, max-age=3600' });
    return fs.createReadStream(file).pipe(res);
  }
  // áudio limpo: estado (e geração em segundo plano) de vários pares mídia + limpeza, e o arquivo para o preview
  if (pathname === '/api/audio/clean' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const pid = safeId(body.projectId);
    if (!pid) return sendError(res, 400, 'Projeto inválido');
    const ac = require('../../core/audio/audio-cleanup');
    const items = [];
    for (const it of (Array.isArray(body.items) ? body.items : []).slice(0, 40)) {
      try { const r = await ac.ensure(pid, String(it.mediaName || ''), it.spec); items.push({ mediaName: it.mediaName, status: r.status, key: r.key || null, progress: r.progress ?? null, error: r.error || null }); }
      catch (err) { items.push({ mediaName: it.mediaName, status: 'failed', error: String(err.message || err).slice(0, 200) }); }
    }
    return sendJson(res, 200, { items });
  }
  // vídeo estabilizado: estado (e geração em segundo plano) dos clipes e o arquivo derivado para o preview
  if (pathname === '/api/video/stabilize' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const pid = safeId(body.projectId);
    if (!pid) return sendError(res, 400, 'Projeto inválido');
    const st = require('../../core/media/stabilize');
    const tl = timelineEngine.getTimeline(pid);
    const items = [];
    for (const id of (Array.isArray(body.clipIds) ? body.clipIds : []).slice(0, 40)) {
      const clip = (tl.clips || []).find(c => c.id === String(id));
      if (!clip) { items.push({ clipId: id, status: 'off' }); continue; }
      try { const r = await st.ensure(pid, clip); items.push({ clipId: id, status: r.status, key: r.key || null, offset: r.offset ?? null, end: r.end ?? null, progress: r.progress ?? null, error: r.error || null, mediaName: clip.mediaName }); }
      catch (err) { items.push({ clipId: id, status: 'failed', error: String(err.message || err).slice(0, 200) }); }
    }
    return sendJson(res, 200, { items });
  }
  if (pathname === '/api/video/stabilized-file' && req.method === 'GET') {
    const pid = safeId(url.searchParams.get('project'));
    const name = url.searchParams.get('name');
    const key = String(url.searchParams.get('key') || '');
    if (!pid || !name || !/^[a-f0-9]{16}$/.test(key)) return sendError(res, 400, 'Parâmetros inválidos');
    return await streamFileWithRange(req, res, require('../../core/media/stabilize').fileFor(pid, path.basename(name), key), 'stabilized.mp4');
  }
  // espectro de uma mídia para o visualizador de áudio (analisa uma vez e guarda em cache)
  if (pathname === '/api/audio/spectrum' && req.method === 'GET') {
    const pid = safeId(url.searchParams.get('project'));
    const name = url.searchParams.get('name');
    if (!pid || !name) return sendError(res, 400, 'Parâmetros inválidos');
    return sendJson(res, 200, await require('../../core/audio/audio-spectrum').ensure(pid, path.basename(name)));
  }
  if (pathname === '/api/audio/clean-file' && req.method === 'GET') {
    const pid = safeId(url.searchParams.get('project'));
    const name = url.searchParams.get('name');
    const key = String(url.searchParams.get('key') || '');
    if (!pid || !name || !/^[a-f0-9]{16}$/.test(key)) return sendError(res, 400, 'Parâmetros inválidos');
    return await streamFileWithRange(req, res, require('../../core/audio/audio-cleanup').fileFor(pid, path.basename(name), key), 'clean.flac');
  }
  if (pathname === '/api/voice' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const { tool, ...args } = body;
    if (!['voice_models', 'voice_library', 'voice_narration'].includes(tool)) return sendJson(res, 400, { error: 'Domínio de voz inválido' });
    return sendJson(res, 200, await require('../../mcp/tools').executeMcpTool(tool, args, { clientName: 'voice-studio-ui', transport: 'http', scopes: ['read', 'edit'] }));
  }
  const sndAudio = /^\/api\/sound-library\/([\w.-]+)\/audio$/.exec(pathname);
  if (sndAudio && req.method === 'GET') {
    const lib = require('../../core/audio/sound-library');
    const snd = lib.getSound(sndAudio[1]);
    if (!snd) return sendError(res, 404, 'Som inexistente na biblioteca');
    const mat = lib.materializeSound(snd.id, { duration: snd.variableDuration ? 20 : undefined });
    return await streamFileWithRange(req, res, mat.file, mat.fileName);
  }
  // bibliotecas profissionais: o usuário baixa da página oficial; aqui só detecta e importa os zips dele
  if (pathname === '/api/sound-sources' && req.method === 'GET') {
    return sendJson(res, 200, { sources: require('../../core/audio/sound-sources').status() });
  }
  const srcAct = /^\/api\/sound-sources\/([\w-]+)\/(detect|import)$/.exec(pathname);
  if (srcAct && req.method === 'POST') {
    const body = await readJsonBody(req);
    const ss = require('../../core/audio/sound-sources');
    if (srcAct[2] === 'detect') return sendJson(res, 200, ss.detect(srcAct[1], { dir: body.dir }));
    return sendJson(res, 200, ss.importSource(srcAct[1], { dir: body.dir, confirmLicense: body.confirmLicense === true, allowPartial: body.allowPartial === true }));
  }
  if (pathname === '/api/sound-library-local/audio' && req.method === 'GET') {
    const item = require('../../core/audio/sound-design-service').soundDesignService.findLocal(String(url.searchParams.get('id') || ''));
    if (!item?.file) return sendError(res, 404, 'Som local não encontrado');
    return await streamFileWithRange(req, res, item.file, require('node:path').basename(item.file));
  }
  if (pathname === '/api/sound-library' && req.method === 'GET') {
    return sendJson(res, 200, { sounds: require('../../core/audio/sound-library').listSounds({ category: url.searchParams.get('category') || undefined }) });
  }
  if (pathname === '/api/media' && req.method === 'GET') {
    const pid = safeId(url.searchParams.get('project'));
    if (!pid) return sendError(res, 400, 'Projeto inválido');
    const rawMedias = await mediaService.listMedia(pid);
    let tl = null;
    try { tl = timelineEngine.getTimeline(pid); } catch {}
    return sendJson(res, 200, migrationService.augmentProjectMediasWithMissing(storage, pid, rawMedias, tl));
  }

  if (pathname === '/api/upload' && req.method === 'POST') {
    const pid = safeId(url.searchParams.get('project'));
    if (!pid) return sendError(res, 400, 'Projeto inválido');
    const contentLen = +req.headers['content-length'] || 0;
    if (contentLen > MAX_UPLOAD_BYTES) return sendError(res, 413, 'Arquivo excede o limite de 8 GB');

    // nome guardado curto (80): a biblioteca mostra o enviado, e os derivados ("….proxy.mp4", "….whisper….json")
    // ficam longe dos 260 caracteres que o Python não passa num Windows sem caminhos longos liberados
    let original = cleanFileName(url.searchParams.get('name') || 'video.mp4', 'video.mp4', 80);
    if (!SUPPORTED_UPLOAD_RE.test(original)) {
      return sendError(res, 415, 'Formato de mídia não suportado');
    }

    const paths = storage.projectPaths(pid);
    let storedName = `${uid('m')}_${original}`;
    let destPath = path.join(paths.raw, storedName);

    const byteCounter = new Transform({
      transform(chunk, enc, cb) {
        this.total = (this.total || 0) + chunk.length;
        if (this.total > MAX_UPLOAD_BYTES) cb(new Error('Arquivo excede 8 GB'));
        else cb(null, chunk);
      }
    });

    // grava com outro nome e só troca quando o envio chega inteiro: uma queda no meio não deixa meia mídia na
    // biblioteca (o .tmp some na próxima abertura do projeto, media-service.listMedia)
    let partPath = `${destPath}.${process.pid}.${Date.now()}.tmp`;
    let checked = null;
    try {
      await pipeline(req, byteCounter, fs.createWriteStream(partPath, { flags: 'wx' }));
      // formato que o editor não lê direto (HEIC do iPhone, .opus do WhatsApp, .mts de filmadora, .wmv…): convertido
      // aqui, uma vez, ainda como .tmp; o nome guardado troca a extensão e a biblioteca mostra o nome enviado
      const { importPlan, convertForImport, withExt } = require('../../core/media/import-formats');
      if (importPlan(original)) {
        let made;
        try { made = await convertForImport(partPath, original, { dir: paths.raw, targetName: storedName }); }
        catch (err) {
          await fsp.rm(partPath, { force: true });
          if (err.code === 'MEDIA_CONVERT_FAILED') return sendError(res, 422, err.message, { code: err.code });
          throw err;
        }
        if (made.tmp) { await fsp.rm(partPath, { force: true }); partPath = made.tmp; }
        original = withExt(original, made.name.split('.').pop());
        storedName = made.name;
        destPath = made.file;
      }
      // Arquivo que o FFmpeg não lê, ou sem vídeo nem áudio: recusa já, com o motivo (antes ele entrava na biblioteca e
      // só falhava ao ir para a timeline, com um erro técnico de transação). A checagem é no .tmp, antes de o arquivo
      // aparecer na pasta: a análise de outra mídia pode listar a pasta no meio e deixaria uma entrada "faltando".
      if (!/\.(json|lottie)$/i.test(original)) {
        checked = await mediaService.probeFile(partPath, { name: original });
        if (!checked.unprobed && (checked.unreadable || (!checked.video && !checked.audio))) {
          await fsp.rm(partPath, { force: true });
          return sendError(res, 422, 'Não deu para ler vídeo nem áudio neste arquivo. Ele pode estar corrompido, incompleto ou com a extensão trocada.', { code: 'MEDIA_UNREADABLE' });
        }
      }
      await fsp.rename(partPath, destPath);
    } catch (err) {
      await fsp.rm(partPath, { force: true });
      throw storageWriteFailure(err, destPath, { subject: 'a mídia não foi importada', retry: 'importe de novo' });
    }

    // Lottie: o arquivo enviado vira um vídeo com transparência e o .json/.lottie não fica na biblioteca
    if (/\.(json|lottie)$/i.test(original)) {
      try {
        const made = await mediaService.importLocalMedia(pid, destPath, { targetName: original, proxy: false });
        await fsp.rm(destPath, { force: true });
        storedName = made.media.name;
        destPath = path.join(paths.raw, storedName);
      } catch (err) {
        await fsp.rm(destPath, { force: true });
        if (!err.code) throw err;
        return sendError(res, 415, err.message);
      }
    }

    // o probe do .tmp serve para a resposta e para o índice da biblioteca: um FFprobe só por envio (cada um custa
    // ~1–2 s no Windows com o FFmpeg de 228 MB; antes eram dois para o mesmo arquivo)
    const probed = checked || await mediaService.probeFile(destPath);
    // o nome guardado é ASCII ("Gravacao_da_reuniao.mp4"); a biblioteca e os clipes mostram o enviado, com acento e espaço
    const uploadName = String(url.searchParams.get('name') || '').split(/[\\/]/).pop().replace(/[\u0000-\u001f]/g, '').trim().slice(0, 160);
    const known = checked ? { [storedName]: { ...checked, ...(uploadName && uploadName !== original ? { uploadName } : {}) } } : null;
    const listed = (await mediaService.listMedia(pid, { known })).find(m => m.name === storedName);
    if (listed?.audio) mediaService.getWaveform(pid, storedName).catch(() => {});
    if (listed?.video || listed?.isImage) mediaService.ensureThumbnail(pid, storedName).catch(() => {});
    if (listed?.video) {
      mediaService.ensureFilmstrip(pid, storedName).catch(() => {});
      try { mediaService.ensureProxy(pid, storedName); } catch {}
    }
    // gravação com som: a fala começa a ser transcrita sozinha (legendas, corte pelo texto e Revisar prontos)
    if (listed?.audio && !listed?.isImage) mediaIntelligenceService.scheduleAutoAnalysis(pid);

    storage.recordAudit({
      client: 'web-ui',
      transport: 'rest-api',
      tool: 'media_upload',
      projectId: pid,
      summary: `Mídia importada: ${original} (${storedName})`
    });

    return sendJson(res, 201, {
      ...probed,
      ...(listed || {}),
      name: storedName,
      original,
      bytes: (await fsp.stat(destPath)).size
    });
  }

  if (pathname === '/api/media/file' && req.method === 'GET') {
    const pid = safeId(url.searchParams.get('project'));
    const name = url.searchParams.get('name');
    if (!pid || !name) return sendError(res, 400, 'Parâmetros inválidos');
    const useProxy = url.searchParams.get('proxy') === '1';
    // v=o fixa o original mesmo depois que o proxy fica pronto: a URL nunca troca de arquivo no meio da leitura
    const filePath = useProxy && url.searchParams.get('v') !== 'o' ? mediaService.resolvePreviewFile(pid, name) : mediaService.resolveMediaFile(pid, name);
    return await streamFileWithRange(req, res, filePath, filePath.endsWith('.proxy.mp4') ? 'proxy.mp4' : name);
  }

  if (pathname === '/api/media/thumb' && req.method === 'GET') {
    const pid = safeId(url.searchParams.get('project'));
    const name = url.searchParams.get('name');
    if (!pid || !name) return sendError(res, 400, 'Parâmetros inválidos');
    const file = await mediaService.ensureThumbnail(pid, name);
    return await streamFileWithRange(req, res, file, 'thumb.jpg');
  }

  if (pathname === '/api/media/filmstrip' && req.method === 'GET') {
    const pid = safeId(url.searchParams.get('project'));
    const name = url.searchParams.get('name');
    if (!pid || !name) return sendError(res, 400, 'Parâmetros inválidos');
    const strip = await mediaService.ensureFilmstrip(pid, name);
    if (url.searchParams.get('meta') === '1') {
      const { file, ...meta } = strip;
      return sendJson(res, 200, meta);
    }
    return await streamFileWithRange(req, res, strip.file, 'strip.jpg');
  }

  if (pathname === '/api/media/waveform' && req.method === 'GET') {
    const pid = safeId(url.searchParams.get('project'));
    const name = url.searchParams.get('name');
    if (!pid || !name) return sendError(res, 400, 'Parâmetros inválidos');
    return sendJson(res, 200, await mediaService.getWaveform(pid, name));
  }

  if (pathname === '/api/media/proxy' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const pid = safeId(body.projectId);
    if (!pid || !body.name) return sendError(res, 400, 'Parâmetros inválidos');
    const st = body.multicam === true
      ? mediaService.ensureAngleProxy(pid, body.name, { priority: body.priority === true })
      : mediaService.ensureProxy(pid, body.name, { force: true, priority: body.priority === true });
    return sendJson(res, 200, { status: st.status, progress: st.progress || 0, queued: st.queued === true });
  }

  if (pathname === '/api/media/delete' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const pid = safeId(body.projectId);
    const name = body.name;
    if (!pid || !name) return sendError(res, 400, 'Parâmetros inválidos');
    const tlNow = timelineEngine.getTimeline(pid);
    const inUse = tlNow.clips.filter(c => c.mediaName === name).length;
    if (inUse && !body.force) return sendError(res, 409, `Esta mídia é usada por ${inUse} clipe(s) na timeline`, { inUse });
    if (inUse) {
      timelineEngine.applyOperations(pid, [{ type: 'deleteClips', clipIds: tlNow.clips.filter(c => c.mediaName === name).map(c => c.id) }], { client: 'web-ui', summary: `Mídia ${name} removida do projeto` });
    }
    await mediaService.deleteMedia(pid, name);
    mediaIntelligenceService.forget(pid, name);
    return sendJson(res, 200, { ok: true });
  }

  // biblioteca: pastas e favoritos (guardados no índice de mídia do projeto)
  if (pathname === '/api/media/organize' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const pid = safeId(body.projectId);
    const names = Array.isArray(body.names) ? body.names.slice(0, 500) : body.name ? [body.name] : [];
    if (!pid || !names.length) return sendError(res, 400, 'Parâmetros inválidos');
    const patch = {};
    if (body.folder !== undefined) patch.folder = body.folder;
    if (body.starred !== undefined) patch.starred = Boolean(body.starred);
    return sendJson(res, 200, mediaService.organizeMedia(pid, names, patch));
  }
  if (pathname === '/api/media/folder' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const pid = safeId(body.projectId);
    if (!pid || !body.from) return sendError(res, 400, 'Parâmetros inválidos');
    return sendJson(res, 200, mediaService.renameMediaFolder(pid, body.from, body.to || ''));
  }

  // banco de mídia (Pexels / Openverse): só a busca sai da máquina; a importação baixa o que o provedor indicou
  if (pathname === '/api/stock/providers' && req.method === 'GET') {
    return sendJson(res, 200, await require('../../core/media/stock-media').stockMedia.providers());
  }
  if (pathname === '/api/stock/search' && req.method === 'GET') {
    const q = k => url.searchParams.get(k);
    try {
      return sendJson(res, 200, await require('../../core/media/stock-media').stockMedia.search({ kind: q('kind'), query: q('q'), page: q('page'), aspect: q('aspect'), provider: q('provider') || undefined }));
    } catch (err) { return sendError(res, err.status || 500, err.message, { code: err.code }); }
  }
  if (pathname === '/api/stock/key' && req.method === 'POST') {
    const body = await readJsonBody(req);
    try { return sendJson(res, 200, await require('../../core/media/stock-media').stockMedia.setKey(body.provider, body.key)); }
    catch (err) { return sendError(res, err.status || 500, err.message, { code: err.code }); }
  }
  if (pathname === '/api/stock/import' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const pid = safeId(body.projectId);
    if (!pid || !body.id) return sendError(res, 400, 'Parâmetros inválidos');
    try { return sendJson(res, 200, await require('../../core/media/stock-media').stockMedia.importItem(pid, body.id)); }
    catch (err) { return sendError(res, err.status || 500, err.message, { code: err.code }); }
  }
  if (pathname === '/api/stock/downloads' && req.method === 'GET') {
    return sendJson(res, 200, require('../../core/media/stock-media').stockMedia.downloadsState());
  }

  if (pathname === '/api/jobs' && req.method === 'GET') {
    const pid = url.searchParams.get('project') || null;
    return sendJson(res, 200, renderService.listJobs(pid));
  }

  if (pathname === '/api/jobs' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const pid = safeId(body.projectId);
    if (!pid) return sendError(res, 400, 'Projeto inválido');

    // Se a timeline ainda estiver vazia e o usuário pedir montagem rápida pela UI, popula a timeline com as mídias do projeto
    let tl = timelineEngine.getTimeline(pid);
    if (tl.clips.length === 0) {
      const medias = await mediaService.listMedia(pid);
      const videos = medias.filter(m => m.video && m.duration > 0.2);
      if (videos.length > 0) {
        const ops = [];
        let cursor = 0;
        for (const v of videos) {
          const dur = Math.min(v.duration, Number(body.duration) || v.duration);
          ops.push({ type: 'addMedia', trackId: 'v1', mediaName: v.name, start: cursor, inPoint: 0, duration: dur, label: v.displayName });
          cursor += dur;
        }
        if (body.musicName) {
          ops.push({ type: 'addMedia', trackId: 'a2', clipType: 'audio', mediaName: body.musicName, start: 0, inPoint: 0, duration: cursor, volume: 0.28 });
        }
        tl = timelineEngine.applyOperations(pid, ops, {
          client: 'web-ui',
          summary: 'Timeline populada automaticamente com mídias do projeto'
        }).timeline;
      }
    }

    const inferredMode =
      body.mode ||
      (body.resolution === '720p' && !body.outputDir && !body.outputFileName && !body.presetId && !body.quality
        ? 'preview'
        : 'export');
    const { job, completionPromise } = renderService.enqueueRenderJob(
      pid,
      buildRenderEnqueueOptions(body, tl, inferredMode)
    );
    completionPromise.catch(() => {});
    return sendJson(res, 202, { ok: true, job });
  }

  const jobGetMatch = /^\/api\/jobs\/([\w-]+)$/.exec(pathname);
  if (jobGetMatch && req.method === 'GET') {
    const job = renderService.getJob(jobGetMatch[1]);
    if (!job) return sendError(res, 404, 'Job não encontrado');
    return sendJson(res, 200, { job });
  }

  const jobCancelMatch = /^\/api\/jobs\/([\w-]+)\/cancel$/.exec(pathname);
  if (jobCancelMatch && req.method === 'POST') {
    const cancelled = renderService.cancelJob(jobCancelMatch[1]);
    return sendJson(res, 200, { ok: true, job: cancelled });
  }

  if (pathname === '/api/outputs/file' && req.method === 'GET') {
    const jobId = url.searchParams.get('job');
    const job = renderService.getJob(jobId);
    if (!job || !['completed', 'done'].includes(job.status) || (!job.outputPath && !job.outputName)) {
      return sendError(res, 404, 'Arquivo de saída ainda indisponível');
    }
    const paths = storage.projectPaths(job.projectId);
    const settings = getDesktopSettings();
    const candidates = [
      job.outputPath,
      job.outputName ? path.join(paths.exports, job.outputName) : null,
      job.outputName ? path.join(paths.legacyOutputs, job.outputName) : null,
      job.outputName && settings.exportsDir ? path.join(settings.exportsDir, job.outputName) : null
    ].filter(Boolean);
    const finalFile = candidates.find(p => fs.existsSync(p));
    if (!finalFile) {
      return sendError(res, 404, 'Arquivo de saída não encontrado no disco');
    }
    const downloadName = job.outputName || path.basename(finalFile);
    if (url.searchParams.get('download') === '1') {
      const proj = storage.getProject(job.projectId);
      const nice = cleanFileName(`${proj?.title || job.projectId}-${job.resolution}.${require('../../core/export/export-formats').formatInfo(job.format).ext}`);
      res.setHeader('content-disposition', `attachment; filename="${nice}"`);
    }
    return await streamFileWithRange(req, res, finalFile, downloadName);
  }

  // Amostras curtas de uma produção autônoma (bruto, primeira edição, revisada) para avaliação humana.
  // Só arquivos registrados na própria execução, dentro da pasta do projeto.
  if (pathname === '/api/production/sample' && req.method === 'GET') {
    const projectId = url.searchParams.get('project') || '';
    if (!/^[\w-]+$/.test(projectId) || !storage.getProject(projectId)) return sendError(res, 404, 'Projeto não encontrado');
    const { autonomousProduction } = require('../../core/production/autonomous-production');
    let file = null;
    // ?obs=<id>: render real de um trecho observado (antes/depois de um pedido de ajuste), dentro do projeto
    const obsId = url.searchParams.get('obs');
    if (obsId) { try { file = require('../../core/review/perceptual-review').perceptualReview.get(projectId, obsId).video; if (file && !fs.existsSync(file)) file = null; } catch { file = null; } }
    else try { file = autonomousProduction.sampleFile(projectId, url.searchParams.get('run') || undefined, url.searchParams.get('sample') || ''); } catch { file = null; }
    if (!file) return sendError(res, 404, 'Amostra não encontrada');
    return await streamFileWithRange(req, res, file, path.basename(file));
  }

  if (pathname === '/api/composition' && req.method === 'GET') {
    const jobId = url.searchParams.get('job');
    const job = renderService.getJob(jobId);
    if (!job || !job.compositionDir) return sendError(res, 404, 'Composição não encontrada');
    return await streamFileWithRange(req, res, path.join(job.compositionDir, 'index.html'), 'index.html');
  }

  const approvalMatch = /^\/api\/approvals\/([\w-]+)\/resolve$/.exec(pathname);
  if (approvalMatch && req.method === 'POST') {
    const body = await readJsonBody(req);
    const resolved = storage.resolveApprovalRequest(approvalMatch[1], body.decision || 'approved');
    return sendJson(res, 200, { ok: true, approval: resolved });
  }

  return NEXT;
}

module.exports = { handle };
