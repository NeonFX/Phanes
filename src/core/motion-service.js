'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { storage, uid, safeId, cleanFileName } = require('./storage');
const { timelineEngine, resolveDimensions } = require('./timeline-engine');
const { getToolCapabilities, runExecutable } = require('../integrations/tool-locator');

const MOTION_TEMPLATES = [
  {
    id: 'cinematic-title',
    name: 'Título Cinematográfico com Partículas e Profundidade 3D',
    category: '3D / Títulos',
    defaultDuration: 4.0,
    description: 'Título dramático com perspectiva 3D, partículas em profundidade e revelação tipográfica cinematográfica.',
    parameters: ['text', 'subtitle', 'eyebrow', 'animation', 'style.palette', 'style.depth']
  },
  {
    id: 'system-architecture-3d',
    name: 'Arquitetura de Sistema Tridimensional (3D Nodes)',
    category: '3D / Explicativo',
    defaultDuration: 6.0,
    description: 'Grafo tridimensional animado explicando camadas, módulos e fluxo de dados de uma arquitetura técnica.',
    parameters: ['title', 'subtitle', 'nodes', 'connections', 'style.palette', 'style.depth']
  },
  {
    id: 'animated-bar-chart',
    name: 'Gráfico Animado de Evolução de Resultados',
    category: '2D / Dados',
    defaultDuration: 5.0,
    description: 'Gráfico de barras e métricas animado com progressão temporal para mostrar evolução de desempenho.',
    parameters: ['title', 'subtitle', 'unit', 'series', 'style.palette']
  },
  {
    id: 'before-after-comparison',
    name: 'Comparativo Visual Antes vs Depois',
    category: '2D / Comparação',
    defaultDuration: 4.5,
    description: 'Divisor animado e rótulos contrastantes para comparar estado anterior e estado otimizado.',
    parameters: ['title', 'beforeLabel', 'afterLabel', 'metricDelta', 'style.palette']
  },
  {
    id: 'lower-third-minimal',
    name: 'Lower-Third Editorial Clean',
    category: '2D / Overlay',
    defaultDuration: 3.5,
    description: 'Assinatura inferior minimalista para identificar tópicos, capítulos, entrevistados ou conceitos técnicos.',
    parameters: ['text', 'subtitle', 'tag', 'style.palette']
  },
  {
    id: 'chapter-card',
    name: 'Cartão de Capítulo / Transição Narrativa',
    category: '2D / Estrutura',
    defaultDuration: 3.0,
    description: 'Divisor de capítulo para vídeos longos de YouTube e documentários.',
    parameters: ['chapterNumber', 'text', 'subtitle', 'style.palette']
  }
];

const PALETTES = {
  'warm-dark': { bg: '#0c0b0a', bg2: '#241b13', primary: '#f3f0e9', accent: '#eeb879', secondary: '#d18b50', muted: '#9e9689' },
  'cyber-blue': { bg: '#090d14', bg2: '#132238', primary: '#f0f6fc', accent: '#68b5ff', secondary: '#3b82f6', muted: '#8b9bb4' },
  'emerald-tech': { bg: '#09110d', bg2: '#14291e', primary: '#eef7f1', accent: '#8fd694', secondary: '#48a860', muted: '#8ca393' },
  'crimson-boss': { bg: '#120808', bg2: '#2e1212', primary: '#f9ecec', accent: '#f08c7a', secondary: '#c94a38', muted: '#a88782' }
};

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}

function escapeDrawtext(str) {
  return String(str ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, '')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;')
    .replace(/\r?\n/g, ' ');
}

function validateSafeCustomHtml(html) {
  const text = String(html || '');
  const forbiddenPatterns = [
    /\brequire\s*\(/i,
    /\bprocess\.env\b/i,
    /\bchild_process\b/i,
    /\bfs\s*\./i,
    /\bfetch\s*\(\s*['"`]https?:/i,
    /\bXMLHttpRequest\b/i,
    /\bWebSocket\s*\(/i
  ];
  for (const re of forbiddenPatterns) {
    if (re.test(text)) {
      throw new Error(`Composição customizada rejeitada pela política de isolamento: padrão não permitido (${re})`);
    }
  }
  return text;
}

class MotionService {
  listTemplates() {
    return {
      templates: MOTION_TEMPLATES,
      palettes: Object.keys(PALETTES),
      engines: ['hyperframes', 'threejs-canvas', 'gsap-css', 'ffmpeg-compositor', 'blender-optional', 'remotion-adapter']
    };
  }

  getCompositionsIndexFile(projectId) {
    const paths = storage.projectPaths(projectId);
    return path.join(paths.compositions, 'compositions-index.json');
  }

  listCompositions(projectId) {
    const file = this.getCompositionsIndexFile(projectId);
    if (!fs.existsSync(file)) return [];
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return [];
    }
  }

  saveCompositionsIndex(projectId, list) {
    const file = this.getCompositionsIndexFile(projectId);
    fs.writeFileSync(file, JSON.stringify(list, null, 2), 'utf8');
  }

  buildCompositionHtml(spec) {
    const palette = PALETTES[spec.style?.palette] || PALETTES['warm-dark'];
    const w = spec.width || 1920;
    const h = spec.height || 1080;
    const fps = spec.fps || 30;
    const duration = Math.max(1, Number(spec.duration) || 4);
    const depth = Math.max(0.1, Math.min(1.5, Number(spec.style?.depth) || 0.65));
    const title = escapeHtml(spec.text || spec.title || 'CREATIVE STUDIO');
    const subtitle = escapeHtml(spec.subtitle || '');
    const eyebrow = escapeHtml(spec.eyebrow || spec.tag || (spec.chapterNumber ? `CAPÍTULO ${spec.chapterNumber}` : 'PRODUÇÃO AUDIOVISUAL'));

    let innerBody = '';
    if (spec.template === 'animated-bar-chart') {
      const series = Array.isArray(spec.series) && spec.series.length
        ? spec.series
        : [
            { label: 'Baseline', value: 38 },
            { label: 'Corte Ritmado', value: 64 },
            { label: 'Motion 3D + Áudio', value: 89 }
          ];
      const maxVal = Math.max(1, ...series.map(s => Number(s.value) || 0));
      const unit = escapeHtml(spec.unit || '%');
      innerBody = `
        <div class="chart-card">
          <div class="eyebrow">${eyebrow}</div>
          <h1>${title}</h1>
          ${subtitle ? `<p class="sub">${subtitle}</p>` : ''}
          <div class="bars">
            ${series.map((s, idx) => {
              const pct = Math.max(6, Math.min(100, Math.round(((Number(s.value) || 0) / maxVal) * 100)));
              return `<div class="bar-row" style="animation-delay:${(idx * 0.18).toFixed(2)}s">
                <div class="bar-meta"><span>${escapeHtml(s.label)}</span><strong>${escapeHtml(s.value)}${unit}</strong></div>
                <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
              </div>`;
            }).join('')}
          </div>
        </div>`;
    } else if (spec.template === 'system-architecture-3d') {
      const nodes = Array.isArray(spec.nodes) && spec.nodes.length
        ? spec.nodes
        : ['Cliente MCP Externo', 'Creative Studio MCP Server', 'Timeline & Motion Core', 'Renderizador FFmpeg / GPU'];
      innerBody = `
        <div class="arch-stage">
          <div class="eyebrow">${eyebrow}</div>
          <h1>${title}</h1>
          ${subtitle ? `<p class="sub">${subtitle}</p>` : ''}
          <div class="nodes-3d">
            ${nodes.map((n, i) => `
              <div class="node-card" style="animation-delay:${(i * 0.15).toFixed(2)}s">
                <span class="node-step">0${i + 1}</span>
                <strong>${escapeHtml(typeof n === 'string' ? n : n.label || n.name)}</strong>
              </div>
            `).join('<div class="node-arrow">⟶</div>')}
          </div>
        </div>`;
    } else if (spec.template === 'before-after-comparison') {
      const beforeLabel = escapeHtml(spec.beforeLabel || 'ANTES');
      const afterLabel = escapeHtml(spec.afterLabel || 'DEPOIS');
      const delta = escapeHtml(spec.metricDelta || '+42% Retenção Visual');
      innerBody = `
        <div class="compare-stage">
          <div class="compare-col before-box">
            <span class="badge muted-badge">${beforeLabel}</span>
            <h2>Edição Bruta Linear</h2>
          </div>
          <div class="compare-divider"><span>⚡ ${delta}</span></div>
          <div class="compare-col after-box">
            <span class="badge accent-badge">${afterLabel}</span>
            <h2>${title}</h2>
          </div>
        </div>`;
    } else if (spec.template === 'lower-third-minimal') {
      innerBody = `
        <div class="lower-third">
          <div class="lt-bar"></div>
          <div class="lt-content">
            <div class="eyebrow">${eyebrow}</div>
            <h2>${title}</h2>
            ${subtitle ? `<p>${subtitle}</p>` : ''}
          </div>
        </div>`;
    } else {
      innerBody = `
        <div class="center-stage">
          <div class="orb-3d">◆</div>
          <div class="eyebrow">${eyebrow}</div>
          <h1 class="hero-title">${title}</h1>
          ${subtitle ? `<p class="sub">${subtitle}</p>` : ''}
        </div>`;
    }

    return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<title>${title}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: ${palette.bg}; color: ${palette.primary}; font-family: Inter, 'Segoe UI', Arial, sans-serif; overflow: hidden; }
  #composition-root {
    position: relative;
    width: ${w}px;
    height: ${h}px;
    background: radial-gradient(circle at 50% 42%, ${palette.bg2}, ${palette.bg} 70%);
    display: flex;
    align-items: center;
    justify-content: center;
    perspective: ${Math.round(900 / depth)}px;
  }
  canvas#particles-3d { position: absolute; inset: 0; width: 100%; height: 100%; z-index: 1; pointer-events: none; }
  .center-stage, .chart-card, .arch-stage, .compare-stage {
    position: relative; z-index: 2; text-align: center; padding: 60px; max-width: 86%;
    animation: dramaticReveal 0.85s cubic-bezier(.16,1,.3,1) both;
  }
  .orb-3d {
    font-size: 86px; color: ${palette.accent}; margin-bottom: 18px;
    animation: float3d 3.2s ease-in-out infinite alternate;
    text-shadow: 0 0 40px ${palette.accent}66;
  }
  .eyebrow {
    font-size: 22px; letter-spacing: 0.34em; text-transform: uppercase;
    color: ${palette.accent}; font-weight: 800; margin-bottom: 18px;
  }
  .hero-title, h1 {
    font-size: 88px; font-weight: 850; letter-spacing: -0.04em; line-height: 1.08;
    color: ${palette.primary}; text-shadow: 0 14px 38px rgba(0,0,0,0.75);
  }
  .sub {
    font-size: 30px; color: ${palette.muted}; margin-top: 22px; letter-spacing: 0.04em;
  }
  .chart-card { width: 78%; background: rgba(18,18,16,0.82); border: 1px solid ${palette.accent}44; border-radius: 28px; text-align: left; }
  .chart-card h1 { font-size: 56px; margin-bottom: 12px; }
  .bars { margin-top: 36px; display: flex; flex-direction: column; gap: 24px; }
  .bar-meta { display: flex; justify-content: space-between; font-size: 26px; margin-bottom: 10px; font-weight: 700; }
  .bar-meta strong { color: ${palette.accent}; }
  .bar-track { height: 26px; background: rgba(255,255,255,0.08); border-radius: 16px; overflow: hidden; }
  .bar-fill { height: 100%; background: linear-gradient(90deg, ${palette.secondary}, ${palette.accent}); border-radius: 16px; animation: growBar 1.1s ease-out both; }
  .nodes-3d { display: flex; align-items: center; justify-content: center; gap: 22px; margin-top: 48px; flex-wrap: wrap; }
  .node-card {
    background: rgba(24,24,22,0.9); border: 2px solid ${palette.accent}; border-radius: 20px;
    padding: 28px 34px; min-width: 240px; transform: rotateY(-8deg) rotateX(6deg);
    box-shadow: 0 20px 50px rgba(0,0,0,0.6);
  }
  .node-step { display: block; font-size: 18px; color: ${palette.accent}; letter-spacing: 0.2em; margin-bottom: 10px; }
  .node-card strong { font-size: 26px; line-height: 1.3; }
  .node-arrow { font-size: 44px; color: ${palette.accent}; font-weight: 900; }
  .compare-stage { display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; gap: 36px; width: 86%; }
  .compare-col { padding: 48px; border-radius: 24px; background: rgba(20,20,18,0.85); border: 1px solid rgba(255,255,255,0.12); }
  .after-box { border-color: ${palette.accent}; box-shadow: 0 0 45px ${palette.accent}22; }
  .badge { display: inline-block; padding: 8px 18px; border-radius: 10px; font-weight: 800; letter-spacing: 0.18em; margin-bottom: 18px; font-size: 18px; }
  .accent-badge { background: ${palette.accent}; color: #18120c; }
  .muted-badge { background: rgba(255,255,255,0.12); color: ${palette.muted}; }
  .compare-divider span { background: ${palette.accent}; color: #18120c; padding: 14px 24px; border-radius: 99px; font-weight: 850; font-size: 22px; }
  .lower-third {
    position: absolute; left: 7%; bottom: 10%; z-index: 2; display: flex; align-items: stretch; gap: 22px;
    background: rgba(14,14,13,0.88); border: 1px solid ${palette.accent}55; padding: 26px 38px; border-radius: 18px;
  }
  .lt-bar { width: 8px; border-radius: 8px; background: ${palette.accent}; }
  .lower-third h2 { font-size: 46px; font-weight: 800; }
  .lower-third p { font-size: 24px; color: ${palette.muted}; margin-top: 6px; }
  @keyframes dramaticReveal {
    from { opacity: 0; transform: translate3d(0, 38px, -80px) scale(0.94); }
    to { opacity: 1; transform: translate3d(0, 0, 0) scale(1); }
  }
  @keyframes float3d {
    from { transform: rotateY(-18deg) rotateX(10deg) scale(0.95); }
    to { transform: rotateY(18deg) rotateX(-10deg) scale(1.06); }
  }
  @keyframes growBar { from { width: 0%; } }
</style>
</head>
<body>
  <div id="composition-root"
       data-composition-id="${escapeHtml(spec.id)}"
       data-start="0"
       data-width="${w}"
       data-height="${h}"
       data-fps="${fps}"
       data-duration="${duration.toFixed(3)}">
    <canvas id="particles-3d" width="${w}" height="${h}"></canvas>
    ${innerBody}
  </div>
  <script>
    (() => {
      const canvas = document.getElementById('particles-3d');
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      const count = 48;
      for (let i = 0; i < count; i++) {
        const x = ((i * 137.5) % 100) / 100 * canvas.width;
        const y = ((i * 293.3) % 100) / 100 * canvas.height;
        const r = 1.5 + (i % 4) * 1.4;
        ctx.fillStyle = '${palette.accent}' + (i % 2 === 0 ? '44' : '22');
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
      }
    })();
  </script>
</body>
</html>`;
  }

  async createComposition(projectId, input = {}) {
    const id = safeId(projectId);
    if (!id) throw new Error(`projectId inválido: ${projectId}`);
    const project = storage.getProject(id);
    const paths = storage.projectPaths(id);

    const compId = safeId(input.compositionId || input.id) || uid('comp');
    const compDir = path.join(paths.compositions, compId);
    await fsp.mkdir(compDir, { recursive: true });

    const aspectRatio = input.aspectRatio || project?.format || '16:9';
    const resolution = input.resolution || project?.resolution || '1080p';
    const [width, height] = resolveDimensions(aspectRatio, resolution);

    const rawTemplate = input.template || input.templateId;
    const paramsObj = input.parameters && typeof input.parameters === 'object' ? input.parameters : {};
    const mergedInput = { ...paramsObj, ...input };
    const template = MOTION_TEMPLATES.some(t => t.id === rawTemplate)
      ? rawTemplate
      : (mergedInput.customHtml ? 'custom-html-safe' : 'cinematic-title');

    const spec = {
      id: compId,
      projectId: id,
      template,
      name: String(mergedInput.name || mergedInput.text || mergedInput.title || `Composição ${template}`).slice(0, 120),
      text: String(mergedInput.text || mergedInput.title || 'CREATIVE STUDIO').slice(0, 200),
      subtitle: String(mergedInput.subtitle || '').slice(0, 240),
      eyebrow: String(mergedInput.eyebrow || mergedInput.tag || '').slice(0, 100),
      chapterNumber: mergedInput.chapterNumber || null,
      beforeLabel: mergedInput.beforeLabel || 'ANTES',
      afterLabel: mergedInput.afterLabel || 'DEPOIS',
      metricDelta: mergedInput.metricDelta || '+42%',
      unit: mergedInput.unit || '%',
      series: Array.isArray(mergedInput.series) ? mergedInput.series : undefined,
      nodes: Array.isArray(mergedInput.nodes) ? mergedInput.nodes : undefined,
      animation: String(mergedInput.animation || 'dramatic-reveal'),
      duration: Math.max(0.5, Math.min(60, Number(mergedInput.duration) || 4.0)),
      aspectRatio,
      resolution,
      width,
      height,
      fps: Number(mergedInput.fps) || project?.fps || 30,
      style: {
        palette: PALETTES[mergedInput.style?.palette] ? mergedInput.style.palette : 'warm-dark',
        depth: Number.isFinite(+mergedInput.style?.depth) ? +mergedInput.style.depth : 0.65
      },
      rationale: String(mergedInput.rationale || 'Elemento visual contextualizado para reforçar a narrativa').slice(0, 400),
      renderedVideoPath: null,
      renderedMediaName: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    const html = mergedInput.customHtml
      ? validateSafeCustomHtml(mergedInput.customHtml)
      : this.buildCompositionHtml(spec);

    await fsp.writeFile(path.join(compDir, 'index.html'), html, 'utf8');
    await fsp.writeFile(path.join(compDir, 'spec.json'), JSON.stringify(spec, null, 2), 'utf8');

    const list = this.listCompositions(id).filter(c => c.id !== compId);
    list.unshift(spec);
    this.saveCompositionsIndex(id, list);

    storage.recordAudit({
      client: input.client || 'mcp-client',
      tool: 'motion_create_composition',
      projectId: id,
      summary: `Composição 2D/3D "${spec.name}" (${compId}) criada com template ${spec.template}`
    });

    if (input.attachToTimeline) {
      const attached = await this.attachToTimeline(id, {
        compositionId: compId,
        trackId: input.trackId || 'ov1',
        start: input.start ?? input.startTime ?? 0,
        duration: spec.duration,
        expectedRevision: input.expectedRevision,
        client: input.client
      });
      return {
        ok: true,
        composition: {
          ...attached.composition,
          renderPath: attached.composition.renderedVideoPath
        },
        timelineRevision: attached.timelineRevision,
        htmlPath: `compositions/${compId}/index.html`,
        previewUrl: `/api/projects/${encodeURIComponent(id)}/compositions/${encodeURIComponent(compId)}/html`
      };
    }

    return {
      ok: true,
      composition: spec,
      htmlPath: `compositions/${compId}/index.html`,
      previewUrl: `/api/projects/${encodeURIComponent(id)}/compositions/${encodeURIComponent(compId)}/html`
    };
  }

  async updateComposition(projectId, compositionId, patch = {}) {
    const id = safeId(projectId);
    const compId = safeId(compositionId);
    const list = this.listCompositions(id);
    const existing = list.find(c => c.id === compId);
    if (!existing) throw new Error(`Composição não encontrada: ${compositionId}`);

    const merged = {
      ...existing,
      ...patch,
      id: compId,
      projectId: id,
      style: { ...existing.style, ...(patch.style || {}) },
      updatedAt: new Date().toISOString()
    };

    return this.createComposition(id, merged);
  }

  async renderComposition(projectId, compositionId, options = {}) {
    const id = safeId(projectId);
    const compId = safeId(compositionId);
    const paths = storage.projectPaths(id);
    const compDir = path.join(paths.compositions, compId);
    const specFile = path.join(compDir, 'spec.json');
    if (!fs.existsSync(specFile)) {
      throw new Error(`Composição "${compositionId}" não encontrada no projeto "${projectId}"`);
    }

    const spec = JSON.parse(fs.readFileSync(specFile, 'utf8'));
    const outMediaName = `motion_${compId}.mp4`;
    const outRawPath = path.join(paths.raw, outMediaName);
    const caps = getToolCapabilities();

    let engineUsed = 'ffmpeg-motion-synthesizer';

    // Try HyperFrames CLI if requested and direct binary is installed
    if (options.preferHyperframes && caps.hyperframes.directBinary) {
      try {
        await runExecutable(caps.hyperframes.directBinary, ['render', '--output', outRawPath], {
          cwd: compDir,
          timeout: 180000
        });
        engineUsed = 'hyperframes-cli';
      } catch {}
    }

    // Reliable local FFmpeg 9.0.2 motion graphics render (uses drawtext + animated gradients/boxes + NVENC/libx264)
    if (!fs.existsSync(outRawPath)) {
      const palette = PALETTES[spec.style?.palette] || PALETTES['warm-dark'];
      const w = spec.width || 1920;
      const h = spec.height || 1080;
      const dur = Math.max(1, Number(spec.duration) || 4);
      const fps = spec.fps || 30;
      const bgHex = palette.bg.replace('#', '0x');
      const accentHex = palette.accent.replace('#', '0x');
      const primaryHex = palette.primary.replace('#', '0x');

      const titleTxt = escapeDrawtext(spec.text || spec.name || 'CREATIVE STUDIO');
      const subTxt = escapeDrawtext(spec.subtitle || spec.rationale || '');
      const eyeTxt = escapeDrawtext(spec.eyebrow || spec.template.toUpperCase());

      const vFilters = [
        `drawbox=x=iw*0.08:y=ih*0.14:w=iw*0.84:h=ih*0.72:color=${ palette.bg2.replace('#', '0x') }@0.85:t=fill`,
        `drawbox=x=iw*0.08:y=ih*0.14:w=iw*0.84:h=ih*0.72:color=${accentHex}@0.65:t=4`
      ];

      if (caps.ffmpeg.filters?.drawtext) {
        const winFont = 'C:/Windows/Fonts/arial.ttf';
        const fontOpt = fs.existsSync(winFont) ? `fontfile='C\\:/Windows/Fonts/arial.ttf':` : '';
        vFilters.push(
          `drawtext=${fontOpt}expansion=none:text='${eyeTxt}':fontcolor=${accentHex}:fontsize=${Math.round(h * 0.026)}:x=(w-text_w)/2:y=h*0.28`,
          `drawtext=${fontOpt}expansion=none:text='${titleTxt}':fontcolor=${primaryHex}:fontsize=${Math.round(h * 0.062)}:x=(w-text_w)/2:y=(h-text_h)/2`
        );
        if (subTxt) {
          vFilters.push(
            `drawtext=${fontOpt}expansion=none:text='${subTxt.slice(0, 75)}':fontcolor=${primaryHex}@0.8:fontsize=${Math.round(h * 0.03)}:x=(w-text_w)/2:y=h*0.64`
          );
        }
      }

      vFilters.push(
        `fade=t=in:st=0:d=0.35`,
        `fade=t=out:st=${Math.max(0.35, dur - 0.4).toFixed(2)}:d=0.4`,
        `format=yuv420p`
      );

      const encoder = caps.ffmpeg.preferredVideoEncoder || 'libx264';
      const encArgs = encoder === 'h264_nvenc'
        ? ['-c:v', 'h264_nvenc', '-preset', 'p4', '-cq', '21']
        : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20'];

      await runExecutable(
        'ffmpeg',
        [
          '-hide_banner', '-loglevel', 'error', '-y',
          '-f', 'lavfi', '-i', `color=c=${bgHex}:s=${w}x${h}:r=${fps}:d=${dur.toFixed(3)}`,
          '-f', 'lavfi', '-i', `anullsrc=r=48000:cl=stereo:d=${dur.toFixed(3)}`,
          '-vf', vFilters.join(','),
          ...encArgs,
          '-c:a', 'aac', '-b:a', '128k',
          '-shortest',
          outRawPath
        ],
        { timeout: 120000 }
      );
    }

    spec.renderedVideoPath = outRawPath;
    spec.renderedMediaName = outMediaName;
    spec.engineUsed = engineUsed;
    spec.updatedAt = new Date().toISOString();
    await fsp.writeFile(specFile, JSON.stringify(spec, null, 2), 'utf8');

    const list = this.listCompositions(id).map(c => (c.id === compId ? spec : c));
    this.saveCompositionsIndex(id, list);

    return {
      ok: true,
      projectId: id,
      compositionId: compId,
      engineUsed,
      renderedMediaName: outMediaName,
      duration: spec.duration
    };
  }

  async attachToTimeline(projectId, params = {}) {
    const id = safeId(projectId);
    const compId = safeId(params.compositionId);
    const list = this.listCompositions(id);
    const comp = list.find(c => c.id === compId);
    if (!comp) throw new Error(`Composição "${params.compositionId}" não encontrada`);

    if (!comp.renderedMediaName || !fs.existsSync(path.join(storage.projectPaths(id).raw, comp.renderedMediaName))) {
      await this.renderComposition(id, compId);
    }

    const updatedList = this.listCompositions(id);
    const updatedComp = updatedList.find(c => c.id === compId) || comp;

    const trackId = params.trackId || 'ov1';
    const opResult = timelineEngine.applyOperations(
      id,
      [
        {
          type: 'addClip',
          trackId,
          clipType: 'composition',
          compositionId: compId,
          mediaName: updatedComp.renderedMediaName,
          label: updatedComp.name,
          text: updatedComp.text,
          start: params.start ?? 0,
          duration: params.duration ?? updatedComp.duration,
          inPoint: 0,
          transform: params.transform || {},
          transitionIn: { type: 'fade', duration: 0.3 },
          transitionOut: { type: 'fade', duration: 0.3 },
          notes: updatedComp.rationale
        }
      ],
      {
        expectedRevision: params.expectedRevision,
        client: params.client || 'mcp-client',
        tool: 'motion_attach_to_timeline',
        summary: `Composição "${updatedComp.name}" anexada na faixa ${trackId}`
      }
    );

    return {
      ok: true,
      composition: updatedComp,
      timelineRevision: opResult.revision,
      timelineDuration: opResult.duration
    };
  }
}

const motionService = new MotionService();

module.exports = {
  motionService,
  MotionService,
  MOTION_TEMPLATES,
  PALETTES
};
