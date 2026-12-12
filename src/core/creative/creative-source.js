'use strict';

const json = o => JSON.stringify(o).replace(/</g, '\\u003c');
const RICH_TAGS = new Set(['em', 'strong', 'b', 'i', 'br']);
const RICH = /<\/?(em|strong|b|i|br)\b[^>]*>/i;
const TOKENS = `:root{--paper:#f3eee5;--paper-2:#e3dace;--ink:#191b24;--yellow:#b4a1ee;--red:#cc555c;--orange:#d59a60;--bg:var(--paper);--fg:var(--ink);--accent:var(--yellow);--muted:#656577;--font-display:'EB Garamond',Georgia,serif;--font-label:Inter,sans-serif;--font-hand:'EB Garamond',serif;--font-body:Inter,sans-serif;--font-mono:'JetBrains Mono',monospace;--wt-thin:400;--wt-reg:400;--wt-bold:700;--wt-black:700;--size-mega:260px;--size-display:140px;--size-title:92px;--size-headline:56px;--size-body:32px;--size-label:24px;--size-tiny:18px;--track-tight:-.03em;--track-wide:.16em;--radius:6px;--pad:56px;--grid-line:#191b2410;--grid-size:64px;--tex-grain:none;--tex-halftone:radial-gradient(circle,#191b24 1px,transparent 1.5px);--tex-halftone-size:7px 7px;--dur-in:.42s;--dur-out:.3s;--ease-out:cubic-bezier(.16,1,.3,1);--ease-in:cubic-bezier(.5,0,.75,0);--ease-snap:cubic-bezier(.16,1,.3,1);--marker-skew:-1.4deg}
html,body{margin:0;background:transparent;overflow:hidden}*{box-sizing:border-box}`;

/**
 * Como o runtime do HyperFrames (init.ts, applyCompositionSizing/applyClipLayout): a composição raiz recebe em
 * linha o tamanho de data-width/data-height, posição relativa (se não tiver) e overflow escondido. Os blocos do
 * catálogo contam com isso: raiz só com filhos absolutos ficava com altura 0 e, com overflow:hidden, o quadro
 * saía vazio (vfx-liquid-background). Raiz = a marcada data-root="true", senão a primeira composição.
 */
function sizeRootComposition(body) {
  const roots = [];
  const walk = n => { if (n.attrs?.some(a => a.name === 'data-composition-id')) roots.push(n); for (const c of n.childNodes || []) walk(c); };
  walk(body);
  const root = roots.find(n => n.attrs.some(a => a.name === 'data-root' && a.value === 'true')) || roots[0];
  if (!root) return;
  const attr = name => root.attrs.find(a => a.name === name)?.value;
  const px = v => { const n = Number.parseFloat(v); return Number.isFinite(n) && n > 0 ? `${n}px` : null; };
  const w = px(attr('data-width')), h = px(attr('data-height'));
  if (!w && !h) return;
  const style = (attr('style') || '').trim().replace(/;\s*$/, '');
  const add = [/(^|;)\s*position\s*:/i.test(style) ? '' : 'position:relative', 'overflow:hidden',
    w && `width:${w}`, h && `height:${h}`, w && `--comp-width:${w}`, h && `--comp-height:${h}`].filter(Boolean).join(';');
  const value = style ? `${style};${add}` : add;
  const at = root.attrs.find(a => a.name === 'style');
  if (at) at.value = value; else root.attrs.push({ name: 'style', value });
}

async function prepareDocument(source, spec, { nonce, host }) {
  const { parse, serialize, parseFragment } = await import('parse5');
  const doc = parse(source);
  const richNodes = (nodes, parent) => nodes.flatMap(c => {
    if (c.nodeName === '#text') return [{ nodeName: '#text', value: c.value, parentNode: parent }];
    if (!RICH_TAGS.has(c.tagName)) return richNodes(c.childNodes || [], parent);
    const el = { nodeName: c.tagName, tagName: c.tagName, attrs: [], namespaceURI: c.namespaceURI, parentNode: parent, childNodes: [] };
    el.childNodes = richNodes(c.childNodes || [], el);
    return [el];
  });
  let gsapSeen = false, threeGlobal = false;
  const find = (n, tag) => n.tagName === tag ? n : (n.childNodes || []).map(c => find(c, tag)).find(Boolean);
  const head = find(doc, 'head'), body = find(doc, 'body');
  function processNode(n) {
    const a = Object.fromEntries((n.attrs || []).map(v => [v.name, v.value]));
    if (n.tagName === 'script') {
      // This is dependency localization, NOT the security boundary (Chromium + CSP + Job).
      if (a.src && /gsap(?:\.min)?\.js(?:\?|$)/i.test(a.src)) { a.src = `${host}/runtime/gsap.js`; gsapSeen = true; }
      // three.js clássico (global THREE) da CDN: vira o three local, que é módulo; os scripts escritos depois
      // dele no bloco passam a módulo também, senão rodariam antes de o THREE existir (ver three-global.js)
      else if (a.src && /(?:^|\/)three(?:\.min)?\.js(?:\?|$)/i.test(a.src)) { a.src = `${host}/runtime/three-global.js`; a.type = 'module'; threeGlobal = true; }
      else if (threeGlobal && !a.src && (!a.type || /^(text|application)\/(java|ecma)script$/i.test(a.type))) a.type = 'module';
      a.nonce = nonce;
    }
    if (n.tagName === 'link' && /tokens\.css$/.test(a.href || '')) { n.tagName = 'style'; n.nodeName = 'style'; n.attrs = []; n.childNodes = [{ nodeName: '#text', value: TOKENS, parentNode: n }]; }
    else if (n.attrs) n.attrs = Object.entries(a).map(([name, value]) => ({ name, value }));
    const slot = a['data-slot'] || a.id;
    if (slot && Object.hasOwn(spec.parameters || {}, slot)) {
      const val = spec.parameters[slot];
      if (typeof val === 'number' || (typeof val === 'string' && !RICH.test(val))) n.childNodes = [{ nodeName: '#text', value: String(val), parentNode: n }];
      // slots "richtext" do catálogo pedem ênfase com <em>: só em/strong/b/i/br, sem atributos; o resto vira texto
      else if (typeof val === 'string') n.childNodes = richNodes(parseFragment(val).childNodes, n);
    }
    for (const attr of n.attrs || []) {
      const asset = spec.assets?.find(v => attr.value === `asset:${v.id}`);
      if (asset) attr.value = `${host}/assets/${asset.id}`;
    }
    // Mídia declarada pode ser lida em pixels (getImageData/brightestColumn): o frame é de origem opaca,
    // então sem CORS o canvas fica "tainted". O servidor do worker já responde ACAO:*; aqui só pedimos
    // a carga em modo CORS. Não amplia acesso: são apenas os assets que a própria composição declarou.
    if (['img', 'video', 'audio'].includes(n.tagName) && n.attrs?.some(at => at.value?.startsWith?.(`${host}/assets/`)) && !n.attrs.some(at => at.name === 'crossorigin')) n.attrs.push({ name: 'crossorigin', value: 'anonymous' });
    for (const child of n.childNodes || []) processNode(child);
    if (n.content) processNode(n.content);
  }
  processNode(doc);
  // Some official registry blocks use <template> form. Mount in a normal document
  // while preserving their scripts and ids, without the full Studio application.
  if (body.childNodes.filter(n => n.tagName).every(n => ['template', 'script', 'style'].includes(n.tagName))) {
    body.childNodes = body.childNodes.flatMap(n => n.tagName === 'template' ? n.content.childNodes : [n]);
  }
  sizeRootComposition(body);
  const appendMarkup = (parent, markup, first = false) => {
    const f = parse(`<html><head></head><body>${markup}</body></html>`);
    const nodes = find(f, 'body').childNodes; nodes.forEach(n => { n.parentNode = parent; });
    if (first) parent.childNodes.unshift(...nodes); else parent.childNodes.push(...nodes);
  };
  let fonts = '';
  for (const [family, file, weight] of [['Inter', 'Inter-400', 400], ['Inter', 'Inter-700', 700], ['Inter', 'Inter-800', 800], ['Inter', 'Inter-900', 900], ['EB Garamond', 'EBGaramond-400', 400], ['EB Garamond', 'EBGaramond-700', 700], ['JetBrains Mono', 'JetBrainsMono-400', 400]]) fonts += `@font-face{font-family:'${family}';src:url('${host}/assets/${file}.woff2');font-weight:${weight}}`;
  appendMarkup(head, `<style>${fonts}${TOKENS}body{width:${spec.width}px;height:${spec.height}px}</style>`, true);
  // GSAP em force3D "auto" põe translate3d no elemento enquanto anima: o Chromium o promove a camada e o desenho
  // da borda passa a depender do que a camada mostrou antes (medido: o mesmo instante, vindo de trás ou da frente,
  // diferia em 253 px com Δ36 no rascunho e derrubava o render como "não determinístico"). Captura quadro a quadro
  // não ganha nada com a camada: desliga assim que o GSAP aparece, venha por <script> ou por import.
  const gsapFlat = `(()=>{let g;try{Object.defineProperty(window,'gsap',{configurable:true,enumerable:true,get:()=>g,set:v=>{g=v;try{v.config({force3D:false})}catch{}}})}catch{}})();`;
  const boot = `${gsapFlat}window.__creativeParams=${json(spec.parameters || {})};window.__creativeContext=${json({ duration: spec.duration, fps: spec.fps, width: spec.width, height: spec.height, timeOffset: 0, words: [], markers: [], ...(spec.context || {}), seed: spec.seed })};window.__creativeTime=0;window.__timelines={};
    // Seeded random at initialization; render determinism is verified by shuffled-time captures.
    let seed=${Number(spec.seed) || 12345}; Math.random=()=>{seed=(Math.imul(seed,1664525)+1013904223)|0;return(seed>>>0)/4294967296};
    const NativeDate=Date;Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[0]))}static now(){return window.__creativeTime*1000}};
    performance.now=()=>window.__creativeTime*1000;`;
  // media-frames.js vem antes de qualquer script da composição: registra os contextos de canvas (opacidade)
  // e instala a substituição de quadros de <video> pré-decodificados (ver media-frame-source.js).
  appendMarkup(head, `<script nonce="${nonce}">${boot}</script><script nonce="${nonce}" src="${host}/runtime/media-frames.js"></script><script nonce="${nonce}" src="${host}/runtime/director-camera.js"></script><script nonce="${nonce}" src="${host}/runtime/hyperframes-waapi.js"></script><script nonce="${nonce}" src="${host}/runtime/hyperframes-path-traveler.js"></script><script type="importmap" nonce="${nonce}">${json({ imports: { three: `${host}/runtime/three.module.js`, 'three/addons/': `${host}/runtime/three-addons/`, 'creative/stage': `${host}/runtime/stage-kit.js`, 'creative/kit': `${host}/runtime/creative-kit.js`, 'creative/shader': `${host}/runtime/procedural-shader.js`, gsap: `${host}/runtime/gsap-module.js` } })}</script>`, true);
  // Registry snippets sometimes assume the parent provides GSAP.
  if (!gsapSeen && /\bgsap\b/.test(source)) appendMarkup(head, `<script nonce="${nonce}" src="${host}/runtime/gsap.js"></script>`);
  const colors = Object.entries(spec.parameters?.tokens || {}).filter(([k, v]) => /^--[a-z][a-z0-9-]*$/i.test(k) && typeof v === 'string' && /^#[0-9a-f]{3,8}$/i.test(v)).map(([k, v]) => `${k}:${v}`).join(';');
  if (colors) appendMarkup(head, `<style>:root{${colors}}</style>`);
  return serialize(doc);
}
module.exports = { prepareDocument, TOKENS };
