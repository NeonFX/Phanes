/*
 * Phanes — componentes de motion (navegador + Node).
 *
 * Poucos componentes, bem acabados, que geram NÓS EDITÁVEIS de um clipe motion (motion-graph.js): depois de
 * instanciado, cada parte (texto, forma, máscara, keyframe, comportamento) é um nó comum da cena — dá para
 * selecionar, mover, re-temporizar, trocar cor ou apagar, no editor ou pelo MCP. Textos e cores ficam ligados a
 * parâmetros ({"$p": nome} / {{nome}}), então trocar o parâmetro atualiza a cena sem reconstruí-la; listas
 * (etapas, itens) são estruturais: mudam a quantidade de nós e pedem reinstanciar.
 *
 * Os padrões são contidos de propósito (movimento curto, curvas expo/spring, sem brilho exagerado): o exagero
 * é uma escolha explícita (parâmetro "energy"), não o padrão.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CSMotionComponents = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const fin = (v, d = 0) => (Number.isFinite(+v) ? +v : d);
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const P = name => ({ $p: name });
  const str = (v, d) => (typeof v === 'string' && v.trim() ? v : d);
  const list = (v, d) => (Array.isArray(v) && v.length ? v.map(x => String(x).slice(0, 80)) : d);

  // paleta neutra (o acento vem do parâmetro): tinta clara, placa escura, tinta secundária
  const INK = '#F4F1EA', PLATE = '#0E1117', MUTED = '#A9A39A';

  function energyOf(p) { return clamp(fin(p.energy, 1), 0.4, 2); }

  /* ------------------------------------------------------------------ 1. manchete cinética */

  function kineticHeadline(p, o) {
    const size = clamp(fin(p.size, Math.round(o.H * 0.11)), 24, 400);
    const e = energyOf(p), at = o.at, dur = o.duration;
    const exitAt = Math.max(at + 1.2, dur - 0.65);
    const style = ['rise', 'blur', 'type', 'cascade'].includes(p.style) ? p.style : 'rise';
    const titleAnim = {
      rise: [{ unit: 'word', mode: 'in', at: at + 0.15, stagger: 0.07 / e, duration: 0.8 / e, ease: 'expo-out', from: { y: size * 1.08 }, clip: 'line' }],
      blur: [{ unit: 'word', mode: 'in', at: at + 0.12, stagger: 0.09 / e, duration: 0.9 / e, ease: 'cubic-out', from: { opacity: 0, blur: 14, y: size * 0.12, scale: 1.06 } }],
      type: [{ unit: 'char', mode: 'in', at: at + 0.1, stagger: 0.035 / e, duration: 0.05, ease: 'linear', from: { opacity: 0 } }],
      cascade: [{ unit: 'char', mode: 'in', at: at + 0.12, stagger: 0.022 / e, duration: 0.7 / e, ease: 'back-out(1.4)', from: { opacity: 0, y: -size * 0.45, rotation: -12 } }]
    }[style];
    const exit = style === 'rise'
      ? { unit: 'word', mode: 'out', at: exitAt, stagger: 0.035, duration: 0.45, ease: 'cubic-in', to: { y: -size * 1.08 }, clip: 'line' }
      : { unit: 'word', mode: 'out', at: exitAt, stagger: 0.03, duration: 0.4, ease: 'cubic-in', to: { opacity: 0, blur: 8 } };
    return {
      label: 'Manchete cinética', prefix: 'headline',
      params: { kicker: str(p.kicker, 'CAPÍTULO 02'), title: str(p.title, 'Ideias que se movem'), accent: str(p.accent, '#E8C27A'), color: str(p.color, INK) },
      schema: { kicker: { type: 'text', label: 'Rótulo' }, title: { type: 'text', label: 'Título' }, accent: { type: 'color', label: 'Acento' }, color: { type: 'color', label: 'Cor do texto' } },
      nodes: [{
        id: 'root', type: 'group', name: 'Manchete', x: fin(o.x, o.W / 2), y: fin(o.y, o.H / 2),
        // pilha centrada e medida: título em várias linhas empurra rótulo e traço (sem sobreposição)
        layout: { type: 'column', gap: Math.round(size * 0.26), justify: 'center' },
        anim: [{ type: 'exit', at: exitAt + 0.25, duration: 0.4, to: { opacity: 0 } }],
        children: [
          { id: 'kicker', type: 'text', name: 'Rótulo', text: P('kicker'), size: Math.round(size * 0.2), weight: 700, tracking: Math.round(size * 0.055), case: 'upper', fill: P('accent'),
            animators: [{ unit: 'char', mode: 'in', at, stagger: 0.022, duration: 0.45, ease: 'cubic-out', from: { opacity: 0, x: -10 } }] },
          { id: 'title', type: 'text', name: 'Título', text: P('title'), size, weight: fin(p.weight, 800), font: str(p.font, 'Inter'), lineHeight: 1.04, tracking: -Math.round(size * 0.02), maxWidth: Math.round(o.W * 0.82), fill: P('color'),
            animators: [...titleAnim, exit] },
          { id: 'rule', type: 'line', name: 'Traço', points: [[-size * 0.6, 0], [size * 0.6, 0]], stroke: P('accent'), strokeWidth: Math.max(2, size * 0.04), lineCap: 'round',
            anim: [{ type: 'draw', at: at + 0.55, duration: 0.7 / e, ease: 'expo-out' }, { type: 'exit', at: exitAt, duration: 0.35, to: { trimStart: 1 }, ease: 'cubic-in' }] }
        ]
      }]
    };
  }

  /* ------------------------------------------------------------------ 2. lower third */

  function lowerThird(p, o) {
    const at = o.at, dur = o.duration, e = energyOf(p);
    const W = clamp(fin(p.width, Math.round(o.W * 0.34)), 240, 1600), H = Math.round(W * 0.2);
    const exitAt = Math.max(at + 1, dur - 0.6);
    const glass = p.glass !== false;
    const reveal = 0.6 / e;
    return {
      label: 'Lower third', prefix: 'lower',
      params: { name: str(p.name, 'Marina Duarte'), role: str(p.role, 'Diretora de fotografia'), accent: str(p.accent, '#E8C27A'), ink: str(p.ink, INK), plate: str(p.plate, PLATE) },
      schema: { name: { type: 'text', label: 'Nome' }, role: { type: 'text', label: 'Função' }, accent: { type: 'color', label: 'Acento' }, ink: { type: 'color', label: 'Texto' }, plate: { type: 'color', label: 'Placa' } },
      nodes: [{
        id: 'root', type: 'group', name: 'Lower third', x: fin(o.x, Math.round(o.W * 0.065)), y: fin(o.y, Math.round(o.H * 0.8)),
        anim: [{ type: 'exit', at: exitAt, duration: 0.45, ease: 'cubic-in', to: { opacity: 0, x: -24 } }],
        children: [
          { id: 'plate', type: 'rect', name: 'Placa', w: W, h: H, anchorX: 0, radius: Math.round(H * 0.12), fill: P('plate'), opacity: glass ? 0.72 : 0.94,
            ...(glass ? { backdrop: { blur: 22, saturate: 1.25, brightness: 0.92 } } : {}),
            shadow: { blur: 40, y: 14, opacity: 0.35 },
            mask: { shape: 'rect', x: 0, y: 0, w: 0, h: H + 4 },
            keyframes: { 'mask.w': [{ t: at + 0.05, v: 0, e: 'expo-out' }, { t: at + 0.05 + reveal, v: W }], 'mask.x': [{ t: at + 0.05, v: 0, e: 'expo-out' }, { t: at + 0.05 + reveal, v: W / 2 }] } },
          { id: 'bar', type: 'rect', name: 'Barra', w: Math.max(4, Math.round(H * 0.05)), h: H, anchorX: 0, fill: P('accent'),
            anim: [{ type: 'enter', at, duration: 0.45 / e, ease: 'expo-out', from: { scaleY: 0 } }] },
          { id: 'name', type: 'text', name: 'Nome', text: P('name'), x: Math.round(H * 0.3), y: -Math.round(H * 0.15), anchorX: 0, align: 'left', size: Math.round(H * 0.33), weight: 800, fill: P('ink'), tracking: -0.5,
            animators: [{ unit: 'char', mode: 'in', at: at + 0.22, stagger: 0.016, duration: 0.45, ease: 'cubic-out', from: { opacity: 0, x: -12, blur: 5 } }] },
          { id: 'role', type: 'text', name: 'Função', text: P('role'), x: Math.round(H * 0.3), y: Math.round(H * 0.24), anchorX: 0, align: 'left', size: Math.round(H * 0.16), weight: 700, tracking: Math.round(H * 0.022), case: 'upper', fill: P('accent'),
            animators: [{ unit: 'word', mode: 'in', at: at + 0.4, stagger: 0.06, duration: 0.5, ease: 'cubic-out', from: { opacity: 0, y: 8 } }] }
        ]
      }]
    };
  }

  /* ------------------------------------------------------------------ 3. cartão flutuante (vidro 2.5D) */

  function floatingCard(p, o) {
    const at = o.at, dur = o.duration, e = energyOf(p);
    const W = clamp(fin(p.width, Math.round(o.W * 0.27)), 220, 1400), H = Math.round(W * 0.62);
    const tilt = clamp(fin(p.tilt, -16), -60, 60);
    const exitAt = Math.max(at + 1.2, dur - 0.6);
    const pad = Math.round(W * 0.085);
    return {
      label: 'Cartão flutuante', prefix: 'card',
      params: { value: str(p.value, '87%'), title: str(p.title, 'Retenção no primeiro minuto'), body: str(p.body, 'Média dos últimos 12 vídeos, medida no corte final.'), accent: str(p.accent, '#E8C27A'), ink: str(p.ink, INK) },
      schema: { value: { type: 'text', label: 'Destaque' }, title: { type: 'text', label: 'Título' }, body: { type: 'text', label: 'Texto' }, accent: { type: 'color', label: 'Acento' }, ink: { type: 'color', label: 'Texto' } },
      nodes: [{
        id: 'root', type: 'group', name: 'Cartão', isolate: true, x: fin(o.x, Math.round(o.W * 0.7)), y: fin(o.y, Math.round(o.H * 0.48)), w: W, h: H, rotationY: tilt, rotationX: 4,
        backdrop: { blur: 26, saturate: 1.3, brightness: 1.05 },
        shadow: { blur: 70, y: 30, opacity: 0.38 },
        anim: [
          { type: 'enter', at, duration: 0.9 / e, ease: 'expo-out', from: { rotationY: tilt * 1.9, z: 260, opacity: 0, y: 40 } },
          { type: 'oscillate', period: 7, props: { rotationY: 2.2, y: 6 } },
          { type: 'exit', at: exitAt, duration: 0.5, ease: 'cubic-in', to: { opacity: 0, z: 180, rotationY: -tilt * 0.6 } }
        ],
        children: [
          { id: 'glass', type: 'rect', name: 'Vidro', w: W, h: H, radius: Math.round(W * 0.06), fill: { type: 'linear', angle: 135, stops: [[0, '#FFFFFF33'], [1, '#FFFFFF0D']] }, stroke: '#FFFFFF4D', strokeWidth: 1.5 },
          { id: 'dot', type: 'ellipse', name: 'Marcador', x: -W / 2 + pad + 7, y: -H / 2 + pad + 7, w: 14, h: 14, fill: P('accent'), glow: { size: 16, strength: 0.6 } },
          { id: 'value', type: 'text', name: 'Destaque', text: P('value'), x: -W / 2 + pad, y: -H * 0.08, anchorX: 0, align: 'left', size: Math.round(H * 0.3), weight: 800, fill: P('accent'), tracking: -2,
            animators: [{ unit: 'char', mode: 'in', at: at + 0.35, stagger: 0.04, duration: 0.6, ease: 'expo-out', from: { opacity: 0, y: H * 0.12 }, clip: 'line' }] },
          { id: 'title', type: 'text', name: 'Título', text: P('title'), x: -W / 2 + pad, y: H * 0.16, anchorX: 0, align: 'left', size: Math.round(H * 0.085), weight: 700, fill: P('ink'), maxWidth: W - pad * 2,
            animators: [{ unit: 'word', mode: 'in', at: at + 0.5, stagger: 0.04, duration: 0.5, ease: 'cubic-out', from: { opacity: 0, y: 10 } }] },
          { id: 'body', type: 'text', name: 'Texto', text: P('body'), x: -W / 2 + pad, y: H * 0.33, anchorX: 0, anchorY: 0, align: 'left', size: Math.round(H * 0.06), weight: 400, fill: P('ink'), opacity: 0.72, maxWidth: W - pad * 2, lineHeight: 1.35,
            animators: [{ unit: 'line', mode: 'in', at: at + 0.65, stagger: 0.08, duration: 0.55, ease: 'cubic-out', from: { opacity: 0, y: 8 } }] }
        ]
      }]
    };
  }

  /* ------------------------------------------------------------------ 4. fluxo de processo */

  function processFlow(p, o) {
    const steps = list(p.steps, ['Captura', 'Seleção', 'Montagem', 'Entrega']).slice(0, 7);
    const n = steps.length, at = o.at, e = energyOf(p), dur = o.duration;
    const span = Math.min(o.W * 0.78, n * 330), gap = n > 1 ? span / (n - 1) : 0;
    const R = clamp(fin(p.radius, Math.round(o.H * 0.058)), 24, 160);
    const cx = fin(o.x, o.W / 2), cy = fin(o.y, o.H / 2);
    const step = clamp(fin(p.stepTime, Math.min(0.6, (dur - at - 1.6) / Math.max(1, n))), 0.18, 2) / e;
    const exitAt = Math.max(at + n * step + 0.8, dur - 0.6);
    const children = [];
    for (let i = 0; i < n; i++) {
      const x = -span / 2 + i * gap, ti = at + 0.15 + i * step;
      if (i < n - 1) {
        children.push({ id: `link${i + 1}`, type: 'line', name: `Ligação ${i + 1}`, points: [[x + R + 14, 0], [x + gap - R - 14, 0]], stroke: P('ink'), strokeWidth: 3, opacity: 0.4, arrow: 'end', arrowSize: 11,
          anim: [{ type: 'draw', at: ti + step * 0.45, duration: step * 0.7, ease: 'cubic-in-out' }] });
      }
      children.push({
        id: `step${i + 1}`, type: 'group', name: `Etapa ${i + 1}`, x,
        anim: [{ type: 'enter', at: ti, duration: 0.55, ease: 'spring(0.35)', from: { scale: 0.55, opacity: 0 } }, { type: 'pulse', at: ti + step * 0.9, duration: 0.5, to: { scale: 1.06 } }],
        children: [
          { id: `ring${i + 1}`, type: 'ellipse', name: 'Anel', w: R * 2, h: R * 2, fill: P('plate'), stroke: P('accent'), strokeWidth: Math.max(2, R * 0.07),
            anim: [{ type: 'draw', at: ti, duration: 0.6, ease: 'expo-out' }] },
          { id: `num${i + 1}`, type: 'text', name: 'Número', text: String(i + 1).padStart(2, '0'), size: Math.round(R * 0.62), weight: 800, fill: P('accent'), tracking: -1 },
          { id: `label${i + 1}`, type: 'text', name: 'Rótulo', text: `{{steps.${i}}}`, y: R + Math.round(R * 0.7), size: Math.round(R * 0.4), weight: 700, fill: P('ink'), maxWidth: Math.max(160, gap - 30),
            animators: [{ unit: 'word', mode: 'in', at: ti + 0.15, stagger: 0.05, duration: 0.45, ease: 'cubic-out', from: { opacity: 0, y: 12 } }] }
        ]
      });
    }
    return {
      label: 'Fluxo de etapas', prefix: 'flow',
      params: { steps, accent: str(p.accent, '#E8C27A'), ink: str(p.ink, INK), plate: str(p.plate, PLATE) },
      schema: { steps: { type: 'list', label: 'Etapas', structural: true }, accent: { type: 'color', label: 'Acento' }, ink: { type: 'color', label: 'Texto' }, plate: { type: 'color', label: 'Fundo do anel' } },
      nodes: [{ id: 'root', type: 'group', name: 'Fluxo', x: cx, y: cy, anim: [{ type: 'exit', at: exitAt, duration: 0.45, ease: 'cubic-in', to: { opacity: 0, y: 20 } }], children }]
    };
  }

  /* ------------------------------------------------------------------ 5. contador com anel */

  function statCounter(p, o) {
    const at = o.at, dur = o.duration, e = energyOf(p);
    const value = fin(p.value, 87), decimals = Math.round(clamp(fin(p.decimals, 0), 0, 4));
    const suffix = typeof p.suffix === 'string' ? p.suffix.slice(0, 6) : '%', prefix = typeof p.prefix === 'string' ? p.prefix.slice(0, 6) : '';
    const progress = clamp(fin(p.progress, suffix === '%' ? value / 100 : 1), 0, 1);
    const D = clamp(fin(p.size, Math.round(o.H * 0.36)), 120, 1200);
    const count = clamp(fin(p.countTime, 1.6), 0.3, 8) / e;
    const exitAt = Math.max(at + count + 0.8, dur - 0.6);
    return {
      label: 'Contador', prefix: 'stat',
      params: { label: str(p.label, 'retenção média'), accent: str(p.accent, '#E8C27A'), ink: str(p.ink, INK), progress },
      schema: { label: { type: 'text', label: 'Legenda' }, accent: { type: 'color', label: 'Acento' }, ink: { type: 'color', label: 'Texto' }, progress: { type: 'number', label: 'Anel (0–1)', min: 0, max: 1, step: 0.01 } },
      nodes: [{
        id: 'root', type: 'group', name: 'Contador', x: fin(o.x, o.W / 2), y: fin(o.y, o.H / 2),
        anim: [{ type: 'enter', at, duration: 0.6, ease: 'expo-out', from: { scale: 0.9, opacity: 0 } }, { type: 'exit', at: exitAt, duration: 0.45, ease: 'cubic-in', to: { opacity: 0, scale: 0.96 } }],
        children: [
          { id: 'track', type: 'ellipse', name: 'Trilho', w: D, h: D, stroke: P('ink'), strokeWidth: Math.max(4, D * 0.045), opacity: 0.12 },
          { id: 'arc', type: 'ellipse', name: 'Arco', w: D, h: D, rotation: -90, stroke: P('accent'), strokeWidth: Math.max(4, D * 0.045), lineCap: 'round', glow: { size: D * 0.05, strength: 0.5 },
            anim: [{ type: 'draw', at: at + 0.1, duration: count, ease: 'expo-out', to: P('progress') }] },
          // valor e legenda empilhados por layout: legenda longa quebra em linhas sem cobrir o número
          { id: 'readout', type: 'group', name: 'Leitura', layout: { type: 'column', gap: Math.round(D * 0.03), justify: 'center' }, children: [
            { id: 'value', type: 'text', name: 'Valor', text: `${prefix}0${suffix}`, size: Math.round(D * 0.28), weight: 800, fill: P('ink'), tracking: -2, maxWidth: D * 0.86,
              anim: [{ type: 'counter', at: at + 0.1, duration: count, from: 0, to: value, decimals, prefix, suffix, ease: 'expo-out' }] },
            { id: 'caption', type: 'text', name: 'Legenda', text: P('label'), size: Math.round(D * 0.06), weight: 700, tracking: Math.round(D * 0.008), case: 'upper', fill: P('accent'), maxWidth: D * 0.66, lineHeight: 1.15,
              animators: [{ unit: 'word', mode: 'in', at: at + 0.45, stagger: 0.06, duration: 0.5, ease: 'cubic-out', from: { opacity: 0, y: 8 } }] }
          ] }
        ]
      }]
    };
  }

  /* ------------------------------------------------------------------ 6. mapa de conceitos */

  function conceptMap(p, o) {
    const items = list(p.items, ['Movimento', 'Tipografia', 'Câmera', 'Som', 'Cor']).slice(0, 8);
    const n = items.length, at = o.at, dur = o.duration, e = energyOf(p);
    const rad = clamp(fin(p.radius, Math.round(o.H * 0.33)), 120, 1400);
    const C = Math.round(rad * 0.5);
    const exitAt = Math.max(at + 1.6 + n * 0.12, dur - 0.6);
    const children = [
      { id: 'core', type: 'group', name: 'Centro', anim: [{ type: 'enter', at, duration: 0.7 / e, ease: 'spring(0.3)', from: { scale: 0.4, opacity: 0 } }],
        children: [
          { id: 'coreDisc', type: 'ellipse', name: 'Disco', w: C, h: C, fill: { type: 'radial', cx: 0.35, cy: 0.3, r: 0.9, stops: [[0, P('accentLight')], [1, P('accent')]] }, glow: { size: C * 0.18, strength: 0.45 } },
          { id: 'coreText', type: 'text', name: 'Centro', text: P('center'), size: Math.round(C * 0.17), weight: 800, fill: '#14110C', maxWidth: C * 0.82 }
        ] }
    ];
    items.forEach((_, i) => {
      const a = -Math.PI / 2 + (i / n) * Math.PI * 2, x = Math.cos(a) * rad, y = Math.sin(a) * rad * 0.78;
      const ti = at + 0.45 + i * (0.12 / e);
      const r0 = C / 2 + 12, len = Math.hypot(x, y), ux = x / len, uy = y / len;
      children.unshift({ id: `edge${i + 1}`, type: 'line', name: `Ligação ${i + 1}`, points: [[ux * r0, uy * r0], [x - ux * 70, y - uy * 50]], stroke: P('ink'), strokeWidth: 2, opacity: 0.35, dash: [2, 8],
        anim: [{ type: 'draw', at: ti - 0.1, duration: 0.5, ease: 'cubic-out' }] });
      children.push({ id: `item${i + 1}`, type: 'group', name: `Item ${i + 1}`, x, y,
        anim: [{ type: 'enter', at: ti, duration: 0.6, ease: 'back-out(1.6)', from: { scale: 0.6, opacity: 0, x: -ux * 40, y: -uy * 40 } }, { type: 'wiggle', frequency: 0.25, seed: i + 3, amount: { x: 5, y: 5 } }],
        children: [
          { id: `pill${i + 1}`, type: 'rect', name: 'Pílula', w: 220, h: 64, radius: 32, fill: P('plate'), stroke: P('accent'), strokeWidth: 1.5, shadow: { blur: 24, y: 8, opacity: 0.3 } },
          { id: `itemText${i + 1}`, type: 'text', name: 'Texto', text: `{{items.${i}}}`, size: 26, weight: 700, fill: P('ink'), maxWidth: 200 }
        ] });
    });
    return {
      label: 'Mapa de conceitos', prefix: 'map',
      params: { center: str(p.center, 'Direção'), items, accent: str(p.accent, '#E8C27A'), accentLight: str(p.accentLight, '#FFF1CF'), ink: str(p.ink, INK), plate: str(p.plate, '#151923') },
      schema: { center: { type: 'text', label: 'Centro' }, items: { type: 'list', label: 'Itens', structural: true }, accent: { type: 'color', label: 'Acento' }, accentLight: { type: 'color', label: 'Acento claro' }, ink: { type: 'color', label: 'Texto' }, plate: { type: 'color', label: 'Pílulas' } },
      nodes: [{ id: 'root', type: 'group', name: 'Mapa', x: fin(o.x, o.W / 2), y: fin(o.y, o.H / 2), anim: [{ type: 'exit', at: exitAt, duration: 0.5, ease: 'cubic-in', to: { opacity: 0, scale: 0.97 } }], children }]
    };
  }

  /* ------------------------------------------------------------------ 7. foco em interface */

  function uiSpotlight(p, o) {
    const at = o.at, dur = o.duration, e = energyOf(p);
    const tw = clamp(fin(p.w, o.W * 0.22), 20, o.W), th = clamp(fin(p.h, o.H * 0.12), 20, o.H);
    const tx = fin(p.x, o.W * 0.62), ty = fin(p.y, o.H * 0.42); // centro do alvo
    const dim = clamp(fin(p.dim, 0.62), 0, 0.95);
    const move = 0.85 / e;
    const exitAt = Math.max(at + move + 1, dur - 0.55);
    const right = tx < o.W * 0.6;
    const lx = right ? tx + tw / 2 + 60 : tx - tw / 2 - 60;
    return {
      label: 'Foco em interface', prefix: 'spot',
      params: { label: str(p.label, 'Exportar em 4K'), accent: str(p.accent, '#E8C27A'), ink: str(p.ink, INK) },
      schema: { label: { type: 'text', label: 'Chamada' }, accent: { type: 'color', label: 'Acento' }, ink: { type: 'color', label: 'Texto' } },
      nodes: [{
        id: 'root', type: 'group', name: 'Foco', anim: [{ type: 'exit', at: exitAt, duration: 0.45, ease: 'cubic-in', to: { opacity: 0 } }],
        children: [
          { id: 'dim', type: 'rect', name: 'Escurecer', x: o.W / 2, y: o.H / 2, w: o.W + 40, h: o.H + 40, fill: '#05060A', opacity: dim,
            mask: { shape: 'rect', invert: true, x: tx - o.W / 2, y: ty - o.H / 2, w: tw + 28, h: th + 28, radius: 18, feather: 14 },
            anim: [{ type: 'enter', at, duration: 0.5, ease: 'cubic-out', from: { opacity: 0 } }],
            keyframes: {
              'mask.w': [{ t: at, v: o.W * 1.1, e: 'expo-in-out' }, { t: at + move, v: tw + 28 }],
              'mask.h': [{ t: at, v: o.H * 1.1, e: 'expo-in-out' }, { t: at + move, v: th + 28 }],
              'mask.x': [{ t: at, v: 0, e: 'expo-in-out' }, { t: at + move, v: tx - o.W / 2 }],
              'mask.y': [{ t: at, v: 0, e: 'expo-in-out' }, { t: at + move, v: ty - o.H / 2 }]
            } },
          { id: 'frame', type: 'rect', name: 'Moldura', x: tx, y: ty, w: tw + 28, h: th + 28, radius: 18, stroke: P('accent'), strokeWidth: 3, glow: { size: 18, strength: 0.55 },
            anim: [{ type: 'draw', at: at + move - 0.1, duration: 0.6, ease: 'cubic-in-out' }, { type: 'pulse', at: at + move + 0.6, duration: 0.6, to: { scale: 1.025 } }] },
          { id: 'callout', type: 'group', name: 'Chamada', x: lx, y: ty,
            anim: [{ type: 'enter', at: at + move + 0.15, duration: 0.55, ease: 'expo-out', from: { opacity: 0, x: right ? -20 : 20 } }],
            children: [
              { id: 'pill', type: 'rect', name: 'Pílula', anchorX: right ? 0 : 1, w: 30 + str(p.label, 'Exportar em 4K').length * 17, h: 62, radius: 31, fill: '#0E1117', stroke: P('accent'), strokeWidth: 1.5, shadow: { blur: 30, y: 10, opacity: 0.4 } },
              { id: 'text', type: 'text', name: 'Texto', text: P('label'), anchorX: right ? 0 : 1, align: right ? 'left' : 'right', x: right ? 22 : -22, size: 28, weight: 700, fill: P('ink') }
            ] }
        ]
      }]
    };
  }

  /* ------------------------------------------------------------------ 8. parede de cartões 3D */

  function cardWall3d(p, o) {
    const at = o.at, dur = o.duration, e = energyOf(p);
    const media = Array.isArray(p.media) ? p.media.filter(x => typeof x === 'string' && x).slice(0, 16) : [];
    const titles = list(p.items, ['Roteiro', 'Captação', 'Som', 'Cor', 'Motion', 'Legenda', 'Corte', 'Mixagem', 'Revisão', 'Entrega', 'Arquivo', 'Métricas']).slice(0, 16);
    const count = Math.max(media.length, titles.length);
    const cols = Math.min(4, Math.ceil(Math.sqrt(count * 1.6))), rows = Math.ceil(count / cols);
    const cw = Math.round(o.W * 0.19), ch = Math.round(cw * 0.62), gx = cw + 36, gy = ch + 36;
    const nodes = [];
    for (let i = 0; i < count; i++) {
      const c = i % cols, r = Math.floor(i / cols);
      const x = (c - (cols - 1) / 2) * gx, y = (r - (rows - 1) / 2) * gy;
      const dz = ((i * 7919) % 5) * 60 - 120; // relevo determinístico
      const dist = Math.hypot(c - (cols - 1) / 2, r - (rows - 1) / 2);
      const ti = at + 0.1 + dist * 0.16 / e;
      const face = media[i]
        ? { id: `img${i + 1}`, type: 'image', name: 'Imagem', mediaName: media[i], w: cw, h: ch, radius: 16, fit: 'cover', material: { lit: true, roughness: 0.5 } }
        : { id: `face${i + 1}`, type: 'rect', name: 'Face', w: cw, h: ch, radius: 16, fill: { type: 'linear', angle: 160, stops: [[0, '#232838'], [1, '#12151E']] }, stroke: '#FFFFFF1F', strokeWidth: 1.5, material: { lit: true, roughness: 0.45 } };
      nodes.push({ id: `card${i + 1}`, type: 'group', name: `Cartão ${i + 1}`, x, y, z: dz,
        anim: [{ type: 'enter', at: ti, duration: 0.9, ease: 'expo-out', from: { z: 700, opacity: 0, rotationX: -25 } }],
        children: [face, ...(media[i] ? [] : [
          { id: `tag${i + 1}`, type: 'rect', name: 'Marca', x: -cw / 2 + 28, y: -ch / 2 + 28, w: 22, h: 4, radius: 2, fill: P('accent') },
          { id: `title${i + 1}`, type: 'text', name: 'Título', text: `{{items.${i}}}`, x: -cw / 2 + 24, y: ch / 2 - 40, anchorX: 0, align: 'left', size: Math.round(ch * 0.15), weight: 800, fill: P('ink') }
        ])] });
    }
    const push = clamp(fin(p.push, 520), 0, 2000) * e;
    return {
      label: 'Parede 3D', prefix: 'wall',
      params: { items: titles, accent: str(p.accent, '#E8C27A'), ink: str(p.ink, INK) },
      schema: { items: { type: 'list', label: 'Títulos', structural: true }, accent: { type: 'color', label: 'Acento' }, ink: { type: 'color', label: 'Texto' } },
      camera: { x: o.W / 2 - 260, y: o.H / 2 - 120, z: -2667, targetX: o.W / 2, targetY: o.H / 2, targetZ: 0, dof: true, focus: 2400, aperture: 5,
        keyframes: { z: [{ t: at, v: -2667 - push * 0.3, e: 'sine-in-out' }, { t: dur, v: -2667 + push }], x: [{ t: at, v: o.W / 2 - 260, e: 'sine-in-out' }, { t: dur, v: o.W / 2 + 220 }], focus: [{ t: at, v: 2400 + push * 0.3, e: 'sine-in-out' }, { t: dur, v: 2667 - push }] } },
      lights: [{ type: 'ambient', intensity: 0.5 }, { type: 'directional', x: o.W * 0.2, y: -400, z: -1800, intensity: 0.7 }],
      nodes: [{ id: 'root', type: 'group', name: 'Parede', x: o.W / 2, y: o.H / 2, rotationY: -14, rotationX: 6, children: nodes }]
    };
  }

  /* ------------------------------------------------------------------ catálogo */

  const COMPONENTS = {
    'kinetic-headline': { build: kineticHeadline, label: 'Manchete cinética', category: 'tipografia', duration: 4, description: 'Rótulo, título por palavra revelado da linha de base (ou blur/type/cascade) e traço desenhado.', variants: ['rise', 'blur', 'type', 'cascade'] },
    'lower-third': { build: lowerThird, label: 'Lower third', category: 'identificação', duration: 5, description: 'Placa de vidro revelada por máscara, barra de acento, nome por caractere e função.' },
    'floating-card': { build: floatingCard, label: 'Cartão flutuante', category: '2.5D', duration: 5, description: 'Cartão de vidro em perspectiva (desfoca o que está atrás), destaque, título e texto, flutuação leve.' },
    'process-flow': { build: processFlow, label: 'Fluxo de etapas', category: 'explicativo', duration: 6, description: 'Etapas numeradas com anéis desenhados, ligações com seta e pulso em sequência.' },
    'stat-counter': { build: statCounter, label: 'Contador', category: 'dados', duration: 4, description: 'Número contando em sincronia com um anel de progresso e legenda. Na criação: value, prefix, suffix (padrão %), decimals, countTime.' },
    'concept-map': { build: conceptMap, label: 'Mapa de conceitos', category: 'explicativo', duration: 6, description: 'Centro e itens em volta com ligações tracejadas desenhadas e deriva sutil.' },
    'ui-spotlight': { build: uiSpotlight, label: 'Foco em interface', category: 'tutorial', duration: 4, description: 'Escurece a tela e abre uma janela suave até o alvo (x, y, w, h), com moldura e chamada.' },
    'card-wall-3d': { build: cardWall3d, label: 'Parede 3D', category: '3D', duration: 6, description: 'Grade de cartões (títulos ou mídias) em 3D com câmera em movimento, luz e profundidade de campo.' }
  };

  function build(id, params = {}, opts = {}) {
    const c = COMPONENTS[id];
    if (!c) { const err = new Error(`Componente desconhecido: ${id}. Disponíveis: ${Object.keys(COMPONENTS).join(', ')}`); err.code = 'COMPONENT_NOT_FOUND'; throw err; }
    const o = { W: fin(opts.W, 1920), H: fin(opts.H, 1080), at: fin(opts.at), duration: fin(opts.duration, c.duration), x: opts.x, y: opts.y };
    const p = { ...params };
    if (opts.variant && !p.style) p.style = opts.variant;
    const out = c.build(p, o);
    for (const n of out.nodes) n.component = { id, variant: p.style || undefined, version: 1 };
    return out;
  }
  function catalog() {
    return Object.entries(COMPONENTS).map(([id, c]) => ({ id, label: c.label, category: c.category, duration: c.duration, description: c.description, variants: c.variants }));
  }

  return { build, catalog, COMPONENTS };
});
