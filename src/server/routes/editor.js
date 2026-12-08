'use strict';
// Tela inicial e editor: atenção, foco, projetos do editor, presets de clipe, marca, modelos e fontes.
const fs = require('node:fs');
const path = require('node:path');
const { storage, timelineEngine } = require('../../core');
const { editorProjectSummary } = require('../project-summary');
const { sendJson, sendError, readJsonBody, readRawBody, brandRoute, NEXT } = require('../respond');

const PROJECT_TEMPLATES = [
  { id: 'blank-16x9', name: 'Em branco · Horizontal', description: 'YouTube, apresentações e vídeos longos', format: '16:9', fps: 30, type: 'longo' },
  { id: 'blank-9x16', name: 'Em branco · Vertical', description: 'Reels, Shorts e TikTok', format: '9:16', fps: 30, type: 'short' },
  { id: 'blank-1x1', name: 'Em branco · Quadrado', description: 'Feed e anúncios', format: '1:1', fps: 30, type: 'anuncio' },
  {
    id: 'title-intro', name: 'Abertura com título', description: 'Horizontal com título cinematográfico e lower-third prontos', format: '16:9', fps: 30, type: 'longo',
    operations: [
      { type: 'addText', preset: 'cinematic', text: 'SEU TÍTULO', start: 0, duration: 4 },
      { type: 'addText', preset: 'lower-third', text: 'Nome do canal\nAssunto do vídeo', start: 4.5, duration: 4 }
    ]
  },
  {
    id: 'vertical-captions', name: 'Vertical com legenda', description: 'Vertical com gancho no topo e legenda destacada', format: '9:16', fps: 30, type: 'short',
    operations: [
      // a legenda gerada depois sai destacada (a descrição promete), a menos que a pessoa escolha outro estilo
      { type: 'setSettings', captionPreset: 'highlight' },
      // gancho legível já no primeiro quadro: é o que aparece ao abrir o modelo e no início do vídeo no feed
      { type: 'addText', preset: 'highlight', text: 'Gancho do vídeo', start: 0, duration: 3, transform: { y: -620 }, animation: { in: { type: 'none' }, out: { type: 'fade', duration: 0.15 } } }
    ]
  }
];

const FONT_TYPES = { '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff': 'font/woff', '.woff2': 'font/woff2' };

async function handle({ req, res, url, pathname }) {
  // Editor de Vídeo — projetos e modelos
  // tela inicial: o que mudou ou espera você em todos os projetos
  if (pathname === '/api/hub/attention' && req.method === 'GET') {
    return sendJson(res, 200, require('../../core/agent/hub-attention').hubAttention.attention());
  }
  // o que o usuário está olhando (o agente lê com project action=context); sendBeacon manda text/plain
  if (pathname === '/api/editor/focus' && req.method === 'POST') {
    try { return sendJson(res, 200, require('../../core/agent/editor-focus').editorFocus.setLive(await readJsonBody(req))); }
    catch (err) { if (err.status) return sendError(res, err.status, err.message, { code: err.code }); throw err; }
  }
  if (pathname === '/api/editor/projects' && req.method === 'GET') {
    const { projectTemplates } = require('../../core/project/project-templates');
    const stageCtx = require('../../core/project/production-stage').context();
    return sendJson(res, 200, { projects: storage.listProjects().map(p => editorProjectSummary(p, stageCtx)), templates: PROJECT_TEMPLATES.map(({ operations, ...t }) => t), userTemplates: projectTemplates.list().templates });
  }
  if (pathname === '/api/editor/projects' && req.method === 'POST') {
    const body = await readJsonBody(req);
    // modelo do usuário: vinheta, encerramento, trilha e marca já montados, espaço para a gravação
    if (body.userTemplateId) {
      return brandRoute(res, async () => {
        const out = await require('../../core/project/project-templates').projectTemplates.create(String(body.userTemplateId), { title: body.title });
        return { project: editorProjectSummary(out.project), template: out.template };
      }, 201);
    }
    const template = PROJECT_TEMPLATES.find(t => t.id === body.templateId) || PROJECT_TEMPLATES[0];
    const project = storage.createProject({
      title: body.title || 'Novo vídeo',
      format: body.format || template.format,
      resolution: body.resolution || '1080p',
      fps: body.fps || template.fps,
      type: body.type || template.type,
      stage: 'edicao',
      pinned: Boolean(body.pinned)
    });
    timelineEngine.getTimeline(project.id);
    // nasce com o kit de marca padrão (antes dos textos do modelo, que já saem na marca)
    if (body.brand !== false) { try { await require('../../core/project/brand-kits').brandKits.applyDefault(project.id); } catch (err) { console.warn('[brand] kit padrão:', err.message); } }
    if (template.operations?.length) {
      timelineEngine.applyOperations(project.id, template.operations, { client: 'web-ui', summary: `Modelo "${template.name}" aplicado` });
    }
    return sendJson(res, 201, { project: editorProjectSummary(project) });
  }
  // Presets de clipe: o visual de um clipe salvo com nome, para qualquer projeto
  if (pathname === '/api/clip-presets' || pathname.startsWith('/api/clip-presets/')) {
    const { clipPresets } = require('../../core/timeline/clip-presets');
    const id = decodeURIComponent(pathname.slice('/api/clip-presets/'.length));
    try {
      if (pathname === '/api/clip-presets' && req.method === 'GET') return sendJson(res, 200, { presets: clipPresets.list() });
      if (pathname === '/api/clip-presets' && req.method === 'POST') return sendJson(res, 201, { preset: clipPresets.save(await readJsonBody(req, 1024 * 1024)) });
      if (id && req.method === 'DELETE') return sendJson(res, 200, clipPresets.remove(id));
    } catch (err) { return sendError(res, err.status || 400, err.message); }
  }
  // Kit de marca: logo, cores, fontes, estilo de legenda (aplicado por padrão em projetos novos)
  if (pathname.startsWith('/api/brand/')) {
    const { brandKits } = require('../../core/project/brand-kits');
    const seg = pathname.slice('/api/brand/'.length).split('/').map(decodeURIComponent);
    if (seg[0] === 'kits') {
      if (seg.length === 1 && req.method === 'GET') return brandRoute(res, () => brandKits.list());
      if (seg.length === 1 && req.method === 'POST') return brandRoute(res, async () => brandKits.save({ ...(await readJsonBody(req)), id: undefined }), 201);
      if (seg.length === 2 && req.method === 'GET') return brandRoute(res, () => brandKits.get(seg[1]));
      if (seg.length === 2 && req.method === 'PATCH') return brandRoute(res, async () => brandKits.save({ ...(await readJsonBody(req)), id: seg[1] }));
      if (seg.length === 2 && req.method === 'DELETE') return brandRoute(res, () => brandKits.remove(seg[1]));
      if (seg.length === 3 && seg[2] === 'logo') {
        if (req.method === 'GET') {
          const file = brandKits.logoPath(seg[1]);
          if (!file) return sendError(res, 404, 'Sem logo');
          res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff' });
          return fs.createReadStream(file).pipe(res);
        }
        if (req.method === 'POST') return brandRoute(res, async () => brandKits.setLogo(seg[1], { buffer: await readRawBody(req, 15 * 1024 * 1024) }));
        if (req.method === 'DELETE') return brandRoute(res, () => brandKits.clearLogo(seg[1]));
      }
      if (seg.length === 3 && seg[2] === 'shorts-music') {
        if (req.method === 'POST') return brandRoute(res, async () => brandKits.setShortsMusic(seg[1], {
          name: url.searchParams.get('name'), buffer: await readRawBody(req, 64 * 1024 * 1024)
        }));
        if (req.method === 'DELETE') return brandRoute(res, () => brandKits.clearShortsMusic(seg[1]));
      }
    }
    if (seg[0] === 'fonts') {
      if (seg.length === 1 && req.method === 'GET') return brandRoute(res, () => ({ fonts: brandKits.fontList().map(f => ({ ...f, url: `/api/brand/fonts/${encodeURIComponent(f.file)}` })) }));
      if (seg.length === 1 && req.method === 'POST') return brandRoute(res, async () => brandKits.addFont({ name: url.searchParams.get('name'), buffer: await readRawBody(req) }), 201);
      if (seg.length === 2 && req.method === 'GET') {
        const file = brandKits.fontPath(seg[1]);
        if (!file || !fs.existsSync(file)) return sendError(res, 404, 'Fonte não encontrada');
        res.writeHead(200, { 'content-type': FONT_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff' });
        return fs.createReadStream(file).pipe(res);
      }
    }
    return sendError(res, 404, 'Rota de marca não encontrada');
  }
  // Modelos do usuário ("Salvar como modelo")
  if (pathname === '/api/templates' && req.method === 'GET') {
    return brandRoute(res, () => require('../../core/project/project-templates').projectTemplates.list());
  }
  if (pathname.startsWith('/api/templates/')) {
    const { projectTemplates } = require('../../core/project/project-templates');
    const tid = decodeURIComponent(pathname.slice('/api/templates/'.length));
    if (req.method === 'PATCH') return brandRoute(res, async () => projectTemplates.rename(tid, await readJsonBody(req)));
    if (req.method === 'DELETE') return brandRoute(res, () => projectTemplates.remove(tid));
    return sendError(res, 405, 'Método não suportado');
  }
  if (pathname === '/api/editor/fonts' && req.method === 'GET') {
    let families = ['Segoe UI', 'Arial', 'Georgia', 'Impact', 'Verdana', 'Times New Roman', 'Courier New', 'Trebuchet MS'];
    try { families = require('@napi-rs/canvas').GlobalFonts.families.map(x => x.family).sort(); } catch {}
    const symbols = /font ?awesome|material (design )?icons|^marlett$|webdings|wingdings|symbol|^mt extra$|^ms outlook$|ms reference specialty|^phosphor$|segoe mdl2|segoe fluent icons|holomdl2|^codicon/i;
    families = families.filter(f => !symbols.test(f));
    return sendJson(res, 200, { families });
  }

  return NEXT;
}

module.exports = { handle, PROJECT_TEMPLATES };
