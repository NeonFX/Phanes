/*
 * Phanes — Compositor compartilhado (navegador + Node).
 *
 * Este módulo é a ÚNICA implementação de "como um instante da timeline vira imagem".
 * O preview do editor web e a exportação final (render-service) chamam renderFrame()
 * com o mesmo modelo canônico de timeline, garantindo consistência entre os dois.
 *
 * Não depende de DOM: recebe um CanvasRenderingContext2D e um "env" com:
 *   env.width / env.height  → tamanho do canvas de saída em pixels
 *   env.getFrame(clip, sourceTime, layer) → { image, width, height, region?, snap? } | null
 *     width/height são as dimensões naturais da mídia. Com region { x, y, w, h } (fração da mídia), a imagem
 *     cobre só essa janela, já no tamanho de tela (exportação); snap = a posição está parada neste instante.
 *   env.createCanvas(w, h)  → canvas auxiliar (offscreen)
 *   env.maxKeySize          → (opcional) limite do lado maior ao processar chroma key
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CSCompositor = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const VISUAL_TRACK_TYPES = ['video', 'overlay', 'adjustment', 'text', 'caption'];
  // Lista única das transições: o editor (biblioteca, inspetor, timeline), o MCP e a validação leem daqui.
  // [id, nome, grupo, letra na timeline, usa o final do clipe anterior]. O desenho de cada uma está em transitionPose.
  const TRANSITIONS = [
    ['dissolve', 'Dissolver', 'Suaves', 'D', 1], ['blurdissolve', 'Desfoque', 'Suaves', 'B', 1], ['fade', 'Fade (preto)', 'Suaves', 'F', 0], ['flash', 'Flash', 'Suaves', 'L', 0],
    ['dipblack', 'Passar pelo preto', 'Suaves', 'P', 1], ['dipwhite', 'Passar pelo branco', 'Suaves', 'P', 1], ['glow', 'Clarão suave', 'Suaves', 'L', 1], ['filmburn', 'Queima de filme', 'Suaves', 'Q', 1],
    ['slideleft', 'Deslizar ←', 'Deslizar', 'S', 1], ['slideright', 'Deslizar →', 'Deslizar', 'S', 1], ['slideup', 'Deslizar ↑', 'Deslizar', 'S', 1], ['slidedown', 'Deslizar ↓', 'Deslizar', 'S', 1],
    ['pushleft', 'Empurrar ←', 'Deslizar', 'P', 1], ['pushright', 'Empurrar →', 'Deslizar', 'P', 1], ['pushup', 'Empurrar ↑', 'Deslizar', 'P', 1], ['pushdown', 'Empurrar ↓', 'Deslizar', 'P', 1],
    ['wipeleft', 'Cortina ←', 'Cortinas', 'W', 1], ['wiperight', 'Cortina →', 'Cortinas', 'W', 1], ['wipeup', 'Cortina ↑', 'Cortinas', 'W', 1], ['wipedown', 'Cortina ↓', 'Cortinas', 'W', 1],
    ['wipediag', 'Diagonal', 'Cortinas', 'W', 1], ['barn', 'Portas', 'Cortinas', 'W', 1], ['blinds', 'Persianas', 'Cortinas', 'W', 1], ['iris', 'Íris', 'Cortinas', 'I', 1], ['clock', 'Relógio', 'Cortinas', 'R', 1],
    ['barnv', 'Portas ↕', 'Cortinas', 'W', 1], ['blindsv', 'Persianas ↕', 'Cortinas', 'W', 1], ['irisbox', 'Caixa', 'Cortinas', 'I', 1], ['diamond', 'Losango', 'Cortinas', 'I', 1],
    ['wedge', 'Leque', 'Cortinas', 'R', 1], ['checker', 'Xadrez', 'Cortinas', 'W', 1], ['star', 'Estrela', 'Cortinas', 'I', 1], ['heart', 'Coração', 'Cortinas', 'I', 1],
    ['zoom', 'Zoom', 'Movimento', 'Z', 1], ['zoomout', 'Zoom para fora', 'Movimento', 'Z', 1], ['spin', 'Girar', 'Movimento', 'G', 1], ['whipleft', 'Chicote ←', 'Movimento', 'C', 1], ['whipright', 'Chicote →', 'Movimento', 'C', 1],
    ['whipup', 'Chicote ↑', 'Movimento', 'C', 1], ['whipdown', 'Chicote ↓', 'Movimento', 'C', 1], ['crosszoom', 'Zoom cruzado', 'Movimento', 'Z', 1], ['shake', 'Tremor', 'Movimento', 'T', 1],
    ['glitch', 'Glitch', 'Digital', 'X', 1], ['rgbsplit', 'Separação RGB', 'Digital', 'X', 1], ['pixelate', 'Mosaico', 'Digital', 'X', 1]
  ].map(([id, label, group, letter, overlap]) => ({ id, label, group, letter, overlap: Boolean(overlap) }));
  const OVERLAP_TRANSITIONS = TRANSITIONS.filter(t => t.overlap).map(t => t.id);
  const TRANSITION_TYPES = ['none', ...TRANSITIONS.map(t => t.id)];
  // words/letters/typewriter animam o texto por partes (palavra, letra) dentro do bloco: só valem em texto
  const TEXT_UNIT_ANIMS = ['words', 'letters', 'typewriter'];
  // Lista única das animações de entrada/saída e das contínuas: inspetor, biblioteca, validação e MCP leem daqui.
  const ANIMATIONS = [
    ['fade', 'Fade'], ['scale', 'Escala'], ['slide-left', 'Deslizar ←'], ['slide-right', 'Deslizar →'], ['slide-up', 'Deslizar ↑'], ['slide-down', 'Deslizar ↓'],
    ['pop', 'Pop'], ['zoom', 'Zoom'], ['bounce', 'Quicar'], ['spin', 'Girar'], ['blur', 'Desfoque'], ['wipe', 'Revelar'], ['flicker', 'Piscar'], ['shake', 'Tremor']
  ].map(([id, label]) => ({ id, label }));
  const LOOP_ANIMATIONS = [['pulse', 'Pulsar'], ['float', 'Flutuar'], ['swing', 'Balançar'], ['wiggle', 'Agitar'], ['blink', 'Piscar'], ['spin', 'Girar']].map(([id, label]) => ({ id, label }));
  const LOOP_ANIMATION_TYPES = ['none', ...LOOP_ANIMATIONS.map(a => a.id)];
  const ANIMATION_TYPES = ['none', ...ANIMATIONS.map(a => a.id), ...TEXT_UNIT_ANIMS];
  const BLEND_MODES = ['normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten', 'color-dodge', 'color-burn', 'hard-light', 'soft-light', 'difference', 'exclusion', 'lighter'];
  const KEYFRAME_PROPS = ['x', 'y', 'scale', 'rotation', 'opacity', 'volume', 'mask.x', 'mask.y', 'mask.w', 'mask.h', 'mask.feather', 'depth', 'tiltX', 'tiltY'];
  const EFFECT_TYPES = [
    'blur', 'grayscale', 'sepia', 'invert', 'hue', 'vignette',
    'film-grain', 'halation', 'bloom', 'chromatic-aberration', 'vignette-pro', 'light-leak', 'motion-blur', 'lens-distortion', 'vhs-crt',
    'glitch', 'rgb-split', 'pixelate', 'shake', 'zoom-blur', 'tilt-shift', 'sharpen', 'posterize', 'duotone', 'neon-edges', 'mirror', 'strobe', 'letterbox'
  ];

  const TEXT_PRESETS = {
    minimal: {
      label: 'Texto minimalista',
      text: 'Seu texto',
      style: { fontFamily: 'Segoe UI', fontSize: 64, bold: false, color: '#ffffff', align: 'center', shadowColor: '#000000', shadowBlur: 12, shadowOpacity: 0.55, shadowY: 2 },
      pos: { x: 0, y: 0 },
      animation: { in: { type: 'fade', duration: 0.3 }, out: { type: 'fade', duration: 0.3 } }
    },
    cinematic: {
      label: 'Título cinematográfico',
      text: 'TÍTULO',
      style: { fontFamily: 'Georgia', fontSize: 110, bold: false, uppercase: true, letterSpacing: 14, color: '#f3f0e9', align: 'center', shadowColor: '#000000', shadowBlur: 28, shadowOpacity: 0.7, shadowY: 4 },
      pos: { x: 0, y: 0 },
      animation: { in: { type: 'scale', duration: 0.9 }, out: { type: 'fade', duration: 0.6 } }
    },
    highlight: {
      label: 'Legenda destacada',
      text: 'Legenda em destaque',
      style: { fontFamily: 'Segoe UI', fontSize: 54, bold: true, color: '#ffffff', align: 'center', bgColor: '#0b0b0c', bgOpacity: 0.82, bgPadding: 20, bgRadius: 12, strokeColor: '#000000', strokeWidth: 0 },
      pos: { x: 0, y: 0.34 },
      animation: { in: { type: 'fade', duration: 0.15 }, out: { type: 'fade', duration: 0.15 } }
    },
    'lower-third': {
      label: 'Lower-third profissional',
      text: 'Nome da Pessoa\nCargo ou descrição',
      style: { fontFamily: 'Segoe UI', fontSize: 50, bold: true, color: '#ffffff', align: 'left', bgColor: '#101013', bgOpacity: 0.86, bgPadding: 22, bgRadius: 6, accentBar: true, accentColor: '#5b8cff', secondaryScale: 0.62, secondaryColor: '#c9ccd6' },
      pos: { x: -0.24, y: 0.33 },
      animation: { in: { type: 'slide-right', duration: 0.45 }, out: { type: 'fade', duration: 0.3 } }
    },
    // Títulos animados: só estilo e animação que o texto já tem (fontes do pacote), para sair igual em qualquer PC.
    impact: {
      label: 'Impacto', text: 'IMPACTO',
      style: { fontFamily: 'Inter', fontSize: 132, bold: true, uppercase: true, letterSpacing: -2, color: '#ffffff', align: 'center', strokeColor: '#000000', strokeWidth: 10, shadowColor: '#000000', shadowBlur: 0, shadowOpacity: 0.9, shadowY: 8, maxWidth: 0.9 },
      pos: { x: 0, y: 0 },
      animation: { in: { type: 'letters', duration: 0.5 }, out: { type: 'scale', duration: 0.25 } }
    },
    headline: {
      label: 'Manchete', text: 'Uma manchete que chama',
      style: { fontFamily: 'EB Garamond', fontSize: 104, bold: true, color: '#ffffff', align: 'center', shadowColor: '#000000', shadowBlur: 24, shadowOpacity: 0.7, shadowY: 4, maxWidth: 0.8 },
      pos: { x: 0, y: 0 },
      animation: { in: { type: 'words', duration: 0.8 }, out: { type: 'fade', duration: 0.4 } }
    },
    elegant: {
      label: 'Elegante', text: 'Com calma',
      style: { fontFamily: 'EB Garamond', fontSize: 92, italic: true, letterSpacing: 2, color: '#f3e9d2', align: 'center', shadowColor: '#000000', shadowBlur: 30, shadowOpacity: 0.6, shadowY: 3 },
      pos: { x: 0, y: 0 },
      animation: { in: { type: 'letters', duration: 1.1 }, out: { type: 'fade', duration: 0.6 } }
    },
    neon: {
      label: 'Néon', text: 'NÉON',
      style: { fontFamily: 'Inter', fontSize: 116, bold: true, uppercase: true, letterSpacing: 6, color: '#eaffff', align: 'center', strokeColor: '#19e3ff', strokeWidth: 3, shadowColor: '#19e3ff', shadowBlur: 46, shadowOpacity: 1 },
      pos: { x: 0, y: 0 },
      animation: { in: { type: 'fade', duration: 0.5 }, out: { type: 'fade', duration: 0.3 } }
    },
    outline: {
      label: 'Contorno', text: 'CONTORNO',
      style: { fontFamily: 'Inter', fontSize: 128, bold: true, uppercase: true, letterSpacing: 2, color: '#101013', align: 'center', strokeColor: '#ffffff', strokeWidth: 7 },
      pos: { x: 0, y: 0 },
      animation: { in: { type: 'slide-up', duration: 0.45 }, out: { type: 'fade', duration: 0.3 } }
    },
    callout: {
      label: 'Chamada', text: 'OLHA ISSO',
      style: { fontFamily: 'Inter', fontSize: 96, bold: true, uppercase: true, color: '#ffd23f', align: 'center', strokeColor: '#000000', strokeWidth: 8, shadowColor: '#000000', shadowBlur: 10, shadowOpacity: 0.6, shadowY: 4 },
      pos: { x: 0, y: -0.28 },
      animation: { in: { type: 'scale', duration: 0.3 }, out: { type: 'scale', duration: 0.2 } }
    },
    tag: {
      label: 'Etiqueta', text: 'NOVIDADE',
      style: { fontFamily: 'Inter', fontSize: 58, bold: true, uppercase: true, letterSpacing: 3, color: '#16181c', align: 'center', bgColor: '#ffd23f', bgOpacity: 1, bgPadding: 22, bgRadius: 8 },
      pos: { x: 0, y: -0.3 },
      animation: { in: { type: 'slide-down', duration: 0.4 }, out: { type: 'fade', duration: 0.25 } }
    },
    pill: {
      label: 'Cápsula', text: 'Parte 1 de 3',
      style: { fontFamily: 'Inter', fontSize: 46, bold: true, color: '#111114', align: 'center', bgColor: '#ffffff', bgOpacity: 1, bgPadding: 26, bgRadius: 80, shadowColor: '#000000', shadowBlur: 20, shadowOpacity: 0.35, shadowY: 6 },
      pos: { x: 0, y: -0.36 },
      animation: { in: { type: 'slide-down', duration: 0.4 }, out: { type: 'fade', duration: 0.25 } }
    },
    quote: {
      label: 'Citação', text: 'Uma frase que fica na cabeça.\nQuem disse',
      style: { fontFamily: 'EB Garamond', fontSize: 76, italic: true, color: '#ffffff', align: 'left', accentBar: true, accentColor: '#ffd23f', bgColor: '#0b0b0c', bgOpacity: 0.55, bgPadding: 30, bgRadius: 6, secondaryScale: 0.5, secondaryColor: '#d9d4c7', maxWidth: 0.62 },
      pos: { x: 0, y: 0.05 },
      animation: { in: { type: 'words', duration: 1 }, out: { type: 'fade', duration: 0.4 } }
    },
    typed: {
      label: 'Máquina de escrever', text: '> digitando…',
      style: { fontFamily: 'JetBrains Mono', fontSize: 58, color: '#d7ffd9', align: 'left', bgColor: '#0b0f0c', bgOpacity: 0.85, bgPadding: 24, bgRadius: 8, maxWidth: 0.8 },
      pos: { x: 0, y: 0.1 },
      animation: { in: { type: 'typewriter', duration: 1.2 }, out: { type: 'fade', duration: 0.2 } }
    },
    credit: {
      label: 'Crédito', text: 'DIREÇÃO\nSeu Nome',
      style: { fontFamily: 'Inter', fontSize: 30, uppercase: false, letterSpacing: 8, color: '#c9ccd6', align: 'center', secondaryScale: 2, secondaryColor: '#ffffff', shadowColor: '#000000', shadowBlur: 14, shadowOpacity: 0.6 },
      pos: { x: 0, y: 0.3 },
      animation: { in: { type: 'fade', duration: 0.7 }, out: { type: 'fade', duration: 0.7 } }
    },
    caption: {
      label: 'Legenda padrão',
      text: 'Legenda',
      style: { fontFamily: 'Segoe UI', fontSize: 50, bold: true, color: '#ffffff', align: 'center', strokeColor: '#000000', strokeWidth: 5, shadowColor: '#000000', shadowBlur: 6, shadowOpacity: 0.5, maxWidth: 0.86 },
      pos: { x: 0, y: 0.36 },
      animation: { in: { type: 'none', duration: 0 }, out: { type: 'none', duration: 0 } }
    },
    // Estilos só de legenda (caption: true): ficam no gerador e no "Aplicar a todas", não na aba Texto.
    // Os cinéticos acendem palavra a palavra quando a legenda tem tempos por palavra (legendas da fala têm).
    'cap-karaoke': {
      label: 'Karaokê', caption: true, text: 'Cada palavra acende',
      style: { fontFamily: 'Segoe UI', fontSize: 54, bold: true, color: '#ffffff', align: 'center', strokeColor: '#000000', strokeWidth: 5, shadowColor: '#000000', shadowBlur: 8, shadowOpacity: 0.5, maxWidth: 0.84, kinetic: { mode: 'karaoke', activeColor: '#ffd23f', inactiveOpacity: 0.6 } },
      pos: { x: 0, y: 0.34 },
      animation: { in: { type: 'none', duration: 0 }, out: { type: 'none', duration: 0 } }
    },
    'cap-pop': {
      label: 'Pop', caption: true, text: 'Palavra por palavra',
      style: { fontFamily: 'Segoe UI', fontSize: 64, bold: true, uppercase: true, color: '#ffffff', align: 'center', strokeColor: '#000000', strokeWidth: 7, shadowColor: '#000000', shadowBlur: 10, shadowOpacity: 0.55, shadowY: 3, maxWidth: 0.8, lineHeight: 1.08, kinetic: { mode: 'pop', activeColor: '#7dff6b' } },
      pos: { x: 0, y: 0.2 },
      animation: { in: { type: 'none', duration: 0 }, out: { type: 'none', duration: 0 } }
    },
    'cap-box': {
      label: 'Caixa clara', caption: true, text: 'Legenda em caixa',
      style: { fontFamily: 'Segoe UI', fontSize: 48, bold: true, color: '#111114', align: 'center', bgColor: '#ffffff', bgOpacity: 0.96, bgPadding: 18, bgRadius: 10, strokeWidth: 0, maxWidth: 0.8, kinetic: { mode: 'highlight', activeColor: '#d6336c', activeScale: 0.03 } },
      pos: { x: 0, y: 0.34 },
      animation: { in: { type: 'fade', duration: 0.12 }, out: { type: 'fade', duration: 0.12 } }
    },
    'cap-reveal': {
      label: 'Revelação', caption: true, text: 'Entra com calma',
      style: { fontFamily: 'Georgia', fontSize: 50, bold: false, italic: true, color: '#f6f1e7', align: 'center', strokeWidth: 0, shadowColor: '#000000', shadowBlur: 18, shadowOpacity: 0.75, shadowY: 2, maxWidth: 0.82, kinetic: { mode: 'reveal' } },
      pos: { x: 0, y: 0.35 },
      animation: { in: { type: 'none', duration: 0 }, out: { type: 'fade', duration: 0.25 } }
    },
    'cap-heat': {
      label: 'Calor', caption: true, text: 'A palavra dita brilha',
      style: { fontFamily: 'Segoe UI', fontSize: 56, bold: true, color: '#ffffff', align: 'center', strokeColor: '#140a06', strokeWidth: 5, shadowColor: '#000000', shadowBlur: 8, shadowOpacity: 0.5, maxWidth: 0.84, kinetic: { mode: 'heat', activeColor: '#ff7a3d', cool: 0.5 } },
      pos: { x: 0, y: 0.34 },
      animation: { in: { type: 'none', duration: 0 }, out: { type: 'none', duration: 0 } }
    },
    'cap-news': {
      label: 'Noticiário', caption: true, text: 'Faixa de notícia',
      style: { fontFamily: 'Segoe UI', fontSize: 42, bold: true, uppercase: true, letterSpacing: 1, color: '#ffffff', align: 'left', bgColor: '#0e1116', bgOpacity: 0.9, bgPadding: 16, bgRadius: 2, accentBar: true, accentColor: '#ffcc00', strokeWidth: 0, maxWidth: 0.86 },
      pos: { x: 0, y: 0.36 },
      animation: { in: { type: 'slide-right', duration: 0.25 }, out: { type: 'fade', duration: 0.15 } }
    },
    'cap-outline': {
      label: 'Contorno grosso', caption: true, text: 'Impacto total',
      style: { fontFamily: 'Impact', fontSize: 72, bold: false, uppercase: true, letterSpacing: 1, color: '#ffe14d', align: 'center', strokeColor: '#000000', strokeWidth: 9, shadowColor: '#000000', shadowBlur: 0, shadowOpacity: 0.8, shadowY: 5, maxWidth: 0.8, lineHeight: 1.04 },
      pos: { x: 0, y: 0.22 },
      animation: { in: { type: 'scale', duration: 0.18 }, out: { type: 'none', duration: 0 } }
    },
    // Legendas de corte (TikTok, Reels, Shorts): 1 a 3 palavras grandes, peso 900, contorno e sombra dura
    'cap-viral': {
      label: 'Viral', caption: true, text: 'Palavra por palavra',
      style: { fontFamily: 'Inter', weight: 900, bold: true, fontSize: 88, uppercase: true, letterSpacing: -1, color: '#ffffff', align: 'center', strokeColor: '#000000', strokeWidth: 9, shadowColor: '#000000', shadowBlur: 0, shadowOpacity: 0.85, shadowY: 7, shadowStroke: true, maxWidth: 0.86, lineHeight: 1.02, kinetic: { mode: 'pop', activeColor: '#ffe600', emphasisColor: '#3dff7a', emphasisScale: 1.12 } },
      pos: { x: 0, y: 0.16 },
      animation: { in: { type: 'none', duration: 0 }, out: { type: 'none', duration: 0 } }
    },
    'cap-boxed': {
      label: 'Destaque', caption: true, text: 'A palavra ganha caixa',
      style: { fontFamily: 'Inter', weight: 900, bold: true, fontSize: 80, uppercase: true, letterSpacing: -0.5, color: '#ffffff', align: 'center', strokeColor: '#000000', strokeWidth: 8, shadowColor: '#000000', shadowBlur: 0, shadowOpacity: 0.8, shadowY: 6, shadowStroke: true, maxWidth: 0.86, lineHeight: 1.12, kinetic: { mode: 'box', activeColor: '#ffffff', activeBg: '#ff2e63', activeScale: 0.06, emphasisColor: '#ffe600' } },
      pos: { x: 0, y: 0.16 },
      animation: { in: { type: 'none', duration: 0 }, out: { type: 'none', duration: 0 } }
    },
    'cap-clean': {
      label: 'Limpo', caption: true, text: 'Frase inteira, calma',
      style: { fontFamily: 'Inter', weight: 800, bold: true, fontSize: 60, color: '#ffffff', align: 'center', strokeColor: '#151515', strokeWidth: 5, shadowColor: '#000000', shadowBlur: 14, shadowOpacity: 0.9, shadowY: 3, maxWidth: 0.82, lineHeight: 1.14, kinetic: { mode: 'karaoke', activeColor: '#ffffff', inactiveOpacity: 0.87, emphasisColor: '#ffd84d' } },
      pos: { x: 0, y: 0.2 },
      animation: { in: { type: 'fade', duration: 0.1 }, out: { type: 'none', duration: 0 } }
    }
  };
  /** Estilos que servem para legenda: os três clássicos e os só de legenda. */
  const CAPTION_PRESETS = ['caption', 'highlight', 'minimal', ...Object.keys(TEXT_PRESETS).filter(k => TEXT_PRESETS[k].caption)];

  // Componentes gráficos nativos (src/engine/graphics.js): require no Node, global CSGraphics no navegador.
  let graphicsLib = null;
  function graphics() {
    if (graphicsLib) return graphicsLib;
    try {
      if (typeof module === 'object' && module.exports && typeof require === 'function') graphicsLib = require('./graphics');
    } catch { /* sem módulo */ }
    if (!graphicsLib && typeof self !== 'undefined' && self.CSGraphics) graphicsLib = self.CSGraphics;
    if (!graphicsLib && typeof globalThis !== 'undefined' && globalThis.CSGraphics) graphicsLib = globalThis.CSGraphics;
    return graphicsLib;
  }

  // Cenas editáveis (clipes "motion": src/engine/motion-graph.js + motion-render.js). Mesmo carregamento dos gráficos.
  let motionGraphLib = null, motionRenderLib = null;
  function motionGraph() {
    if (motionGraphLib) return motionGraphLib;
    try { if (typeof module === 'object' && module.exports && typeof require === 'function') motionGraphLib = require('./motion-graph'); } catch { /* */ }
    if (!motionGraphLib && typeof self !== 'undefined' && self.CSMotionGraph) motionGraphLib = self.CSMotionGraph;
    if (!motionGraphLib && typeof globalThis !== 'undefined' && globalThis.CSMotionGraph) motionGraphLib = globalThis.CSMotionGraph;
    return motionGraphLib;
  }
  function motionRender() {
    if (motionRenderLib) return motionRenderLib;
    try { if (typeof module === 'object' && module.exports && typeof require === 'function') motionRenderLib = require('./motion-render'); } catch { /* */ }
    if (!motionRenderLib && typeof self !== 'undefined' && self.CSMotionRender) motionRenderLib = self.CSMotionRender;
    if (!motionRenderLib && typeof globalThis !== 'undefined' && globalThis.CSMotionRender) motionRenderLib = globalThis.CSMotionRender;
    return motionRenderLib;
  }
  /** O clipe motion tem nós com profundidade (atrás/na frente do apresentador)? */
  function motionHasDepth(clip) {
    return clip.type === 'motion' && Array.isArray(clip.graph?.nodes) && clip.graph.nodes.some(n => n.depth !== undefined || n.keyframes?.depth);
  }

  let colorLib = null;
  function colorPipeline() {
    if (colorLib) return colorLib;
    try {
      if (typeof module === 'object' && module.exports && typeof require === 'function') colorLib = require('./color-pipeline');
    } catch { /* sem módulo */ }
    if (!colorLib && typeof self !== 'undefined' && self.CSColorPipeline) colorLib = self.CSColorPipeline;
    if (!colorLib && typeof globalThis !== 'undefined' && globalThis.CSColorPipeline) colorLib = globalThis.CSColorPipeline;
    return colorLib;
  }

  let opticalLib = null;
  function opticalFx() {
    if (opticalLib) return opticalLib;
    try {
      if (typeof module === 'object' && module.exports && typeof require === 'function') opticalLib = require('./optical-fx');
    } catch { /* sem módulo */ }
    if (!opticalLib && typeof self !== 'undefined' && self.CSOpticalFx) opticalLib = self.CSOpticalFx;
    if (!opticalLib && typeof globalThis !== 'undefined' && globalThis.CSOpticalFx) opticalLib = globalThis.CSOpticalFx;
    return opticalLib;
  }

  const KINETIC_MODES = ['none', 'highlight', 'reveal', 'pop', 'karaoke', 'heat', 'box'];

  const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v));
  const num = (v, d = 0) => (Number.isFinite(+v) ? +v : d);
  const easeIn = p => p * p * p;
  const easeOut = p => 1 - Math.pow(1 - p, 3);
  const easeInOut = p => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2);
  // área da velocidade 'ease' das rampas (quadrática de entrada e saída)
  const easePrimitive = p => p <= 0.5 ? 2 * p ** 3 / 3 : -p + 2 * p * p - 2 * p ** 3 / 3 + 1 / 6;
  const chromaCache = typeof WeakMap === 'function' ? new WeakMap() : null;

  /* ---------- Keyframes ---------- */

  const BASE_KF_BOUNDS = {
    x: [-20000, 20000], y: [-20000, 20000], scale: [0.01, 20], rotation: [-3600, 3600],
    opacity: [0, 1], volume: [0, 4],
    'mask.x': [-1, 1], 'mask.y': [-1, 1], 'mask.w': [0.02, 3], 'mask.h': [0.02, 3], 'mask.feather': [0, 300],
    depth: [-10, 10], tiltX: [-85, 85], tiltY: [-85, 85],
    'adjustment.intensity': [0, 100],
    'color.exposure': [-100, 100], 'color.brightness': [-100, 100], 'color.contrast': [-100, 100],
    'color.temperature': [-100, 100], 'color.tint': [-100, 100], 'color.saturation': [-100, 100],
    'color.vibrance': [-100, 100], 'color.highlights': [-100, 100], 'color.shadows': [-100, 100],
    'color.whites': [-100, 100], 'color.blacks': [-100, 100], 'color.gamma': [0.2, 3.0], 'color.lutIntensity': [0, 100],
    'camera.zoom': [0.2, 8], 'camera.panX': [-20000, 20000], 'camera.panY': [-20000, 20000],
    'camera.roll': [-360, 360], 'camera.blur': [0, 48]
  };

  function isAnimatableProp(name) {
    if (!name || typeof name !== 'string') return false;
    if (Object.hasOwn(BASE_KF_BOUNDS, name)) return true;
    return /^fx\.[\w-]{1,40}\.(amount|radius|threshold|shift|shutterAngle|position|size|midpoint|feather)$/.test(name);
  }

  function keyframeBounds(name) {
    if (Object.hasOwn(BASE_KF_BOUNDS, name)) return BASE_KF_BOUNDS[name];
    if (/^fx\.[\w-]+\.amount$/.test(name)) return [0, 100];
    if (/^fx\.[\w-]+\.radius$/.test(name)) return [1, 80];
    if (/^fx\.[\w-]+\.(threshold|position|feather)$/.test(name)) return [0, 1];
    if (/^fx\.[\w-]+\.shift$/.test(name)) return [0, 40];
    if (/^fx\.[\w-]+\.shutterAngle$/.test(name)) return [45, 360];
    if (/^fx\.[\w-]+\.size$/.test(name)) return [0.5, 4];
    if (/^fx\.[\w-]+\.midpoint$/.test(name)) return [0.05, 0.95];
    return null;
  }

  // Curvas de movimento (src/engine/motion.js): require no Node, global CSMotion no navegador. Sem o módulo, ficam as
  // três curvas antigas (linear, ease, hold), para nenhuma página que carregue só o compositor quebrar.
  let motionLib = null;
  const LEGACY_MOTION = {
    ease: (e, p) => (p <= 0 ? 0 : p >= 1 ? 1 : e === 'hold' ? 0 : e === 'ease' ? easeInOut(p) : p),
    integral: (e, p) => (e === 'hold' ? 0 : e === 'ease' ? easePrimitive(clamp(p)) : clamp(p) ** 2 / 2),
    pathEnabled: () => false,
    normalizeBlur: v => (v && v.enabled !== false ? { shutter: 180, samples: 12 } : null)
  };
  function motion() {
    if (motionLib) return motionLib;
    try {
      if (typeof module === 'object' && module.exports && typeof require === 'function') motionLib = require('./motion');
    } catch { /* sem módulo */ }
    if (!motionLib && typeof self !== 'undefined' && self.CSMotion) motionLib = self.CSMotion;
    if (!motionLib && typeof globalThis !== 'undefined' && globalThis.CSMotion) motionLib = globalThis.CSMotion;
    return motionLib || LEGACY_MOTION;
  }

  function interpolateKeyframes(list, t, fallback) {
    if (!Array.isArray(list) || !list.length) return fallback;
    if (t <= list[0].t) return list[0].v;
    const last = list[list.length - 1];
    if (t >= last.t) return last.v;
    let lo = 0, hi = list.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (list[mid].t <= t) lo = mid; else hi = mid; }
    const a = list[lo], b = list[lo + 1];
    const span = b.t - a.t;
    if (span <= 0) return b.v;
    if (a.e === 'hold') return a.v;
    return a.v + (b.v - a.v) * motion().ease(a.e, (t - a.t) / span);
  }

  /**
   * Posição do clipe em localT. Com clip.motionPath suave (x e y nos mesmos instantes), segue a curva pelos pontos;
   * senão, cada eixo interpola sozinho (trajetória reta entre keyframes). angle: direção do movimento (para orient).
   */
  function position(clip, localT) {
    const M = motion();
    if (M.pathEnabled(clip)) {
      const p = M.pathPosition(clip, localT);
      return { x: p.x, y: p.y, angle: clip.motionPath.orient ? p.angle + num(clip.motionPath.orientOffset) : 0 };
    }
    return { x: prop(clip, 'x', localT), y: prop(clip, 'y', localT), angle: 0 };
  }

  function baseValue(clip, propName) {
    const tr = clip.transform || {};
    switch (propName) {
      case 'x': return num(tr.x);
      case 'y': return num(tr.y);
      case 'scale': return num(tr.scale, 1);
      case 'rotation': return num(tr.rotation);
      case 'opacity': return num(tr.opacity, 1);
      case 'volume': return num(clip.audio?.volume, 1);
      case 'depth': return num(clip.depth);
      case 'tiltX': return num(tr.tiltX);
      case 'tiltY': return num(tr.tiltY);
      case 'adjustment.intensity': return num(clip.adjustment?.intensity, 100);
      default:
        if (propName.startsWith('mask.')) {
          const k = propName.slice(5);
          const defaults = { x: 0, y: 0, w: 0.6, h: 0.6, feather: 0 };
          return num(clip.mask?.[k], defaults[k] ?? 0);
        }
        if (propName.startsWith('color.')) {
          const k = propName.slice(6);
          if (k === 'gamma') return num(clip.color?.gamma, 1);
          if (k === 'lutIntensity') return num(clip.color?.lut?.intensity, 100);
          return num(clip.color?.[k], 0);
        }
        if (propName.startsWith('fx.')) {
          const parts = propName.split('.');
          const fxId = parts[1];
          const field = parts[2];
          const fx = (clip.effects || []).find(f => f && f.id === fxId);
          if (!fx) return 0;
          if (field === 'amount') return num(fx.amount, 50);
          return num(fx.params?.[field], 0);
        }
        if (propName.startsWith('camera.')) {
          return propName === 'camera.zoom' ? 1 : 0;
        }
        return 0;
    }
  }

  function prop(clip, name, localT) {
    const base = baseValue(clip, name);
    const list = clip.keyframes && clip.keyframes[name];
    return list && list.length ? interpolateKeyframes(list, localT, base) : base;
  }

  /* ---------- Tempo de origem (velocidade constante, rampa e congelamento) ---------- */

  function rampPoints(clip) {
    const pts = clip.speedRamp && Array.isArray(clip.speedRamp.points) ? clip.speedRamp.points : null;
    return pts && pts.length >= 2 ? pts : null;
  }

  // One curve and its integral drive video, audio, captions and browser playback (motion.integral: exact for
  // linear/hold/ease, tabulated for the other curves — the same table on both sides).
  function curveIntegral(clip, u) {
    const pts = rampPoints(clip);
    if (!pts) return u * (num(clip.speed, 1) || 1);
    let sum = 0;
    if (u < 0) return u * pts[0].speed;
    const M = motion();
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1], span = b.t - a.t;
      if (span <= 0 || u <= a.t) continue;
      const p = clamp((u - a.t) / span);
      const area = a.e === 'ease' ? easePrimitive(p) : M.integral(a.e, p);
      sum += span * (a.speed * p + (b.speed - a.speed) * area);
    }
    if (u > pts[pts.length - 1].t) sum += (u - pts[pts.length - 1].t) * pts[pts.length - 1].speed;
    return sum;
  }
  function rampWindow(clip) { return clip.speedRamp?.window || { from: 0, to: 1 }; }
  function speedAt(clip, u) {
    const pts = rampPoints(clip);
    if (!pts) return num(clip.speed, 1) || 1;
    const w = rampWindow(clip);
    u = w.from + u * (w.to - w.from);
    if (u <= pts[0].t) return pts[0].speed;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1];
      if (u < b.t) {
        const p = clamp((u - a.t) / Math.max(1e-12, b.t - a.t));
        // 'ease' na velocidade é a derivada da área (quadrática de entrada e saída), como antes
        const e = a.e === 'ease' ? (p < 0.5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2) : motion().ease(a.e, p);
        return a.speed + (b.speed - a.speed) * e;
      }
    }
    return pts[pts.length - 1].speed;
  }
  function instantSpeed(clip, localT) {
    if (clip.freeze) return clip.audio?.playDuringFreeze ? num(clip.speed, 1) : 0;
    return speedAt(clip, localT / Math.max(1e-9, num(clip.duration, 1)));
  }
  function sourceOffset(clip, localT) {
    if (clip.freeze) return 0;
    if (!rampPoints(clip)) return localT * (num(clip.speed, 1) || 1);
    const d = Math.max(1e-9, num(clip.duration, 1)), w = rampWindow(clip), span = w.to - w.from;
    return d * (curveIntegral(clip, w.from + localT / d * span) - curveIntegral(clip, w.from)) / span;
  }
  function sourceTime(clip, localT) {
    let offset = sourceOffset(clip, Math.max(0, localT));
    if (clip.audio?.loop && clip.mediaDuration > clip.inPoint) offset %= clip.mediaDuration - clip.inPoint;
    return Math.max(0, num(clip.inPoint) + offset);
  }
  function sourceSpan(clip) { return sourceOffset(clip, num(clip.duration)); }
  function localTimeForSource(clip, source) {
    let lo = 0, hi = clip.duration;
    for (let i = 0; i < 48; i++) { const mid = (lo + hi) / 2; if (num(clip.inPoint) + sourceOffset(clip, mid) < source) lo = mid; else hi = mid; }
    return (lo + hi) / 2;
  }
  // Audio can opt out of extending the production. Hidden visuals do not extend it.
  // finalDuration is an explicit override; transitions live inside clip intervals.
  function productionDuration(timeline) {
    const tracks = new Map((timeline.tracks || []).map(t => [t.id, t]));
    const clips = timeline.clips || [];
    const end = list => Math.max(0, ...list.map(c => num(c.start) + num(c.duration)));
    const visualEnd = end(clips.filter(c => c.type !== 'audio' && c.extendsProduction !== false && !tracks.get(c.trackId)?.hidden));
    const contentEnd = end(clips.filter(c => c.extendsProduction !== false && !c.audio?.fitToVideo && (c.type === 'audio' ? !tracks.get(c.trackId)?.muted : !tracks.get(c.trackId)?.hidden)));
    return { visualEnd, contentEnd, duration: num(timeline.settings?.finalDuration) > 0 ? num(timeline.settings.finalDuration) : contentEnd };
  }
  /**
   * Cortes: vários vídeos curtos numa timeline, exportados um a um. O trecho de cada corte não é guardado: vem
   * dos clipes marcados com clip.cut (do primeiro começo ao último fim), então aparar, dividir ou apagar dentro
   * dele move os limites junto. timeline.cuts guarda só o nome e os dados editoriais. Ordem = ordem na timeline.
   * Quem define o trecho é a mídia do corte (vídeo e som); texto, legenda e gráfico só contam num corte sem mídia
   * (um título que dura o corte inteiro não segura o limite quando o vídeo é aparado).
   */
  function cutRanges(timeline) {
    const meta = new Map();
    for (const c of Array.isArray(timeline?.cuts) ? timeline.cuts : []) if (c && c.id && !meta.has(c.id)) meta.set(c.id, c);
    const spans = new Map();
    for (const c of timeline?.clips || []) {
      if (!c.cut || !meta.has(c.cut)) continue;
      const s = spans.get(c.cut) || { start: Infinity, end: -Infinity, mStart: Infinity, mEnd: -Infinity, clips: 0 };
      const a = num(c.start), b = a + num(c.duration);
      s.start = Math.min(s.start, a); s.end = Math.max(s.end, b);
      // som de design (efeito, trilha: clip.sfx) anda com o corte mas não marca os limites dele
      if (c.mediaName && (c.type === 'media' || (c.type === 'audio' && !c.sfx))) { s.mStart = Math.min(s.mStart, a); s.mEnd = Math.max(s.mEnd, b); }
      s.clips++;
      spans.set(c.cut, s);
    }
    for (const s of spans.values()) if (s.mEnd > s.mStart) { s.start = s.mStart; s.end = s.mEnd; }
    const r = v => Math.round(v * 1000) / 1000;
    return [...spans].map(([id, s]) => ({ ...meta.get(id), id, start: r(s.start), end: r(s.end), duration: r(s.end - s.start), clipCount: s.clips, media: s.mEnd > s.mStart }))
      .sort((a, b) => a.start - b.start || a.end - b.end)
      .map((c, i) => ({ ...c, index: i + 1 }));
  }
  function audioBus(track, duck) {
    if (!track) return 'other';
    if (duck?.musicTrackId === track.id) return 'music';
    if (duck?.voiceTrackId === track.id) return 'voice';
    return track.role === 'music' ? 'music' : ['voice', 'dialogue', 'narration'].includes(track.role) || track.type !== 'audio' ? 'voice' : 'other';
  }

  /* ---------- Camadas ativas ---------- */

  function isVisual(clip) {
    return clip.type !== 'audio' && !clip.disabled;
  }

  /** Clipe participa da ordenação por profundidade (atrás/na frente do apresentador recortado)? */
  function hasDepth(clip) {
    return !clip.subject && (Number.isFinite(+clip.depth) || Boolean(clip.keyframes?.depth?.length));
  }

  /**
   * Profundidade: quando há um recorte do apresentador (clip.subject) ativo, camadas com
   * "depth" < 0 são desenhadas logo ATRÁS dele e depth >= 0 logo À FRENTE, em ordem crescente.
   * O valor é animável (keyframes "depth"), então um cartão pode passar de trás para a frente
   * num instante exato e reprodutível. Sem recorte ativo, vale a ordem normal das faixas.
   */
  function orderByDepth(layers) {
    const subj = layers.filter(l => l.clip.subject && !l.tail);
    if (!subj.length) return layers;
    const deep = [], rest = [];
    for (const l of layers) {
      // cena motion com nós de profundidade: vira duas passadas (nós atrás e nós na frente do apresentador)
      if (!l.tail && motionHasDepth(l.clip)) { deep.push({ l: { ...l, motionPass: 'behind' }, d: -0.5 }); deep.push({ l: { ...l, motionPass: 'front' }, d: 0.5 }); }
      else if (hasDepth(l.clip)) deep.push({ l, d: prop(l.clip, 'depth', l.localT) });
      else rest.push(l);
    }
    if (!deep.length) return layers;
    deep.sort((a, b) => a.d - b.d);
    const behind = deep.filter(x => x.d < 0).map(x => x.l), front = deep.filter(x => x.d >= 0).map(x => x.l);
    const first = rest.indexOf(subj[0]), last = rest.indexOf(subj[subj.length - 1]);
    return [...rest.slice(0, first), ...behind, ...rest.slice(first, last + 1), ...front, ...rest.slice(last + 1)];
  }

  /**
   * Como uma transição desenha um dos dois lados no ponto p (0..1): `tail` = o clipe que sai (false = o que entra).
   * Devolve só o desvio em relação ao clipe parado; o mesmo cálculo serve ao preview, à exportação e às miniaturas.
   */
  function transitionPose(type, p, W, H, tail) {
    // flash cobre a camada com flashColor (branco se ausente); burn é o clarão quente da queima de filme;
    // fx são efeitos de pixel (optical-fx) que valem só durante a transição
    const o = { alpha: 1, dx: 0, dy: 0, sm: 1, rot: 0, blur: 0, wipe: null, flash: 0 };
    const e = easeInOut(p);
    const tri = 1 - Math.abs(2 * p - 1); // 0 nas pontas, 1 no meio
    const fx = (kind, amount, params) => { if (amount > 0.5) o.fx = [{ id: 'tr', type: kind, amount: Math.min(100, amount), enabled: true, params }]; };
    if (tail) {
      switch (type) {
        case 'whipup': case 'whipdown':
          o.dy = (type === 'whipup' ? -1 : 1) * Math.pow(p, 2.2) * H * 0.9;
          o.blur = Math.sin(Math.PI * Math.min(1, p * 1.1)) * 26;
          break;
        case 'dipblack': case 'dipwhite':
          if (p >= 0.5) o.alpha = 0; else { o.flash = easeInOut(p * 2); if (type === 'dipblack') o.flashColor = '#000000'; }
          break;
        case 'glow': o.blur = tri * 6; break;
        // o clarão é pintado por uma camada só: aqui até o clipe novo aparecer, depois por ele
        case 'filmburn': if (p < 0.305) o.burn = 4 * p * (1 - p); break;
        case 'crosszoom':
          o.sm = 1 + 1.6 * p * p; o.alpha = clamp((0.62 - p) / 0.24);
          fx('zoom-blur', 100 * Math.min(1, p * 2), { centerX: 0.5, centerY: 0.5, samples: 10 });
          break;
        case 'shake':
          o.dx = Math.sin(p * 46) * W * 0.035 * tri; o.dy = Math.cos(p * 39) * H * 0.035 * tri; o.sm = 1 + 0.12 * tri;
          o.blur = tri * 5; o.alpha = clamp((0.6 - p) / 0.2);
          break;
        case 'glitch':
          // os dois se sobrepõem um instante no meio (imagem fantasma), como num corte com falha de sinal
          if (p >= 0.6) o.alpha = 0;
          else fx('glitch', 200 * p, { density: 0.75, shift: 160, rgb: 0.9, speed: 24, seed: 7 });
          break;
        case 'rgbsplit': fx('rgb-split', 100 * tri, { distance: 46, angle: 0 }); break;
        case 'pixelate': fx('pixelate', 100 * tri, { size: 72 }); break;
        case 'whipleft': case 'whipright':
          o.dx = (type === 'whipleft' ? -1 : 1) * Math.pow(p, 2.2) * W * 0.9;
          o.blur = Math.sin(Math.PI * Math.min(1, p * 1.1)) * 26;
          break;
        case 'blurdissolve': o.blur = e * 18; break;
        case 'zoom': o.sm = 1 + 0.5 * e; o.alpha = 1 - p; break;
        case 'pushleft': o.dx = -e * W; break;
        case 'pushright': o.dx = e * W; break;
        case 'pushup': o.dy = -e * H; break;
        case 'pushdown': o.dy = e * H; break;
        case 'zoomout': o.sm = 1 - 0.2 * e; break;
        case 'spin': o.rot = 50 * e; o.sm = 1 + 0.7 * e; o.alpha = 1 - p; o.blur = Math.sin(Math.PI * p) * 10; break;
      }
      return o;
    }
    switch (type) {
      case 'dissolve': case 'fade': o.alpha = p; break;
      case 'dipblack': case 'dipwhite':
        if (p < 0.5) o.alpha = 0; else { o.flash = 1 - easeInOut(p * 2 - 1); if (type === 'dipblack') o.flashColor = '#000000'; }
        break;
      case 'glow': { const k = 4 * p * (1 - p); o.alpha = p; o.flash = k * k * 0.62; o.blur = tri * 6; break; }
      case 'filmburn': o.alpha = clamp((p - 0.3) / 0.4); o.burn = 4 * p * (1 - p); break;
      case 'crosszoom':
        o.sm = 1 + 1.6 * (1 - p) * (1 - p); o.alpha = clamp((p - 0.38) / 0.24);
        fx('zoom-blur', 100 * Math.min(1, (1 - p) * 2), { centerX: 0.5, centerY: 0.5, samples: 10 });
        break;
      case 'shake':
        o.dx = Math.sin(p * 46) * W * 0.035 * tri; o.dy = Math.cos(p * 39) * H * 0.035 * tri; o.sm = 1 + 0.12 * tri;
        o.blur = tri * 5; o.alpha = clamp((p - 0.4) / 0.2);
        break;
      case 'glitch':
        o.alpha = p < 0.4 ? 0 : p < 0.6 ? 0.55 : 1;
        if (p >= 0.4) fx('glitch', 200 * (1 - p), { density: 0.75, shift: 160, rgb: 0.9, speed: 24, seed: 11 });
        break;
      case 'rgbsplit': o.alpha = p; fx('rgb-split', 100 * tri, { distance: 46, angle: 0 }); break;
      case 'pixelate': o.alpha = clamp((p - 0.35) / 0.3); fx('pixelate', 100 * tri, { size: 72 }); break;
      case 'whipup': case 'whipdown':
        o.dy = (type === 'whipup' ? 1 : -1) * Math.pow(1 - p, 4) * H * 0.9;
        o.blur = Math.sin(Math.PI * Math.min(1, p * 1.1)) * 26;
        break;
      case 'barnv': case 'blindsv': case 'irisbox': case 'diamond': case 'wedge': case 'checker': case 'star': case 'heart': o.wipe = { dir: type, p: e }; break;
      case 'slideleft': case 'pushleft': o.dx = (1 - e) * W; break;
      case 'slideright': case 'pushright': o.dx = -(1 - e) * W; break;
      case 'slideup': case 'pushup': o.dy = (1 - e) * H; break;
      case 'slidedown': case 'pushdown': o.dy = -(1 - e) * H; break;
      case 'wipeleft': case 'wiperight': case 'wipeup': case 'wipedown': o.wipe = { dir: type.slice(4), p: e }; break;
      case 'wipediag': case 'barn': case 'blinds': case 'iris': case 'clock': o.wipe = { dir: type === 'wipediag' ? 'diag' : type, p: e }; break;
      case 'zoom': o.alpha = p; o.sm = 0.55 + 0.45 * e; break;
      case 'zoomout': o.alpha = clamp(p * 1.6); o.sm = 1.5 - 0.5 * e; break;
      case 'spin': o.alpha = p; o.rot = -50 * (1 - e); o.sm = 1.7 - 0.7 * e; o.blur = Math.sin(Math.PI * p) * 10; break;
      case 'flash': o.flash = 1 - p; break;
      case 'whipleft': case 'whipright':
        o.dx = (type === 'whipleft' ? 1 : -1) * Math.pow(1 - p, 4) * W * 0.9;
        o.blur = Math.sin(Math.PI * Math.min(1, p * 1.1)) * 26;
        break;
      case 'blurdissolve': o.alpha = p; o.blur = (1 - e) * 18; break;
    }
    return o;
  }

  /** O que a transição pinta por cima da camada (clarão, passagem pelo preto/branco, queima de filme), no quadro W×H. */
  function transitionOverlay(c, pose, W, H) {
    if (pose.flash > 0) {
      c.globalCompositeOperation = 'source-over';
      c.globalAlpha = clamp(pose.flash);
      c.fillStyle = pose.flashColor || '#ffffff';
      c.fillRect(0, 0, W, H);
    }
    if (pose.burn > 0) {
      // manchas quentes que atravessam o quadro e somam luz; no auge estouram quase tudo
      const b = clamp(pose.burn), R = Math.hypot(W, H);
      c.globalCompositeOperation = 'lighter';
      c.globalAlpha = 1;
      for (const [fx0, fy, rad, col] of [[-0.25, 0.3, 0.75, '255,90,10'], [1.2, 0.75, 0.85, '255,40,10'], [0.5, 0.05, 0.6, '255,150,50']]) {
        const x = (fx0 + (0.5 - fx0) * b) * W, y = fy * H;
        const g = c.createRadialGradient(x, y, 0, x, y, rad * R * (0.35 + 0.65 * b));
        g.addColorStop(0, `rgba(${col},${(0.85 * b).toFixed(3)})`);
        g.addColorStop(0.55, `rgba(${col},${(0.4 * b).toFixed(3)})`);
        g.addColorStop(1, `rgba(${col},0)`);
        c.fillStyle = g;
        c.fillRect(0, 0, W, H);
      }
    }
    c.globalAlpha = 1;
    c.globalCompositeOperation = 'source-over';
  }

  /** Traça no contexto (em coordenadas do quadro W×H) a área já revelada de uma cortina; quem chama faz o clip(). */
  function wipePath(c, wipe, W, H) {
    const p = wipe.p;
    c.beginPath();
    switch (wipe.dir) {
      case 'left': c.rect(W * (1 - p), 0, W * p, H); break;
      case 'right': c.rect(0, 0, W * p, H); break;
      case 'up': c.rect(0, H * (1 - p), W, H * p); break;
      case 'diag': c.moveTo(0, 0); c.lineTo(2 * p * W, 0); c.lineTo(0, 2 * p * H); c.closePath(); break;
      case 'barn': c.rect((W / 2) * (1 - p), 0, W * p, H); break;
      case 'blinds': { const n = 8, hh = H / n; for (let i = 0; i < n; i++) c.rect(0, i * hh, W, hh * p + (p >= 1 ? 1 : 0)); break; }
      case 'iris': c.arc(W / 2, H / 2, p * Math.hypot(W, H) / 2, 0, Math.PI * 2); break;
      case 'clock': c.moveTo(W / 2, H / 2); c.arc(W / 2, H / 2, Math.hypot(W, H), -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * p); c.closePath(); break;
      case 'barnv': c.rect(0, (H / 2) * (1 - p), W, H * p); break;
      case 'blindsv': { const n = 12, ww = W / n; for (let i = 0; i < n; i++) c.rect(i * ww, 0, ww * p + (p >= 1 ? 1 : 0), H); break; }
      case 'irisbox': c.rect((W / 2) * (1 - p), (H / 2) * (1 - p), W * p, H * p); break;
      case 'diamond': { const rx = W * p * 1.1, ry = H * p * 1.1; c.moveTo(W / 2, H / 2 - ry); c.lineTo(W / 2 + rx, H / 2); c.lineTo(W / 2, H / 2 + ry); c.lineTo(W / 2 - rx, H / 2); c.closePath(); break; }
      case 'wedge': { const R = Math.hypot(W, H), a = Math.PI * p; c.moveTo(W / 2, H / 2); c.arc(W / 2, H / 2, R, -Math.PI / 2 - a, -Math.PI / 2 + a); c.closePath(); break; }
      case 'checker': {
        // casas alternadas: metade abre na primeira parte, a outra metade na segunda
        const nx = 8, ny = Math.max(2, Math.round((nx * H) / W)), cw = W / nx, ch = H / ny;
        for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
          const q = clamp((i + j) % 2 ? p * 2 - 1 : p * 2);
          if (q > 0) c.rect(i * cw, j * ch, cw * q + (q >= 1 ? 1 : 0), ch + 1);
        }
        break;
      }
      case 'star': {
        const R = p * Math.hypot(W, H) * 1.05, r = R * 0.5;
        for (let i = 0; i < 10; i++) { const a = -Math.PI / 2 + (i * Math.PI) / 5, q = i % 2 ? r : R; c[i ? 'lineTo' : 'moveTo'](W / 2 + Math.cos(a) * q, H / 2 + Math.sin(a) * q); }
        c.closePath();
        break;
      }
      case 'heart': {
        // coração paramétrico (16 sen³, 13 cos − …), crescendo do centro até cobrir o quadro
        const k = (p * Math.hypot(W, H)) / 13;
        for (let i = 0; i <= 48; i++) {
          const a = (i / 48) * Math.PI * 2, sx = 16 * Math.pow(Math.sin(a), 3), sy = 13 * Math.cos(a) - 5 * Math.cos(2 * a) - 2 * Math.cos(3 * a) - Math.cos(4 * a);
          c[i ? 'lineTo' : 'moveTo'](W / 2 + sx * k, H / 2 - (sy + 2.5) * k);
        }
        c.closePath();
        break;
      }
      default: c.rect(0, 0, W, H * p);
    }
  }

  function collectLayers(timeline, t) {
    const tracks = (timeline.tracks || [])
      .filter(tr => VISUAL_TRACK_TYPES.includes(tr.type) && !tr.hidden)
      .sort((a, b) => num(b.index) - num(a.index)); // maior índice = mais ao fundo
    const layers = [];
    for (const track of tracks) {
      const clips = (timeline.clips || []).filter(c => c.trackId === track.id && isVisual(c));
      for (const clip of clips) {
        const lt = t - clip.start;
        if (lt < 0 || lt >= clip.duration) continue;
        let transition = null;
        const ti = clip.transitionIn;
        if (ti && ti.type && ti.type !== 'none' && ti.duration > 0 && lt < ti.duration) {
          transition = { type: ti.type, p: clamp(lt / ti.duration), duration: ti.duration };
          if (OVERLAP_TRANSITIONS.includes(ti.type)) {
            const prev = clips.find(o => o !== clip && Math.abs(o.start + o.duration - clip.start) < 0.045);
            if (prev) {
              layers.push({ clip: prev, track, localT: t - prev.start, tail: true, tailType: ti.type, tailP: transition.p, tailDur: ti.duration, transition: null });
            }
          }
        }
        layers.push({ clip, track, localT: lt, tail: false, transition });
      }
    }
    return orderByDepth(layers);
  }

  function subjectSourceLayer(timeline, layer) {
    const t = layer.clip.start + layer.localT;
    let src = timeline.clips.find(c => c.id === layer.clip.subject?.sourceClipId);
    const covers = c => t >= c.start - 1e-6 && t < c.start + c.duration;
    if (src && !src.freeze && !covers(src)) src = timeline.clips.find(c => c.mediaName === src.mediaName && c.trackId === src.trackId && !c.disabled && covers(c));
    if (!src) return null;
    return { clip: src, track: null, localT: clamp(t - src.start, 0, src.duration), tail: false, transition: null };
  }

  /* ---------- Clipes compostos (timeline.compounds) ---------- */

  // Um clipe composto (clip.compound = id) mostra uma timeline interna inteira como uma camada só: transformação,
  // cor, efeitos, máscara e transição valem para o conjunto. O tempo interno é o "tempo da fonte" do clipe
  // (inPoint + tempo local), então aparar, dividir e mover funcionam como em qualquer mídia. O som do conjunto
  // vem de uma mixagem gravada na criação (clip.mediaName), que segue o caminho de áudio de sempre.
  const compoundCache = typeof WeakMap === 'function' ? new WeakMap() : null;
  const MAX_COMPOUND_DEPTH = 4;

  /** Timeline interna de um clipe composto, com ids prefixados pelo clipe (cópias do mesmo composto não colidem). */
  function compoundTimeline(timeline, clip) {
    const data = clip && clip.compound && timeline && timeline.compounds ? timeline.compounds[clip.compound] : null;
    if (!data || !Array.isArray(data.clips)) return null;
    let byClip = compoundCache ? compoundCache.get(data) : null;
    if (!byClip) { byClip = new Map(); if (compoundCache) compoundCache.set(data, byClip); }
    const key = `${clip.id}|${timeline.settings ? timeline.settings.width + 'x' + timeline.settings.height : ''}`;
    let sub = byClip.get(key);
    if (!sub) {
      const prefix = `${clip.id}/`;
      sub = {
        projectId: timeline.projectId, settings: timeline.settings, compounds: timeline.compounds, markers: [],
        tracks: data.tracks || [], duration: num(data.duration),
        clips: data.clips.map(c => ({ ...c, id: prefix + c.id, groupId: null })),
        depth: num(timeline.depth) + 1
      };
      byClip.set(key, sub);
    }
    return sub;
  }

  /** Todos os clipes, inclusive os de dentro dos compostos (tabelas de mídia, decodificação). */
  function allClips(timeline, depth = 0) {
    const out = [];
    for (const c of (timeline && timeline.clips) || []) {
      out.push(c);
      if (c.compound && depth < MAX_COMPOUND_DEPTH) {
        const sub = compoundTimeline(timeline, c);
        if (sub) out.push(...allClips(sub, depth + 1));
      }
    }
    return out;
  }

  /** Desenha a timeline interna no instante do clipe num canvas do tamanho exato da área do vídeo. */
  function renderCompound(env, timeline, clip, lt, vp) {
    if (num(timeline.depth) >= MAX_COMPOUND_DEPTH) return null;
    const sub = compoundTimeline(timeline, clip);
    if (!sub || !env.createCanvas) return null;
    const w = Math.max(2, Math.round(vp.W * vp.S)), h = Math.max(2, Math.round(vp.H * vp.S));
    const store = env.__compounds || (env.__compounds = new Map());
    let cv = store.get(clip.id);
    if (!cv || cv.width !== w || cv.height !== h) { cv = env.createCanvas(w, h); store.set(clip.id, cv); }
    const subEnv = Object.create(env);
    subEnv.width = w; subEnv.height = h; subEnv.transparent = true;
    subEnv.compareSplitClipId = null; subEnv.__compounds = store;
    // rascunhos próprios, do tamanho do composto (os do ambiente de fora têm o tamanho do vídeo inteiro)
    const scr = env.__compoundScratch || (env.__compoundScratch = new Map());
    const level = num(sub.depth);
    subEnv.__compoundScratch = scr;
    subEnv.scratch = (name, sw, sh) => {
      const cw = sw || w, ch = sh || h, k = `${level}|${name}`;
      let s = scr.get(k);
      if (!s || s.width !== cw || s.height !== ch) { s = env.createCanvas(cw, ch); scr.set(k, s); }
      return s;
    };
    const c2 = cv.getContext('2d');
    renderFrame(c2, sub, clamp(sourceTime(clip, lt), 0, Math.max(0, num(sub.duration) - 1e-4)), subEnv);
    return { image: cv, width: w, height: h };
  }

  function collectDecodeLayers(timeline, t) {
    const layers = collectLayers(timeline, t);
    const active = new Set(layers.map(layer => layer.clip.id));
    for (const layer of layers.slice()) {
      // compostos: a mídia é a dos clipes de dentro, no tempo interno (o próprio composto não tem imagem para decodificar)
      if (layer.clip.compound) {
        const sub = num(timeline.depth) < MAX_COMPOUND_DEPTH ? compoundTimeline(timeline, layer.clip) : null;
        if (sub) {
          const st = clamp(sourceTime(layer.clip, layer.localT), 0, Math.max(0, num(sub.duration) - 1e-4));
          for (const m of collectDecodeLayers(sub, st)) if (!active.has(m.clip.id)) { layers.push({ ...m, nested: true }); active.add(m.clip.id); }
        }
        continue;
      }
      // mídia dos nós de imagem/vídeo das cenas motion (pseudo-clipes estáveis "<clip>::<nó>")
      if (layer.clip.type === 'motion' && layer.motionPass !== 'front' && motionGraph()) {
        for (const m of motionGraph().decodeLayers(layer.clip, t)) if (!active.has(m.clip.id)) { layers.push(m); active.add(m.clip.id); }
        continue;
      }
      if (!layer.clip.subject) continue;
      const source = subjectSourceLayer(timeline, layer);
      if (source && !active.has(source.clip.id)) { layers.push(source); active.add(source.clip.id); }
    }
    for (const layer of layers.slice()) {
      if (!layer.clip.objectMask) continue;
      const m = objectMatteAt(layer.clip, layer.localT);
      if (m && !active.has(m.clip.id)) { layers.push({ ...layer, clip: m.clip, matte: true }); active.add(m.clip.id); }
    }
    return layers;
  }

  /** Clipes cujo áudio deve tocar em t (inclui vídeos com áudio). */
  function collectAudible(timeline, t) {
    const trackMap = new Map((timeline.tracks || []).map(tr => [tr.id, tr]));
    const out = [];
    for (const clip of timeline.clips || []) {
      if (clip.type === 'text' || clip.type === 'caption' || !clip.mediaName || clip.disabled || clip.subject) continue;
      const lt = t - clip.start;
      if (lt < 0 || lt >= clip.duration) continue;
      const track = trackMap.get(clip.trackId);
      out.push({ clip, track, localT: lt, gain: audioGain(clip, track, lt) });
    }
    return out;
  }

  /** O que toca no instante T (para o visualizador): chave do espectro, tempo na mídia e ganho de cada clipe. */
  /** Onde o vídeo está (para a barra de progresso): instante, fim do conteúdo e capítulos (marcadores "chapter"). */
  function progressOf(timeline, T) {
    let end = 0;
    for (const c of timeline.clips || []) { const e = num(c.start) + num(c.duration); if (e > end) end = e; }
    const chapters = (timeline.markers || []).filter(m => m && m.category === 'chapter').map(m => ({ time: num(m.time), label: m.label || '' }));
    return { time: T, duration: end, chapters };
  }

  function audioSourcesAt(timeline, T, trackId) {
    const pid = timeline.projectId || '';
    return collectAudible(timeline, T)
      .filter(a => a.gain > 0.0005 && (!trackId || a.clip.trackId === trackId))
      .map(a => ({ key: `${pid}|${a.clip.mediaName}`, time: num(a.clip.inPoint) + sourceOffset(a.clip, a.localT), gain: a.gain }));
  }

  function audioGain(clip, track, localT) {
    if (!track || track.muted || clip.muted || clip.audio?.muted) return 0;
    if (clip.freeze && !clip.audio?.playDuringFreeze) return 0;
    if (rampPoints(clip) && clip.audio?.muteOnSpeedRamp) return 0;
    let g = prop(clip, 'volume', localT) * num(track.volume, 1);
    const fi = num(clip.audio?.fadeIn);
    const fo = num(clip.audio?.fadeOut);
    if (fi > 0) g *= clamp(localT / fi);
    if (fo > 0) g *= clamp((clip.duration - localT) / fo);
    return Math.max(0, g);
  }

  /* ---------- Estado visual do clipe em um instante ---------- */

  function evalState(timeline, layer, includeCamera = true) {
    const c = layer.clip;
    const lt = layer.localT;
    const d = c.duration;
    const W = timeline.settings.width;
    const H = timeline.settings.height;
    const pos = position(c, lt);
    const st = {
      x: pos.x,
      y: pos.y,
      scale: prop(c, 'scale', lt),
      rotation: prop(c, 'rotation', lt) + pos.angle,
      alpha: clamp(prop(c, 'opacity', lt)),
      dx: 0, dy: 0, sm: 1, wipe: null, flash: 0, blur: 0
    };
    if (includeCamera && !c.subject) {
      st.dx = prop(c, 'camera.panX', lt);
      st.dy = prop(c, 'camera.panY', lt);
      st.sm = prop(c, 'camera.zoom', lt);
      st.rotation += prop(c, 'camera.roll', lt);
      // cameraAnchor 'view': a câmera aproxima em torno do centro da tela, não do centro do clipe. No recorte 9:16
      // o clipe fica deslocado para o rosto ficar no meio; sem isso cada aproximação empurraria o rosto para o lado.
      if (c.cameraAnchor === 'view' && st.sm !== 1) { st.dx += st.x * (st.sm - 1); st.dy += st.y * (st.sm - 1); }
    }
    const an = c.animation || {};
    // animação contínua: vale o clipe inteiro, com fase contada do início do clipe
    const loop = an.loop && an.loop.type && an.loop.type !== 'none' ? an.loop : null;
    if (loop) {
      const ph = lt * Math.PI * 2 * clamp(num(loop.speed, 1), 0.1, 8);
      switch (loop.type) {
        case 'pulse': st.sm *= 1 + 0.05 * (1 - Math.cos(ph)); break; // só cresce: clipe de quadro cheio não mostra borda
        case 'float': st.dy += Math.sin(ph * 0.5) * H * 0.014; break;
        case 'swing': st.rotation += Math.sin(ph) * 7; break;
        case 'wiggle': st.rotation += Math.sin(ph * 2) * 2.5; st.dx += Math.sin(ph * 1.3) * W * 0.004; st.dy += Math.sin(ph * 1.7) * H * 0.004; break;
        case 'blink': st.alpha *= 0.6 + 0.4 * Math.cos(ph); break;
        case 'spin': st.rotation += (ph / (Math.PI * 2)) * 90; break;
      }
    }

    const vf = c.video || {};
    if (num(vf.fadeIn) > 0) st.alpha *= clamp(lt / vf.fadeIn);
    if (num(vf.fadeOut) > 0 && !layer.tail) st.alpha *= clamp((d - lt) / vf.fadeOut);

    const applyAnim = (anim, p, entering) => {
      if (!anim || !anim.type || anim.type === 'none') return;
      const e = easeOut(clamp(p));
      const off = 1 - e;
      switch (anim.type) {
        case 'fade': st.alpha *= e; break;
        case 'scale': st.alpha *= e; st.sm *= entering ? 0.6 + 0.4 * e : 1 + 0.25 * off; break;
        case 'slide-left': st.alpha *= e; st.dx += (entering ? 1 : -1) * off * W * 0.22; break;
        case 'slide-right': st.alpha *= e; st.dx += (entering ? -1 : 1) * off * W * 0.22; break;
        case 'slide-up': st.alpha *= e; st.dy += (entering ? 1 : -1) * off * H * 0.22; break;
        case 'slide-down': st.alpha *= e; st.dy += (entering ? -1 : 1) * off * H * 0.22; break;
        case 'pop': { const q = clamp(p) - 1, back = 1 + 2.7 * q * q * q + 1.7 * q * q; st.alpha *= clamp(p * 3); st.sm *= 0.4 + 0.6 * back; break; }
        case 'zoom': st.alpha *= e; st.sm *= 1 + 0.9 * off; break;
        case 'bounce': {
          // cai de cima e quica até assentar
          let q = clamp(p), b;
          if (q < 1 / 2.75) b = 7.5625 * q * q;
          else if (q < 2 / 2.75) { q -= 1.5 / 2.75; b = 7.5625 * q * q + 0.75; }
          else if (q < 2.5 / 2.75) { q -= 2.25 / 2.75; b = 7.5625 * q * q + 0.9375; }
          else { q -= 2.625 / 2.75; b = 7.5625 * q * q + 0.984375; }
          st.alpha *= clamp(p * 5); st.dy -= (1 - b) * H * 0.3;
          break;
        }
        case 'spin': st.alpha *= e; st.rotation += (entering ? -1 : 1) * off * 180; st.sm *= 0.5 + 0.5 * e; break;
        case 'blur': st.alpha *= e; st.blur += off * 26; break;
        case 'wipe': st.wipe = { dir: 'right', p: e, local: true }; break;
        case 'flicker': { const k = Math.floor(clamp(p) * 9); st.alpha *= k % 2 === 1 || p > 0.86 ? 1 : 0.12 + 0.2 * p; break; }
        case 'shake': st.alpha *= clamp(p * 5); st.dx += Math.sin(p * 40) * W * 0.022 * off; st.dy += Math.cos(p * 33) * H * 0.022 * off; break;
      }
    };
    if (an.in && num(an.in.duration) > 0 && lt < an.in.duration) applyAnim(an.in, lt / an.in.duration, true);
    if (an.out && num(an.out.duration) > 0 && !layer.tail && d - lt < an.out.duration) applyAnim(an.out, (d - lt) / an.out.duration, false);

    const tr = layer.transition;
    const pose = tr ? transitionPose(tr.type, tr.p, W, H, false) : layer.tail ? transitionPose(layer.tailType, layer.tailP, W, H, true) : null;
    if (pose) {
      st.alpha *= pose.alpha; st.dx += pose.dx; st.dy += pose.dy; st.sm *= pose.sm; st.rotation += pose.rot;
      if (pose.blur) st.blur += pose.blur;
      if (pose.wipe) st.wipe = pose.wipe;
      if (pose.flash) { st.flash = pose.flash; st.flashColor = pose.flashColor; }
      if (pose.burn) st.burn = pose.burn;
      if (pose.fx) st.fx = pose.fx;
    }
    const to = c.transitionOut;
    if (!layer.tail && to && to.type && to.type !== 'none' && to.duration > 0 && d - lt < to.duration) {
      st.alpha *= clamp((d - lt) / to.duration);
    }
    st.alpha = clamp(st.alpha);
    return st;
  }

  /* ---------- Texto ---------- */

  function hexToRgba(hex, alpha = 1) {
    const h = String(hex || '#000000').replace('#', '');
    const full = h.length === 3 ? h.split('').map(ch => ch + ch).join('') : h.padEnd(6, '0').slice(0, 6);
    const n = parseInt(full, 16) || 0;
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${clamp(alpha)})`;
  }

  function fontString(style, size) {
    // weight (100–900) quando o estilo pede um peso exato (Inter 800/900 das legendas de corte); senão bold = 700
    const wt = Number(style.weight);
    const weight = Number.isFinite(wt) && wt > 0 ? String(clamp(Math.round(wt / 100) * 100, 100, 900)) : style.bold ? '700' : '400';
    return `${style.italic ? 'italic ' : ''}${weight} ${Math.max(4, size)}px "${style.fontFamily || 'Segoe UI'}", "Segoe UI", Arial, sans-serif`;
  }

  /* ---------- Quebra de linha das legendas ---------- */

  // palavras que não ficam penduradas no fim de uma linha quando existe outra quebra possível
  const LINE_DANGLERS = new Set('o a os as um uma uns umas de do da dos das dum duma em no na nos nas num numa por pelo pela pelos pelas para pra pro com sem e ou que se mas ao aos à às até sobre entre meu minha meus minhas seu sua seus suas nosso nossa não nem como quando porque the of to in on and or for with'.split(' '));
  const bareWord = w => String(w || '').toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  const endsWithDangler = w => !/[,.;:!?…]$/.test(w) && LINE_DANGLERS.has(bareWord(w));

  /**
   * Onde quebrar as linhas de uma legenda. Mantém o número de linhas da quebra gulosa (a que enche cada
   * linha até a largura máxima), mas escolhe as quebras para as linhas ficarem com larguras parecidas,
   * sem palavra órfã na última linha e sem artigo ou preposição pendurado no fim de uma linha.
   * widths/texts: uma entrada por palavra; devolve os índices em que cada linha começa (o primeiro é 0).
   */
  function balancedLineStarts(widths, texts, space, maxW) {
    const n = widths.length;
    const greedy = [0];
    let cw = 0;
    for (let i = 0; i < n; i++) {
      if (i > greedy[greedy.length - 1] && cw + space + widths[i] > maxW) { greedy.push(i); cw = 0; }
      cw += (cw ? space : 0) + widths[i];
    }
    const L = greedy.length;
    if (L < 2 || L > 4 || n > 40) return greedy;
    const lineW = (a, b) => { let w = 0; for (let i = a; i < b; i++) w += widths[i] + (i > a ? space : 0); return w; };
    const unit = maxW * maxW;
    // custo de uma linha [a, b): quanto falta para a largura máxima (ao quadrado) + o que fica no fim dela
    const cost = (a, b, last) => {
      const w = lineW(a, b);
      if (w > maxW && b - a > 1) return Infinity;
      let c = (maxW - w) * (maxW - w);
      if (!last) {
        const end = String(texts[b - 1] || '');
        if (/[,.;:!?…]$/.test(end)) c -= unit * 0.03;
        else if (endsWithDangler(end)) c += unit * 0.06;
      }
      return c;
    };
    const memo = new Map();
    const best = (start, linesLeft) => {
      if (linesLeft === 1) return { c: cost(start, n, true), next: null };
      const key = start * 8 + linesLeft;
      if (memo.has(key)) return memo.get(key);
      let out = { c: Infinity, next: null, natural: false };
      for (let b = start + 1; b <= n - (linesLeft - 1); b++) {
        const head = cost(start, b, false);
        if (head === Infinity) break;
        const tail = best(b, linesLeft - 1);
        if (tail.c === Infinity) continue;
        let natural = false;
        if (L === 2 && !endsWithDangler(texts[b - 1])) {
          const first = lineW(start, b), second = lineW(b, n);
          natural = Math.min(first, second) >= Math.max(first, second) * 0.55;
        }
        const c = head + tail.c;
        if ((natural && !out.natural) || (natural === out.natural && c < out.c)) out = { c, next: b, natural };
      }
      memo.set(key, out);
      return out;
    };
    const starts = [0];
    let at = 0;
    for (let left = L; left > 1; left--) { const r = best(at, left); if (r.next === null || r.c === Infinity) return greedy; starts.push(r.next); at = r.next; }
    return starts;
  }

  function layoutText(ctx, clip, timeline) {
    const style = clip.style || {};
    const W = timeline.settings.width;
    const baseSize = num(style.fontSize, 56);
    const maxW = W * clamp(num(style.maxWidth, 0.9), 0.1, 1);
    let raw = String(clip.text ?? '');
    if (style.uppercase) raw = raw.toUpperCase();
    const spacing = num(style.letterSpacing);
    try { ctx.letterSpacing = spacing ? `${spacing}px` : '0px'; } catch { /* sem suporte */ }

    const lines = [];
    raw.split(/\r?\n/).forEach((para, pi) => {
      const size = pi === 0 ? baseSize : baseSize * num(style.secondaryScale, 1);
      ctx.font = fontString(style, size);
      const words = para.split(/\s+/).filter(Boolean);
      if (!words.length) { lines.push({ text: '', size, width: 0, secondary: pi > 0 }); return; }
      if (clip.type === 'caption' && words.length > 2) {
        // legenda: linhas equilibradas (título e texto livre continuam enchendo linha a linha)
        const starts = balancedLineStarts(words.map(w => ctx.measureText(w).width), words, ctx.measureText(' ').width, maxW);
        if (starts.length > 1) {
          starts.forEach((a, k) => { const text = words.slice(a, starts[k + 1] ?? words.length).join(' '); lines.push({ text, size, width: ctx.measureText(text).width, secondary: pi > 0 }); });
          return;
        }
      }
      let cur = '';
      for (const w of words) {
        const attempt = cur ? cur + ' ' + w : w;
        if (cur && ctx.measureText(attempt).width > maxW) {
          lines.push({ text: cur, size, width: ctx.measureText(cur).width, secondary: pi > 0 });
          cur = w;
        } else cur = attempt;
      }
      lines.push({ text: cur, size, width: ctx.measureText(cur).width, secondary: pi > 0 });
    });

    const lh = num(style.lineHeight, 1.22);
    let textW = 0;
    let textH = 0;
    for (const l of lines) { textW = Math.max(textW, l.width); textH += l.size * lh; }
    const pad = style.bgColor && num(style.bgOpacity, 0) > 0 ? num(style.bgPadding, 16) : 0;
    const bar = style.accentBar ? Math.max(6, baseSize * 0.14) : 0;
    return { lines, textW, textH, pad, bar, lh, w: textW + pad * 2 + (bar ? bar + pad * 0.6 : 0), h: textH + pad * 2 };
  }

  function roundRect(ctx, x, y, w, h, r) {
    const rr = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.lineTo(x + w - rr, y);
    ctx.arcTo(x + w, y, x + w, y + rr, rr);
    ctx.lineTo(x + w, y + h - rr);
    ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr);
    ctx.lineTo(x + rr, y + h);
    ctx.arcTo(x, y + h, x, y + h - rr, rr);
    ctx.lineTo(x, y + rr);
    ctx.arcTo(x, y, x + rr, y, rr);
    ctx.closePath();
  }

  /**
   * Animação por partes do texto (palavra a palavra, letra a letra, máquina de escrever). Devolve, para o
   * instante lt, uma função unidade → progresso 0..1, ou null quando o bloco está inteiro na tela.
   * As partes entram em sequência; na saída, saem da última para a primeira. O layout não muda: cada parte
   * é desenhada onde estaria no texto completo, então nada pula de lugar.
   */
  function textUnitAnim(clip, lt) {
    const an = clip.animation || {};
    const d = num(clip.duration);
    let spec = null, p = 1;
    if (an.in && TEXT_UNIT_ANIMS.includes(an.in.type) && num(an.in.duration) > 0 && lt < an.in.duration) { spec = an.in; p = clamp(lt / an.in.duration); }
    else if (an.out && TEXT_UNIT_ANIMS.includes(an.out.type) && num(an.out.duration) > 0 && d - lt < an.out.duration) { spec = an.out; p = clamp((d - lt) / an.out.duration); }
    if (!spec) return null;
    return { type: spec.type, p };
  }
  function unitProgress(type, p, i, n) {
    if (type === 'typewriter') return p * n >= i + 1 - 1e-9 ? 1 : 0;
    // cada parte anima numa janela que se sobrepõe às vizinhas (palavras: ~3 ao mesmo tempo; letras: ~7)
    const w = type === 'words' ? clamp(2.6 / n, 0.12, 0.7) : clamp(7 / n, 0.06, 0.5);
    const start = n > 1 ? (i / (n - 1)) * (1 - w) : 0;
    return clamp((p - start) / w);
  }
  function unitsOf(text, type) {
    if (type === 'words') return text.split(/(\s+)/).filter(Boolean).map(t => ({ t, space: /^\s+$/.test(t) }));
    return Array.from(text).map(t => ({ t, space: /^\s$/.test(t) }));
  }

  // Desenha o bloco de texto centrado na origem atual do contexto.
  function drawTextBlock(ctx, clip, L, lt = Infinity) {
    const unit = Number.isFinite(lt) ? textUnitAnim(clip, lt) : null;
    const total = unit ? L.lines.reduce((n, l) => n + unitsOf(l.text, unit.type).filter(u => !u.space).length, 0) : 0;
    let seen = 0;
    const style = clip.style || {};
    const left = -L.w / 2;
    const top = -L.h / 2;
    if (L.pad > 0) {
      ctx.fillStyle = hexToRgba(style.bgColor, num(style.bgOpacity, 0.8));
      roundRect(ctx, left, top, L.w, L.h, num(style.bgRadius, 8));
      ctx.fill();
      if (style.bgBorderColor && num(style.bgBorderWidth) > 0) {
        ctx.lineWidth = num(style.bgBorderWidth);
        ctx.strokeStyle = hexToRgba(style.bgBorderColor, num(style.bgBorderOpacity, 0.35));
        ctx.stroke();
      }
    }
    let contentLeft = left + L.pad;
    if (L.bar) {
      ctx.fillStyle = style.accentColor || '#5b8cff';
      ctx.fillRect(left + L.pad, top + L.pad, L.bar, L.textH);
      contentLeft += L.bar + L.pad * 0.6;
    }
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    const align = style.align || 'center';
    let y = top + L.pad;
    for (const line of L.lines) {
      const lineH = line.size * L.lh;
      ctx.font = fontString(style, line.size);
      let x = contentLeft;
      if (align === 'center') x = contentLeft + (L.textW - line.width) / 2;
      else if (align === 'right') x = contentLeft + (L.textW - line.width);
      const cy = y + lineH / 2;
      ctx.textAlign = 'left';
      const sw = num(style.strokeWidth);
      if (sw > 0 && !(unit && total >= 1)) {
        ctx.shadowColor = 'transparent';
        ctx.strokeStyle = style.strokeColor || '#000000';
        ctx.lineWidth = sw * 2;
        ctx.strokeText(line.text, x, cy);
      }
      const shBlur = num(style.shadowBlur);
      const shX = num(style.shadowX);
      const shY = num(style.shadowY);
      if (style.shadowColor && (shBlur > 0 || shX || shY)) {
        ctx.shadowColor = hexToRgba(style.shadowColor, num(style.shadowOpacity, 0.6));
        ctx.shadowBlur = shBlur * (L.shadowScale || 1);
        ctx.shadowOffsetX = shX * (L.shadowScale || 1);
        ctx.shadowOffsetY = shY * (L.shadowScale || 1);
      }
      ctx.fillStyle = line.secondary && style.secondaryColor ? style.secondaryColor : (style.color || '#ffffff');
      if (!unit || total < 1) ctx.fillText(line.text, x, cy);
      else {
        // por partes: o contorno já desenhado acima é o da linha inteira; aqui ele é refeito por parte
        const parts = unitsOf(line.text, unit.type);
        const shadow = { c: ctx.shadowColor, b: ctx.shadowBlur, x: ctx.shadowOffsetX, y: ctx.shadowOffsetY };
        let prefix = '';
        for (const part of parts) {
          const px = x + (prefix ? ctx.measureText(prefix).width : 0);
          prefix += part.t;
          if (part.space) continue;
          const q = unitProgress(unit.type, unit.p, seen++, total);
          if (q <= 0.001) continue;
          const e = easeOut(q);
          const dy = unit.type === 'typewriter' ? 0 : (1 - e) * line.size * (unit.type === 'words' ? 0.32 : 0.22);
          ctx.save();
          ctx.globalAlpha *= unit.type === 'typewriter' ? 1 : e;
          if (sw > 0) {
            ctx.shadowColor = 'transparent';
            ctx.strokeStyle = style.strokeColor || '#000000';
            ctx.lineWidth = sw * 2;
            ctx.strokeText(part.t, px, cy + dy);
          }
          ctx.shadowColor = shadow.c; ctx.shadowBlur = shadow.b; ctx.shadowOffsetX = shadow.x; ctx.shadowOffsetY = shadow.y;
          ctx.fillText(part.t, px, cy + dy);
          ctx.restore();
        }
      }
      ctx.shadowColor = 'transparent';
      ctx.shadowBlur = 0;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 0;
      y += lineH;
    }
    try { ctx.letterSpacing = '0px'; } catch { /* sem suporte */ }
  }

  /* ---------- Legendas cinéticas por palavra ---------- */

  function isKinetic(clip) {
    const mode = clip.style?.kinetic?.mode;
    return Array.isArray(clip.words) && clip.words.length > 0 && mode && mode !== 'none' && KINETIC_MODES.includes(mode);
  }

  /**
   * Layout palavra a palavra. A caixa tem o tamanho do bloco completo desde o primeiro quadro
   * (não "cresce" conforme as palavras aparecem), para a legenda não tremer.
   */
  function layoutKinetic(ctx, clip, timeline) {
    const style = clip.style || {};
    const W = timeline.settings.width;
    const size = num(style.fontSize, 56);
    const maxW = W * clamp(num(style.maxWidth, 0.86), 0.1, 1);
    const spacing = num(style.letterSpacing);
    try { ctx.letterSpacing = spacing ? `${spacing}px` : '0px'; } catch { /* sem suporte */ }
    const kin = style.kinetic || {};
    const emphSize = size * clamp(num(kin.emphasisScale, 1), 0.6, 1.6);
    const words = clip.words.map((w, i) => {
      let text = String(w.w ?? w.word ?? '');
      if (style.uppercase) text = text.toUpperCase();
      const emph = Boolean(w.e);
      const f = emph && kin.emphasisFont ? `${style.italic ? 'italic ' : ''}400 ${Math.max(4, emphSize)}px "${kin.emphasisFont}", "Segoe UI", Arial, sans-serif` : fontString(style, emph ? emphSize : size);
      ctx.font = f;
      return { i, text, t: num(w.t), d: Math.max(0.04, num(w.d, 0.3)), emph, font: f, width: ctx.measureText(text).width };
    });
    ctx.font = fontString(style, size);
    // espaço mínimo de ~0,28em: a palavra ativa cresce um pouco e não pode encostar na vizinha
    const space = Math.max(ctx.measureText(' ').width, size * 0.28);
    for (let i = 0; i < words.length; i++) words[i].next = i + 1 < words.length ? words[i + 1].t : Infinity;
    const lines = [];
    const starts = balancedLineStarts(words.map(w => w.width), words.map(w => w.text), space, maxW);
    starts.forEach((a, k) => {
      const cur = words.slice(a, starts[k + 1] ?? words.length);
      lines.push({ words: cur, width: cur.reduce((sum, w, i) => sum + w.width + (i ? space : 0), 0) });
    });
    const lh = num(style.lineHeight, 1.18);
    let textW = 0;
    for (const l of lines) textW = Math.max(textW, l.width);
    const textH = lines.length * size * lh;
    const pad = style.bgColor && num(style.bgOpacity, 0) > 0 ? num(style.bgPadding, 16) : 0;
    return { kinetic: true, lines, words, space, size, lh, textW, textH, pad, bar: 0, w: textW + pad * 2, h: textH + pad * 2 };
  }

  function layoutClipText(ctx, clip, timeline) {
    return isKinetic(clip) ? layoutKinetic(ctx, clip, timeline) : layoutText(ctx, clip, timeline);
  }

  function drawKinetic(ctx, clip, L, lt) {
    const style = clip.style || {};
    const kin = style.kinetic || {};
    const mode = kin.mode;
    const left = -L.w / 2;
    const top = -L.h / 2;
    if (L.pad > 0) {
      ctx.fillStyle = hexToRgba(style.bgColor, num(style.bgOpacity, 0.8));
      roundRect(ctx, left, top, L.w, L.h, num(style.bgRadius, 8));
      ctx.fill();
      if (style.bgBorderColor && num(style.bgBorderWidth) > 0) {
        ctx.lineWidth = num(style.bgBorderWidth);
        ctx.strokeStyle = hexToRgba(style.bgBorderColor, num(style.bgBorderOpacity, 0.35));
        ctx.stroke();
      }
    }
    const base = style.color || '#ffffff';
    const active = kin.activeColor || '#E8B04B';
    const emphColor = kin.emphasisColor || active;
    const dim = clamp(num(kin.inactiveOpacity, 0.55));
    const lead = num(kin.lead, 0.06); // a palavra acende ~2 quadros antes do som
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.lineJoin = 'round';
    let y = top + L.pad;
    for (const line of L.lines) {
      const lineH = L.size * L.lh;
      let x = left + L.pad + (style.align === 'left' ? 0 : style.align === 'right' ? L.textW - line.width : (L.textW - line.width) / 2);
      const cy = y + lineH / 2;
      for (const w of line.words) {
        const on = lt >= w.t - lead;
        const isActive = on && lt < Math.min(w.t + w.d, w.next - lead); // uma palavra ativa por vez
        const appear = clamp((lt - (w.t - lead)) / 0.09);
        let alpha = 1;
        let scale = 1;
        let dy = 0;
        let fill = w.emph ? emphColor : base;
        if (mode === 'highlight') { if (isActive) { fill = active; scale = 1 + num(kin.activeScale, 0.04); } }
        else if (mode === 'karaoke') { if (!on) alpha = dim; else if (!w.emph) fill = active; }
        else if (mode === 'reveal') { alpha = appear; dy = (1 - easeOut(appear)) * L.size * 0.18; }
        else if (mode === 'heat') {
          // a palavra ENTRA na cor de ênfase e esfria até a cor do texto: o olho vai para a palavra recém-dita
          alpha = appear; dy = (1 - easeOut(appear)) * L.size * 0.14;
          if (!w.emph) fill = mixHex(active, base, clamp((lt - (w.t - lead) - 0.14) / Math.max(0.05, num(kin.cool, 0.4))));
        }
        else if (mode === 'pop') {
          alpha = appear;
          const q = clamp((lt - (w.t - lead)) / 0.16);
          const back = 1 + 2.2 * Math.pow(q - 1, 3) + 1.2 * Math.pow(q - 1, 2);
          scale = on ? 0.72 + 0.28 * back : 0.72;
          if (isActive && !w.emph) fill = active;
        }
        else if (mode === 'box') {
          // a palavra dita ganha uma caixa colorida atrás (entra com um pulo curto); as outras ficam à mostra
          if (isActive) { const q = clamp((lt - (w.t - lead)) / 0.12); scale = 1 + num(kin.activeScale, 0.06) * (0.6 + 0.4 * (1 + 2.2 * Math.pow(q - 1, 3) + 1.2 * Math.pow(q - 1, 2))); fill = kin.activeColor || '#ffffff'; }
        }
        if (alpha > 0.001) {
          ctx.save();
          ctx.globalAlpha *= alpha;
          ctx.font = w.font;
          ctx.translate(x + w.width / 2, cy + dy);
          if (scale !== 1) ctx.scale(scale, scale);
          const boxed = mode === 'box' && isActive;
          if (boxed) {
            const px = L.size * 0.1, py = L.size * 0.06;
            ctx.save();
            ctx.fillStyle = kin.activeBg || '#ff2e63';
            roundRect(ctx, -w.width / 2 - px, -L.size * 0.5 - py, w.width + px * 2, L.size + py * 2, L.size * 0.18);
            ctx.fill();
            ctx.restore();
          }
          const sw = boxed ? 0 : num(style.strokeWidth);
          const shBlur = num(style.shadowBlur);
          const shadow = style.shadowColor && (shBlur > 0 || num(style.shadowY));
          const setShadow = () => {
            ctx.shadowColor = hexToRgba(style.shadowColor, num(style.shadowOpacity, 0.6));
            ctx.shadowBlur = shBlur * (L.shadowScale || 1);
            ctx.shadowOffsetY = num(style.shadowY) * (L.shadowScale || 1);
          };
          // shadowStroke: a sombra sai do contorno (sombra dura de legenda de corte), não só do miolo
          if (sw > 0) {
            if (shadow && style.shadowStroke && !boxed) setShadow();
            ctx.strokeStyle = style.strokeColor || '#000000'; ctx.lineWidth = sw * 2; ctx.strokeText(w.text, -w.width / 2, 0);
            if (style.shadowStroke) { ctx.shadowColor = 'rgba(0,0,0,0)'; ctx.shadowBlur = 0; ctx.shadowOffsetY = 0; }
          }
          if (shadow && !boxed && !(sw > 0 && style.shadowStroke)) setShadow();
          ctx.fillStyle = fill;
          ctx.fillText(w.text, -w.width / 2, 0);
          ctx.restore();
        }
        x += w.width + L.space;
      }
      y += lineH;
    }
    try { ctx.letterSpacing = '0px'; } catch { /* sem suporte */ }
  }

  /* ---------- Cor, efeitos, chroma key e máscara ---------- */

  const COLOR_KF_PROPS = [
    'exposure', 'brightness', 'contrast', 'temperature', 'tint',
    'saturation', 'vibrance', 'highlights', 'shadows', 'whites', 'blacks', 'gamma'
  ];

  function evalClipColor(clip, lt) {
    const col = clip.color;
    const kf = clip.keyframes;
    let hasKf = false;
    if (kf) {
      for (const k of COLOR_KF_PROPS) {
        if (kf[`color.${k}`]?.length) { hasKf = true; break; }
      }
      if (!hasKf && kf['color.lutIntensity']?.length) hasKf = true;
    }
    if (!hasKf) return col || {};
    const cp = colorPipeline();
    const out = cp ? cp.normalizeColor(col || {}) : { ...(col || {}) };
    for (const k of COLOR_KF_PROPS) {
      const list = kf[`color.${k}`];
      if (list && list.length) out[k] = interpolateKeyframes(list, lt, num(out[k], k === 'gamma' ? 1 : 0));
    }
    if (kf['color.lutIntensity']?.length && out.lut) {
      out.lut = { ...out.lut, intensity: clamp(interpolateKeyframes(kf['color.lutIntensity'], lt, num(out.lut.intensity, 100)), 0, 100) };
    }
    return out;
  }

  function needsColorGrade(clip, effectiveColor, env) {
    if (env.bypassAllVisual || env.bypassColorClipId === clip.id) return false;
    const cp = colorPipeline();
    if (!cp) return false;
    return effectiveColor && effectiveColor.enabled !== false && !cp.isLegacyColor(effectiveColor) && !cp.isColorIdentity(effectiveColor);
  }

  function applyColorPass(tc, clip, effectiveColor, env, vp) {
    const cp = colorPipeline();
    if (!cp || !needsColorGrade(clip, effectiveColor, env)) return;
    const rx = Math.max(0, Math.floor(vp.ox));
    const ry = Math.max(0, Math.floor(vp.oy));
    const rw = Math.max(1, Math.min(env.width - rx, Math.ceil(vp.W * vp.S)));
    const rh = Math.max(1, Math.min(env.height - ry, Math.ceil(vp.H * vp.S)));
    const lutId = effectiveColor.lut?.id;
    const lut = lutId ? (env.getLut?.(lutId) || cp.getBuiltInLut(lutId)) : null;
    if (env.qualityReport) {
      if (env.interactive) env.qualityReport.reduced = true;
      if (lutId && effectiveColor.lut.enabled !== false && !lut) env.qualityReport.lutPending = true;
    }
    const splitX = env.compareSplitClipId === clip.id && Number.isFinite(env.compareSplitX) ? env.compareSplitX : null;
    if (env.gpuColorPass && env.gpuColorPass(tc, effectiveColor, lut, { rx, ry, rw, rh }, { interactive: Boolean(env.interactive), splitX })) {
      return;
    }
    const img = tc.getImageData(rx, ry, rw, rh);
    cp.applyColorToImageData(img, effectiveColor, {
      lut,
      interactive: Boolean(env.interactive),
      splitX
    });
    tc.putImageData(img, rx, ry);
  }

  function evalClipEffects(clip, lt) {
    const list = clip.effects;
    if (!Array.isArray(list) || !list.length) return [];
    const kf = clip.keyframes;
    if (!kf) return list;
    return list.map(fx => {
      if (!fx || !fx.id) return fx;
      let copy = null;
      const amtKey = `fx.${fx.id}.amount`;
      if (kf[amtKey]?.length) {
        copy = { ...fx, amount: clamp(interpolateKeyframes(kf[amtKey], lt, num(fx.amount, 50)), 0, 100) };
      }
      if (fx.params) {
        for (const pk of Object.keys(fx.params)) {
          const pKey = `fx.${fx.id}.${pk}`;
          if (kf[pKey]?.length) {
            copy = copy || { ...fx };
            copy.params = { ...fx.params, ...(copy.params || {}), [pk]: interpolateKeyframes(kf[pKey], lt, fx.params[pk]) };
          }
        }
      }
      return copy || fx;
    });
  }

  function computeMotionBlurVelocity(timeline, layer, st, evaluatedEffects) {
    const hasMb = evaluatedEffects.some(f => f && f.enabled !== false && f.type === 'motion-blur' && num(f.amount, 50) > 0.01);
    if (!hasMb) return null;
    const fps = num(timeline.settings?.fps, 30) || 30;
    const dt = 1 / fps;
    const lt = layer.localT;
    const t0 = Math.max(0, lt - dt * 0.5);
    const t1 = Math.min(layer.clip.duration, lt + dt * 0.5);
    const span = Math.max(1e-4, t1 - t0);
    const s0 = evalState(timeline, { ...layer, localT: t0 });
    const s1 = evalState(timeline, { ...layer, localT: t1 });
    const scaleFactor = dt / span;
    const dx = ((s1.x + s1.dx) - (s0.x + s0.dx)) * scaleFactor;
    const dy = ((s1.y + s1.dy) - (s0.y + s0.dy)) * scaleFactor;
    const dScale = ((s1.scale * s1.sm) - (s0.scale * s0.sm)) / Math.max(0.01, st.scale * st.sm) * scaleFactor;
    const dRot = (s1.rotation - s0.rotation) * scaleFactor;
    return { dx, dy, dScale, dRot };
  }

  function applyOpticalFxPass(tc, timeline, layer, st, evaluatedEffects, env, vp) {
    if (env.bypassAllVisual) return;
    const ox = opticalFx();
    if (!ox || !ox.hasOpticalEffects(evaluatedEffects)) return;
    const clip = layer.clip;
    const rx = Math.max(0, Math.floor(vp.ox));
    const ry = Math.max(0, Math.floor(vp.oy));
    const rw = Math.max(1, Math.min(env.width - rx, Math.ceil(vp.W * vp.S)));
    const rh = Math.max(1, Math.min(env.height - ry, Math.ceil(vp.H * vp.S)));
    if (env.gpuOpticalPass && env.gpuOpticalPass(tc, evaluatedEffects, { rx, ry, rw, rh }, { scale: vp.S, interactive: Boolean(env.interactive) })) {
      return;
    }
    const img = tc.getImageData(rx, ry, rw, rh);

    const mb = evaluatedEffects.find(f => f && f.enabled !== false && f.type === 'motion-blur' && num(f.amount, 50) > 0.01);
    let velocity = mb ? computeMotionBlurVelocity(timeline, layer, st, evaluatedEffects) : null;
    if (velocity) {
      velocity = { ...velocity, dx: velocity.dx * vp.S, dy: velocity.dy * vp.S,
        cx: (vp.W / 2 + st.x + st.dx) * vp.S + vp.ox - rx,
        cy: (vp.H / 2 + st.y + st.dy) * vp.S + vp.oy - ry };
    }
    ox.applyEffectsToImageData(img, evaluatedEffects, {
      frameTime: clip.start + layer.localT,
      fps: num(timeline.settings?.fps, 30) || 30,
      scale: vp.S,
      interactive: Boolean(env.interactive),
      qualityReport: env.qualityReport || null,
      velocity
    });
    tc.putImageData(img, rx, ry);
  }

  function legacyGrade(clip, lt, env) {
    const col = evalClipColor(clip, lt);
    return !env.bypassAllVisual && env.bypassColorClipId !== clip.id && col.enabled !== false && (!colorPipeline() || colorPipeline().isLegacyColor(col)) ? col : {};
  }

  function filterString(S, extraBlur, col, effects, env) {
    const parts = [];
    if (extraBlur > 0.2) parts.push(`blur(${(extraBlur * S).toFixed(2)}px)`);
    if (col) {
      const b = num(col.brightness) / 100;
      const ex = num(col.exposure) / 100;
      const con = num(col.contrast) / 100;
      const sat = num(col.saturation) / 100;
      const bright = (1 + b * 0.6) * Math.pow(2, ex);
      if (Math.abs(bright - 1) > 0.002) parts.push(`brightness(${bright.toFixed(3)})`);
      if (con) parts.push(`contrast(${(1 + con * 0.8).toFixed(3)})`);
      if (sat) parts.push(`saturate(${Math.max(0, 1 + sat).toFixed(3)})`);
    }
    for (const fx of env.bypassAllVisual ? [] : effects) {
      if (fx.enabled === false) continue;
      const a = num(fx.amount, 50) / 100;
      if (fx.type === 'blur') parts.push(`blur(${(a * 30 * S).toFixed(2)}px)`);
      else if (fx.type === 'grayscale') parts.push(`grayscale(${a.toFixed(3)})`);
      else if (fx.type === 'sepia') parts.push(`sepia(${a.toFixed(3)})`);
      else if (fx.type === 'invert') parts.push(`invert(${a.toFixed(3)})`);
      else if (fx.type === 'hue') parts.push(`hue-rotate(${Math.round(a * 360)}deg)`);
    }
    return parts.length ? parts.join(' ') : 'none';
  }

  function vignetteAmount(effects) {
    const fx = effects.find(f => f.type === 'vignette' && f.enabled !== false);
    return fx ? num(fx.amount, 50) / 100 : 0;
  }

  function getChromaScratch(env, w, h) {
    const sc = env.scratch ? env.scratch('chroma', w, h) : null;
    if (sc) {
      const cv = sc.canvas || sc;
      if (cv && cv.width === w && cv.height === h) {
        return { cv, cx: sc.ctx || cv.getContext('2d', { willReadFrequently: true }) };
      }
    }
    if (chromaCache) {
      let bySize = chromaCache.get(env);
      if (!bySize) { bySize = new Map(); chromaCache.set(env, bySize); }
      const k = `${w}x${h}`;
      let entry = bySize.get(k);
      if (!entry) {
        const cv = env.createCanvas(w, h);
        entry = { cv, cx: cv.getContext('2d', { willReadFrequently: true }) };
        bySize.set(k, entry);
      }
      return entry;
    }
    const cv = env.createCanvas(w, h);
    return { cv, cx: cv.getContext('2d', { willReadFrequently: true }) };
  }

  function applyChromaKey(env, frame, key) {
    if (env.gpuChromaKey) {
      const gpuOut = env.gpuChromaKey(frame, key, env.maxKeySize || 1280);
      if (gpuOut) return gpuOut;
    }
    const maxSide = env.maxKeySize || 1920;
    const k = Math.min(1, maxSide / Math.max(frame.width, frame.height));
    const w = Math.max(2, Math.round(frame.width * k));
    const h = Math.max(2, Math.round(frame.height * k));
    const { cv, cx } = getChromaScratch(env, w, h);
    cx.setTransform(1, 0, 0, 1, 0, 0);
    cx.globalAlpha = 1;
    cx.globalCompositeOperation = 'source-over';
    cx.filter = 'none';
    cx.clearRect(0, 0, w, h);
    cx.drawImage(frame.image, 0, 0, w, h);
    const img = cx.getImageData(0, 0, w, h);
    const d = img.data;
    const hex = String(key.color || '#00ff00').replace('#', '').padEnd(6, '0');
    const kr = parseInt(hex.slice(0, 2), 16);
    const kg = parseInt(hex.slice(2, 4), 16);
    const kb = parseInt(hex.slice(4, 6), 16);
    // Distância no plano de crominância (Cb/Cr), robusta a variações de luminosidade.
    const kcb = -0.169 * kr - 0.331 * kg + 0.5 * kb;
    const kcr = 0.5 * kr - 0.419 * kg - 0.081 * kb;
    const tol = 10 + clamp(num(key.tolerance, 40) / 100) * 110;
    const soft = 1 + clamp(num(key.softness, 20) / 100) * 80;
    const spill = clamp(num(key.spill, 50) / 100);
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i], g = d[i + 1], b = d[i + 2];
      const cb = -0.169 * r - 0.331 * g + 0.5 * b;
      const cr = 0.5 * r - 0.419 * g - 0.081 * b;
      const dist = Math.sqrt((cb - kcb) * (cb - kcb) + (cr - kcr) * (cr - kcr));
      if (dist < tol) d[i + 3] = 0;
      else if (dist < tol + soft) {
        const a = (dist - tol) / soft;
        d[i + 3] = d[i + 3] * a;
        if (spill > 0) { // reduz contaminação da cor-chave nas bordas
          const avg = (r + b) / 2;
          if (kg > kr && kg > kb && g > avg) d[i + 1] = g - (g - avg) * spill * (1 - a);
          else if (kb > kr && kb > kg && b > (r + g) / 2) d[i + 2] = b - (b - (r + g) / 2) * spill * (1 - a);
        }
      }
    }
    cx.putImageData(img, 0, 0);
    return { image: cv, width: w, height: h };
  }

  function maskPath(ctx, mask, clip, lt, bw, bh) {
    const mx = prop(clip, 'mask.x', lt) * bw;
    const my = prop(clip, 'mask.y', lt) * bh;
    const mw = Math.max(1, prop(clip, 'mask.w', lt) * bw);
    const mh = Math.max(1, prop(clip, 'mask.h', lt) * bh);
    ctx.translate(mx, my);
    ctx.rotate((num(mask.rotation) * Math.PI) / 180);
    ctx.beginPath();
    if (mask.type === 'ellipse') ctx.ellipse(0, 0, mw / 2, mh / 2, 0, 0, Math.PI * 2);
    else if (mask.type === 'polygon' && Array.isArray(mask.points) && mask.points.length >= 3) {
      mask.points.forEach((pt, i) => {
        const px = num(pt[0]) * mw;
        const py = num(pt[1]) * mh;
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      });
      ctx.closePath();
    } else if (mask.type === 'rounded') roundRectPath(ctx, -mw / 2, -mh / 2, mw, mh, Math.min(mw, mh) * 0.18);
    else ctx.rect(-mw / 2, -mh / 2, mw, mh);
  }
  function roundRectPath(ctx, x, y, w, h, r) { roundRect(ctx, x, y, w, h, r); }

  /* ---------- Renderização ---------- */

  function viewport(timeline, env) {
    const W = timeline.settings.width;
    const H = timeline.settings.height;
    const S = Math.min(env.width / W, env.height / H);
    return { W, H, S, ox: (env.width - W * S) / 2, oy: (env.height - H * S) / 2 };
  }

  function mediaBox(clip, frame, W, H) {
    const fit = clip.transform?.fit || 'contain';
    const mw = frame.width || W;
    const mh = frame.height || H;
    if (fit === 'fill') return { bw: W, bh: H };
    const k = fit === 'cover' ? Math.max(W / mw, H / mh) : Math.min(W / mw, H / mh);
    return { bw: mw * k, bh: mh * k };
  }

  /**
   * Desenha uma imagem com perspectiva (giro em torno do eixo vertical "tiltY" ou horizontal
   * "tiltX", em graus) fatiando-a em tiras afins. É uma projeção real por tira, idêntica no
   * preview e na exportação (Canvas 2D não tem transformação projetiva nativa).
   */
  function drawTilted(c2, img, sx, sy, sw, sh, dx, dy, dw, dh, tiltX, tiltY) {
    const ty = (clamp(num(tiltY), -85, 85) * Math.PI) / 180, tx = (clamp(num(tiltX), -85, 85) * Math.PI) / 180;
    const vertical = Math.abs(ty) >= Math.abs(tx);
    const th = vertical ? ty : tx;
    const N = 28;
    const f = 2.4 * Math.max(dw, dh);
    const cx0 = dx + dw / 2, cy0 = dy + dh / 2;
    for (let i = 0; i < N; i++) {
      const u0 = i / N, u1 = (i + 1) / N;
      if (vertical) {
        const proj = u => { const x = (u - 0.5) * dw; const z = x * Math.sin(th); const k = f / (f + z); return { x: cx0 + x * Math.cos(th) * k, k }; };
        const a = proj(u0), b = proj(u1), k = (a.k + b.k) / 2;
        const w = b.x - a.x;
        if (Math.abs(w) < 0.01) continue;
        c2.drawImage(img, sx + u0 * sw, sy, sw / N, sh, Math.min(a.x, b.x) - 0.3, cy0 - (dh * k) / 2, Math.abs(w) + 0.6, dh * k);
      } else {
        const proj = u => { const y = (u - 0.5) * dh; const z = -y * Math.sin(th); const k = f / (f + z); return { y: cy0 + y * Math.cos(th) * k, k }; };
        const a = proj(u0), b = proj(u1), k = (a.k + b.k) / 2;
        const hgt = b.y - a.y;
        if (Math.abs(hgt) < 0.01) continue;
        c2.drawImage(img, sx, sy + u0 * sh, sw, sh / N, cx0 - (dw * k) / 2, Math.min(a.y, b.y) - 0.3, dw * k, Math.abs(hgt) + 0.6);
      }
    }
  }

  /** Contorno de silhueta (adesivo) a partir do alpha já recortado em `src` (canvas do tamanho do env). */
  function stampOutline(env, ctx, src, width, color, alpha) {
    if (!(width > 0.3)) return;
    const oc = env.scratch ? env.scratch('outline') : env.createCanvas(env.width, env.height);
    const o = oc.getContext('2d');
    o.setTransform(1, 0, 0, 1, 0, 0); o.globalAlpha = 1; o.filter = 'none';
    o.globalCompositeOperation = 'source-over';
    o.clearRect(0, 0, env.width, env.height);
    const steps = width > 6 ? 24 : 16;
    for (let i = 0; i < steps; i++) { const a = (i / steps) * Math.PI * 2; o.drawImage(src, Math.cos(a) * width, Math.sin(a) * width); }
    o.globalCompositeOperation = 'source-in';
    o.fillStyle = color || '#ffffff';
    o.fillRect(0, 0, env.width, env.height);
    o.globalCompositeOperation = 'source-over';
    ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = alpha; ctx.drawImage(oc, 0, 0); ctx.restore();
  }

  /**
   * Recorte do apresentador: desenha o quadro ATUAL do clipe de origem (mesma transformação,
   * recorte e cor do clipe-base, então os pixels coincidem por construção) e aplica o matte
   * (WebM VP9 com alpha deste clipe) com destination-in. Sem matte disponível, não desenha nada.
   */
  function drawSubject(ctx, timeline, layer, env, vp) {
    const clip = layer.clip;
    const { W, H, S, ox, oy } = vp;
    const box = { clipId: clip.id, trackId: clip.trackId, cx: W / 2, cy: H / 2, w: W, h: H, rotation: 0, tail: layer.tail, isText: false, isGraphic: false };
    const sLayer = subjectSourceLayer(timeline, layer);
    if (!sLayer || !env.createCanvas || !env.getFrame) return box;
    const src = sLayer.clip;
    const own = evalState(timeline, layer);
    if (own.alpha <= 0.001) return box;
    const frame = env.getFrame(src, sourceTime(src, sLayer.localT), sLayer);
    const matte = env.getFrame(clip, sourceTime(clip, layer.localT), layer);
    if (!frame || !matte) return box;
    const sst = evalState(timeline, sLayer);
    sst.x += prop(clip, 'camera.panX', layer.localT);
    sst.y += prop(clip, 'camera.panY', layer.localT);
    sst.sm *= prop(clip, 'camera.zoom', layer.localT);
    sst.rotation += prop(clip, 'camera.roll', layer.localT);
    const { bw, bh } = mediaBox(src, frame, W, H);
    const sc = Math.max(0.001, sst.scale * sst.sm);
    const iso = env.scratch ? env.scratch('subject') : env.createCanvas(env.width, env.height);
    const c2 = iso.getContext('2d');
    c2.setTransform(1, 0, 0, 1, 0, 0); c2.globalAlpha = 1; c2.filter = 'none'; c2.globalCompositeOperation = 'source-over';
    c2.clearRect(0, 0, env.width, env.height);
    const tr = src.transform || {};
    const cl = clamp(num(tr.cropLeft), 0, 0.95), cr = clamp(num(tr.cropRight), 0, 0.95 - cl), ct = clamp(num(tr.cropTop), 0, 0.95), cb = clamp(num(tr.cropBottom), 0, 0.95 - ct);
    c2.save();
    c2.setTransform(S, 0, 0, S, ox, oy);
    c2.translate(W / 2 + sst.x + sst.dx, H / 2 + sst.y + sst.dy);
    c2.rotate((sst.rotation * Math.PI) / 180);
    c2.scale(sc, sc);
    c2.imageSmoothingEnabled = true; c2.imageSmoothingQuality = env.smoothing || 'high';
    c2.filter = filterString(S, 0, legacyGrade(src, sLayer.localT, env), evalClipEffects(src, sLayer.localT), env);
    c2.drawImage(frame.image, cl * frame.width, ct * frame.height, Math.max(1, frame.width * (1 - cl - cr)), Math.max(1, frame.height * (1 - ct - cb)), -bw / 2 + cl * bw, -bh / 2 + ct * bh, bw * (1 - cl - cr), bh * (1 - ct - cb));
    c2.filter = 'none';
    const srcColor = evalClipColor(src, sLayer.localT);
    applyColorPass(c2, src, srcColor, env, vp);
    c2.globalCompositeOperation = 'destination-in';
    c2.drawImage(matte.image, cl * matte.width, ct * matte.height, Math.max(1, matte.width * (1 - cl - cr)), Math.max(1, matte.height * (1 - ct - cb)), -bw / 2 + cl * bw, -bh / 2 + ct * bh, bw * (1 - cl - cr), bh * (1 - ct - cb));
    c2.restore();
    c2.globalCompositeOperation = 'source-over';
    applyColorPass(c2, clip, evalClipColor(clip, layer.localT), env, vp);
    applyOpticalFxPass(c2, timeline, layer, own, evalClipEffects(clip, layer.localT), env, vp);
    const ol = clip.video?.outline;
    if (ol && num(ol.width) > 0) stampOutline(env, ctx, iso, num(ol.width) * S, ol.color, own.alpha);
    const sh = num(clip.video?.shadow);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = own.alpha;
    if (sh > 0) { ctx.shadowColor = 'rgba(0,0,0,0.55)'; ctx.shadowBlur = sh * S; ctx.shadowOffsetY = sh * 0.25 * S; }
    const defocus = prop(clip, 'camera.blur', layer.localT) * S;
    if (defocus > 0.2) ctx.filter = `blur(${defocus.toFixed(2)}px)`;
    ctx.drawImage(iso, 0, 0);
    ctx.restore();
    return box;
  }

  function mixHex(a, b, k) {
    const pa = /^#([0-9a-f]{6})/i.exec(a || ''), pb = /^#([0-9a-f]{6})/i.exec(b || '');
    if (!pa || !pb) return k < 0.5 ? a : b;
    const x = parseInt(pa[1], 16), y = parseInt(pb[1], 16), m = sh => Math.round(((x >> sh) & 255) + (((y >> sh) & 255) - ((x >> sh) & 255)) * k);
    return `rgb(${m(16)},${m(8)},${m(0)})`;
  }

  /**
   * Fundo de destaque (clip.backdrop): escurece, desfoca e dessatura TUDO o que já foi composto abaixo deste clipe
   * (apresentador incluso) enquanto ele está na tela — a palavra-chave vira o único assunto do quadro.
   * fadeIn/fadeOut são próprios do fundo: clipes vizinhos com fade 0 trocam a frase sem o fundo piscar.
   */
  function drawBackdrop(ctx, env, vp, bd, lt, duration) {
    const fi = num(bd.fadeIn, 0.3), fo = num(bd.fadeOut, 0.3);
    const a = clamp(fi > 0 ? lt / fi : 1) * clamp(fo > 0 ? (duration - lt) / fo : 1);
    if (a <= 0.003) return;
    const cv = ctx.canvas, w = cv ? cv.width : env.width, h = cv ? cv.height : env.height;
    const blur = clamp(num(bd.blur)) * 24 * vp.S * a, desat = clamp(num(bd.desaturate)) * a, dim = clamp(num(bd.dim, 0.6)) * a;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over'; ctx.filter = 'none';
    if (cv && env.createCanvas && (blur > 0.3 || desat > 0.01)) {
      const sc = env.scratch ? env.scratch('backdrop') : env.createCanvas(w, h), c2 = sc.getContext('2d');
      c2.setTransform(1, 0, 0, 1, 0, 0); c2.globalAlpha = 1; c2.globalCompositeOperation = 'source-over'; c2.filter = 'none';
      c2.clearRect(0, 0, sc.width, sc.height); c2.drawImage(cv, 0, 0, sc.width, sc.height);
      const m = Math.ceil(blur * 2); // sobra para a borda do desfoque não revelar o quadro nítido
      ctx.filter = `${blur > 0.3 ? `blur(${blur.toFixed(2)}px) ` : ''}saturate(${(1 - desat).toFixed(3)})`;
      ctx.drawImage(sc, -m, -m, w + 2 * m, h + 2 * m);
      ctx.filter = 'none';
    }
    if (dim > 0.003) { ctx.globalAlpha = dim; ctx.fillStyle = bd.tint || '#000000'; ctx.fillRect(0, 0, w, h); ctx.globalAlpha = 1; }
    if (bd.glow) {
      const g = ctx.createRadialGradient(w / 2, h * 1.12, 0, w / 2, h * 1.12, h * 0.85);
      g.addColorStop(0, hexToRgba(bd.glow, 0.34 * a)); g.addColorStop(1, hexToRgba(bd.glow, 0));
      ctx.globalCompositeOperation = 'lighter'; ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
    }
    ctx.restore();
  }

  /** Predefinições de acabamento de tela (Screen Studio): fundo estúdio + cantos + sombra + margem. */
  const SCREEN_STUDIO_PRESETS = {
    obsidian: {
      label: 'Obsidiana',
      fill: { mode: 'gradient', preset: 'obsidian', colorA: '#0d0e14', colorB: '#1d1928', colorC: '#2b211b', angle: 135, glow: 0.32, glowColor: '#e0a95b' },
      scale: 0.88, radius: 22, shadow: 48, borderWidth: 1.5, borderColor: '#f3e7d3'
    },
    midnight: {
      label: 'Meia-Noite',
      fill: { mode: 'gradient', preset: 'midnight', colorA: '#090e24', colorB: '#162756', colorC: '#1f1645', angle: 130, glow: 0.38, glowColor: '#5b8cff' },
      scale: 0.88, radius: 22, shadow: 50, borderWidth: 1.5, borderColor: '#c9dcff'
    },
    aurora: {
      label: 'Aurora',
      fill: { mode: 'gradient', preset: 'aurora', colorA: '#0d2229', colorB: '#1c3b47', colorC: '#3a1c6b', angle: 125, glow: 0.42, glowColor: '#56e0c8' },
      scale: 0.88, radius: 24, shadow: 52, borderWidth: 1.5, borderColor: '#c8f8ef'
    },
    sunset: {
      label: 'Pôr do Sol',
      fill: { mode: 'gradient', preset: 'sunset', colorA: '#2a1230', colorB: '#a83c59', colorC: '#f0935b', angle: 140, glow: 0.35, glowColor: '#ffd08a' },
      scale: 0.88, radius: 24, shadow: 46, borderWidth: 1.5, borderColor: '#fff0dc'
    },
    nordic: {
      label: 'Nórdico',
      fill: { mode: 'gradient', preset: 'nordic', colorA: '#171c24', colorB: '#28313f', colorC: '#1d242e', angle: 145, glow: 0.22, glowColor: '#9fb4d1' },
      scale: 0.90, radius: 18, shadow: 42, borderWidth: 1.5, borderColor: '#d4dce8'
    },
    porcelain: {
      label: 'Claro',
      fill: { mode: 'gradient', preset: 'porcelain', colorA: '#f2f4f8', colorB: '#dde4ef', colorC: '#cfd8e8', angle: 150, glow: 0.28, glowColor: '#ffffff' },
      scale: 0.88, radius: 22, shadow: 44, borderWidth: 1.5, borderColor: '#ffffff'
    },
    'blur-glass': {
      label: 'Espelho',
      fill: { mode: 'blur', preset: 'blur-glass', blur: 0.72, dim: 0.28 },
      scale: 0.88, radius: 22, shadow: 48, borderWidth: 1.5, borderColor: '#ffffff'
    }
  };

  /**
   * Fundo de preenchimento (clip.fill):
   * - mode 'blur' (padrão): próprio quadro desfocado atrás da mídia (substitui tarjas pretas);
   * - mode 'gradient' / 'solid': papel de parede de estúdio (Screen Studio), idêntico no preview e na exportação.
   */
  function drawFill(ctx, env, vp, fill, frame, alpha) {
    if (alpha <= 0.003) return;
    const { W, H, S, ox, oy } = vp;
    const vw = W * S, vh = H * S;
    const mode = fill.mode || 'blur';
    if (mode === 'solid' || mode === 'gradient') {
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalCompositeOperation = 'source-over';
      ctx.filter = 'none';
      ctx.beginPath();
      ctx.rect(ox, oy, vw, vh);
      ctx.clip();
      ctx.globalAlpha = alpha;
      if (mode === 'solid') {
        ctx.fillStyle = fill.colorA || '#12141a';
        ctx.fillRect(ox, oy, vw, vh);
      } else {
        const ang = ((num(fill.angle, 135) - 90) * Math.PI) / 180;
        const cx = ox + vw / 2, cy = oy + vh / 2;
        const r = (Math.abs(Math.cos(ang)) * vw + Math.abs(Math.sin(ang)) * vh) * 0.52;
        const dx = Math.cos(ang) * r, dy = Math.sin(ang) * r;
        const grad = ctx.createLinearGradient(cx - dx, cy - dy, cx + dx, cy + dy);
        grad.addColorStop(0, fill.colorA || '#0d0e14');
        if (fill.colorC) {
          grad.addColorStop(0.55, fill.colorB || '#1d1928');
          grad.addColorStop(1, fill.colorC);
        } else {
          grad.addColorStop(1, fill.colorB || '#1d1928');
        }
        ctx.fillStyle = grad;
        ctx.fillRect(ox, oy, vw, vh);
        const glow = clamp(num(fill.glow, 0), 0, 1);
        if (glow > 0.01) {
          const gc = fill.glowColor || fill.colorC || fill.colorB || '#ffffff';
          const g1 = ctx.createRadialGradient(ox + vw * 0.18, oy + vh * 0.16, 0, ox + vw * 0.18, oy + vh * 0.16, Math.max(vw, vh) * 0.65);
          g1.addColorStop(0, hexToRgba(gc, glow * 0.42));
          g1.addColorStop(1, hexToRgba(gc, 0));
          ctx.fillStyle = g1;
          ctx.fillRect(ox, oy, vw, vh);
          const g2 = ctx.createRadialGradient(ox + vw * 0.85, oy + vh * 0.88, 0, ox + vw * 0.85, oy + vh * 0.88, Math.max(vw, vh) * 0.55);
          g2.addColorStop(0, hexToRgba(fill.colorC || gc, glow * 0.28));
          g2.addColorStop(1, hexToRgba(fill.colorC || gc, 0));
          ctx.fillStyle = g2;
          ctx.fillRect(ox, oy, vw, vh);
        }
      }
      ctx.restore();
      return;
    }
    const img = frame && frame.image;
    if (!img || !env.createCanvas) return;
    // no navegador a imagem pode ser um <video> (width/height = 0; o tamanho vem em frame.width/height);
    // com region (exportação) a imagem já é só a janela recortada, medida pela própria imagem
    const fw = frame.width || img.videoWidth || img.width, fh = frame.height || img.videoHeight || img.height;
    if (!(fw > 0 && fh > 0)) return;
    const k = Math.max(W / fw, H / fh), CW = fw * k, CH = fh * k;
    const rg = frame.region || { x: 0, y: 0, w: 1, h: 1 };
    const iw = frame.region ? img.width : fw, ih = frame.region ? img.height : fh;
    const blur = clamp(num(fill.blur, 0.6)), dim = clamp(num(fill.dim, 0.35));
    const u = Math.max(8, Math.round(vw / 12)) / W; // unidade da timeline → pixel do canvas pequeno
    const r = 0.6 + blur * 3.4, pad = Math.ceil(r * 2.5);
    const sw = Math.round(W * u) + 2 * pad, sh = Math.round(H * u) + 2 * pad;
    const sc = scratchCanvas(env, 'fill', sw, sh), c2 = sc.getContext('2d');
    resetCtx(c2);
    c2.clearRect(0, 0, sw, sh);
    c2.imageSmoothingEnabled = true;
    c2.imageSmoothingQuality = 'medium';
    // a folga (pad) também recebe imagem: o desfoque da borda não puxa transparente para dentro da tela
    const g = Math.max((W * u + 2 * pad) / (CW * u), (H * u + 2 * pad) / (CH * u));
    const bw = CW * u * g, bh = CH * u * g;
    c2.filter = `blur(${r.toFixed(2)}px)`;
    c2.drawImage(img, 0, 0, iw, ih, sw / 2 + (rg.x - 0.5) * bw, sh / 2 + (rg.y - 0.5) * bh, rg.w * bw, rg.h * bh);
    c2.filter = 'none';
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalCompositeOperation = 'source-over'; ctx.filter = 'none';
    ctx.beginPath(); ctx.rect(ox, oy, vw, vh); ctx.clip();
    ctx.globalAlpha = alpha;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = env.smoothing || 'high';
    ctx.drawImage(sc, pad, pad, sw - 2 * pad, sh - 2 * pad, ox, oy, vw, vh);
    if (dim > 0.003) { ctx.globalAlpha = alpha * dim; ctx.fillStyle = '#000000'; ctx.fillRect(ox, oy, vw, vh); }
    ctx.restore();
  }

  /** A mídia (sem recorte nem giro) cobre o formato inteiro neste instante? Então o fundo desfocado não aparece. */
  function coversFrame(clip, box, W, H) {
    const tr = clip.transform || {};
    if (Math.abs(box.rotation) > 0.01 || num(tr.cropLeft) || num(tr.cropRight) || num(tr.cropTop) || num(tr.cropBottom)) return false;
    return box.w >= W - 1 && box.h >= H - 1 && Math.abs(box.cx - W / 2) <= (box.w - W) / 2 + 0.5 && Math.abs(box.cy - H / 2) <= (box.h - H) / 2 + 0.5;
  }

  function drawAdjustmentLayer(ctx, timeline, layer, env, vp) {
    const clip = layer.clip;
    const lt = layer.localT;
    const { W, H, S, ox, oy } = vp;
    const st = evalState(timeline, layer);
    const box = { clipId: clip.id, trackId: clip.trackId, cx: W / 2, cy: H / 2, w: W, h: H, rotation: 0, tail: layer.tail, isText: false, isGraphic: false, isAdjustment: true };
    if (env.bypassAllVisual || !env.createCanvas || !ctx.canvas) return box;

    const adjIntensity = clamp(prop(clip, 'adjustment.intensity', lt) / 100, 0, 1);
    const totalAlpha = clamp(st.alpha * adjIntensity);
    if (totalAlpha <= 0.001) return box;

    const effectiveColor = evalClipColor(clip, lt);
    const evaluatedEffects = evalClipEffects(clip, lt);
    const hasColorGrade = needsColorGrade(clip, effectiveColor, env);
    const oxLib = opticalFx();
    const hasOptical = Boolean(oxLib && oxLib.hasOpticalEffects(evaluatedEffects));
    const filterStr = filterString(S, st.blur, legacyGrade(clip, lt, env), evaluatedEffects, env);
    const vig = vignetteAmount(evaluatedEffects);

    if (!hasColorGrade && !hasOptical && filterStr === 'none' && !vig) return box;

    const adjCanvas = env.scratch ? env.scratch('adjWork') : env.createCanvas(env.width, env.height);
    const ac = adjCanvas.getContext('2d', { willReadFrequently: true });
    ac.setTransform(1, 0, 0, 1, 0, 0);
    ac.globalAlpha = 1;
    ac.globalCompositeOperation = 'source-over';
    ac.filter = 'none';
    ac.clearRect(0, 0, env.width, env.height);
    if (filterStr !== 'none') ac.filter = filterStr;
    ac.drawImage(ctx.canvas, 0, 0);
    ac.filter = 'none';

    if (hasColorGrade) applyColorPass(ac, clip, effectiveColor, env, vp);
    if (hasOptical) applyOpticalFxPass(ac, timeline, layer, st, evaluatedEffects, env, vp);
    if (vig) {
      ac.save();
      ac.setTransform(S, 0, 0, S, ox, oy);
      ac.translate(W / 2, H / 2);
      ac.globalCompositeOperation = 'source-atop';
      const rad = Math.hypot(W, H) / 2;
      const g = ac.createRadialGradient(0, 0, rad * (0.75 - vig * 0.45), 0, 0, rad);
      g.addColorStop(0, 'rgba(0,0,0,0)');
      g.addColorStop(1, `rgba(0,0,0,${(0.35 + vig * 0.6).toFixed(3)})`);
      ac.fillStyle = g;
      ac.fillRect(-W / 2, -H / 2, W, H);
      ac.restore();
    }

    const mask = clip.mask && clip.mask.enabled !== false && clip.mask.type ? clip.mask : null;
    if (mask) {
      const mCanvas = env.scratch ? env.scratch('mask') : env.createCanvas(env.width, env.height);
      const mc = mCanvas.getContext('2d');
      mc.setTransform(1, 0, 0, 1, 0, 0);
      mc.filter = 'none';
      mc.globalCompositeOperation = 'source-over';
      mc.clearRect(0, 0, env.width, env.height);
      mc.save();
      const feather = Math.max(0, prop(clip, 'mask.feather', lt)) * S;
      mc.filter = feather > 0.2 ? `blur(${feather.toFixed(2)}px)` : 'none';
      mc.setTransform(S, 0, 0, S, ox, oy);
      mc.translate(W / 2 + st.x + st.dx, H / 2 + st.y + st.dy);
      mc.rotate((st.rotation * Math.PI) / 180);
      mc.scale(Math.max(0.001, st.scale * st.sm), Math.max(0.001, st.scale * st.sm));
      maskPath(mc, mask, clip, lt, W, H);
      mc.fillStyle = '#fff';
      mc.fill();
      mc.restore();
      mc.filter = 'none';
      ac.save();
      ac.setTransform(1, 0, 0, 1, 0, 0);
      ac.globalCompositeOperation = mask.invert ? 'destination-out' : 'destination-in';
      ac.drawImage(mCanvas, 0, 0);
      ac.restore();
    }

    const blend = clip.blendMode && clip.blendMode !== 'normal' ? clip.blendMode : 'source-over';
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = totalAlpha;
    ctx.globalCompositeOperation = blend;
    ctx.drawImage(adjCanvas, 0, 0);
    ctx.restore();
    return box;
  }

  function drawLayer(ctx, timeline, layer, env, vp) {
    const clip = layer.clip;
    if (clip.subject) return drawSubject(ctx, timeline, layer, env, vp);
    if (clip.type === 'adjustment') return drawAdjustmentLayer(ctx, timeline, layer, env, vp);
    const lt = layer.localT;
    const { W, H, S, ox, oy } = vp;
    const st = evalState(timeline, layer);
    const isText = clip.type === 'text' || clip.type === 'caption';
    const isMotion = clip.type === 'motion';
    const isGraphic = clip.type === 'graphic' || isMotion;

    let frame = null;
    let textLayout = null;
    let bw;
    let bh;
    if (isGraphic) {
      bw = W;
      bh = H;
    } else if (isText) {
      textLayout = layoutClipText(ctx, clip, timeline);
      bw = textLayout.w;
      bh = textLayout.h;
    } else {
      frame = clip.compound ? renderCompound(env, timeline, clip, lt, vp) : env.getFrame ? env.getFrame(clip, sourceTime(clip, lt), layer) : null;
      const dims = frame || (env.getDims ? env.getDims(clip) : null) || { width: W, height: H };
      const box = mediaBox(clip, dims, W, H);
      bw = box.bw;
      bh = box.bh;
    }

    const box = { clipId: clip.id, trackId: clip.trackId, cx: W / 2 + st.x + st.dx, cy: H / 2 + st.y + st.dy, w: bw * st.scale * st.sm, h: bh * st.scale * st.sm, rotation: st.rotation, tail: layer.tail, isText, isGraphic };
    if (clip.backdrop) drawBackdrop(ctx, env, vp, clip.backdrop, lt, clip.duration);
    if ((!isText && !isGraphic && !frame) || st.alpha <= 0.001) return box;
    if (isGraphic && !(isMotion ? motionRender() : graphics())) return box;

    if (!isText && !isGraphic && clip.chromaKey && clip.chromaKey.enabled && env.createCanvas) {
      frame = applyChromaKey(env, frame, clip.chromaKey);
    }

    if (clip.fill && !isText && !isGraphic && (!coversFrame(clip, box, W, H) || num(clip.video?.radius) > 0)) drawFill(ctx, env, vp, clip.fill, frame, st.alpha);

    const L = { timeline, layer, clip, isText, isGraphic, frame, textLayout, bw, bh };
    const samples = motionSamples(ctx, timeline, layer, env, vp, st, L);
    if (samples) drawBlurred(ctx, env, vp, samples, L);
    else paintLayer(ctx, env, vp, L, st, lt);

    if (st.flash > 0 || st.burn > 0) {
      ctx.save();
      ctx.setTransform(S, 0, 0, S, ox, oy);
      transitionOverlay(ctx, st, W, H);
      ctx.restore();
    }
    return box;
  }

  /* ---------- Desfoque de movimento (obturador) ---------- */

  const scratchCache = typeof WeakMap === 'function' ? new WeakMap() : null;
  function scratchCanvas(env, name, w, h) {
    if (env.scratch) {
      const c = env.scratch(name, w, h), cv = c && (c.canvas || c);
      if (cv && cv.width === w && cv.height === h) return cv;
    }
    let m = scratchCache ? scratchCache.get(env) : null;
    if (!m) { m = new Map(); if (scratchCache) scratchCache.set(env, m); }
    let cv = m.get(name);
    if (!cv || cv.width !== w || cv.height !== h) { cv = env.createCanvas(w, h); m.set(name, cv); }
    return cv;
  }
  function resetCtx(c2) {
    c2.setTransform(1, 0, 0, 1, 0, 0); c2.globalAlpha = 1; c2.globalCompositeOperation = 'source-over'; c2.filter = 'none';
  }

  /** Cantos da caixa da camada em pixels do canvas, no estado st. */
  function layerCorners(st, bw, bh, vp) {
    const { W, H, S, ox, oy } = vp;
    const sc = Math.max(0.001, st.scale * st.sm), r = (st.rotation * Math.PI) / 180, cs = Math.cos(r), sn = Math.sin(r);
    const cx = W / 2 + st.x + st.dx, cy = H / 2 + st.y + st.dy, hw = (bw * sc) / 2, hh = (bh * sc) / 2;
    return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => ({ x: ox + S * (cx + a * hw * cs - b * hh * sn), y: oy + S * (cy + a * hw * sn + b * hh * cs) }));
  }

  /** A mesma camada dt segundos adiante (transição e cauda acompanham; o quadro da mídia é o mesmo). */
  function shiftLayer(layer, dt) {
    const clip = layer.clip;
    let lt = layer.localT + dt;
    if (!layer.tail) lt = clamp(lt, 0, Math.max(0, num(clip.duration) - 1e-6));
    const out = { ...layer, localT: lt };
    if (layer.transition) out.transition = { ...layer.transition, p: clamp(lt / Math.max(1e-6, num(layer.transition.duration, 1))) };
    if (layer.tail) out.tailP = clamp(num(layer.tailP) + (lt - layer.localT) / Math.max(1e-6, num(layer.tailDur, 1)));
    return out;
  }

  /**
   * Amostras do obturador aberto em volta do instante (clip.motionBlur { shutter°, samples }): só o movimento da
   * camada (posição, escala, giro, trajetória, transições, animação interna de gráficos e texto cinético), como o
   * desfoque de movimento das camadas nos editores profissionais. Parada (< 0,75 px no obturador) não amostra.
   */
  function motionSamples(ctx, timeline, layer, env, vp, st, L) {
    const clip = layer.clip;
    if (!clip.motionBlur || env.motionBlur === false || !ctx.canvas || !env.createCanvas) return null;
    const mb = motion().normalizeBlur(clip.motionBlur);
    if (!mb) return null;
    const fps = num(timeline.settings.fps, 30) || 30;
    const open = mb.shutter / 360 / fps;
    const ends = [-open / 2, open / 2].map(dt => evalState(timeline, shiftLayer(layer, dt)));
    const a = layerCorners(ends[0], L.bw, L.bh, vp), b = layerCorners(ends[1], L.bw, L.bh, vp), mid = layerCorners(st, L.bw, L.bh, vp);
    let travel = 0;
    for (let i = 0; i < 4; i++) travel = Math.max(travel, Math.hypot(a[i].x - mid[i].x, a[i].y - mid[i].y) + Math.hypot(b[i].x - mid[i].x, b[i].y - mid[i].y));
    // cena motion: o movimento interno é medido no grafo (cantos de cada nó no obturador), sem renderizar; cena
    // parada não amostra e a quantidade de amostras acompanha o deslocamento real (cada amostra é um render inteiro)
    const isMotion = clip.type === 'motion' && clip.graph;
    if (isMotion) {
      const G = motionGraph(), W = num(timeline.settings.width, 1920), H = num(timeline.settings.height, 1080);
      const at = dt => { const m = new Map(); for (const bx of G.worldBoxes(clip.graph, layer.localT + dt, W, H).boxes) m.set(bx.id, bx); return m; };
      const A = at(-open / 2), B = at(open / 2), M0 = at(0);
      for (const [id, m] of M0) {
        const p = A.get(id), q = B.get(id);
        if (!p || !q || m.alpha < 0.02) continue;
        for (let i = 0; i < 4; i++) travel = Math.max(travel, (Math.hypot(p.corners[i][0] - m.corners[i][0], p.corners[i][1] - m.corners[i][1]) + Math.hypot(q.corners[i][0] - m.corners[i][0], q.corners[i][1] - m.corners[i][1])) * vp.S);
      }
      // animadores de texto movem letras dentro da caixa do nó: janela ativa conta como movimento
      for (const n of clip.graph.nodes) for (const an of n.animators || []) {
        const lt = layer.localT - num(n.timeOffset), units = String(n.text || '').length;
        if (lt >= num(an.at) - 0.02 && lt <= num(an.at) + num(an.duration, 0.5) + num(an.stagger) * units) travel = Math.max(travel, 12 * vp.S);
      }
    }
    if ((!L.isGraphic || isMotion) && !(L.textLayout && L.textLayout.kinetic) && travel < 0.75) return null;
    const cap = Math.max(2, Math.min(mb.samples, num(env.motionBlurSamples, 32) || 32));
    const n = (L.isGraphic && !isMotion) || (L.textLayout && L.textLayout.kinetic) ? cap : Math.max(2, Math.min(cap, Math.ceil(travel / 1.5)));
    // amostras mais espaçadas que 2 px deixariam cópias visíveis: um desfoque leve em cada uma fecha o intervalo
    const gap = travel / n, soften = gap > 2 ? (gap * 0.35) / Math.max(1e-6, vp.S) : 0;
    const out = [];
    for (let k = 0; k < n; k++) {
      const l = shiftLayer(layer, open * ((k + 0.5) / n - 0.5));
      const s = evalState(timeline, l);
      if (soften) s.blur += soften;
      out.push({ layer: l, st: s });
    }
    return out;
  }

  /**
   * Média das amostras compostas sobre o fundo real: cada amostra é desenhada sobre uma cópia do que já está no
   * quadro (opaco) e entra numa média corrida (1/k). Média de imagens opacas é exata no source-over, então o que
   * fica parado sai idêntico, sem o escurecimento de somar 1/N em 8 bits, e o modo de mesclagem continua valendo.
   */
  function drawBlurred(ctx, env, vp, samples, L) {
    const cv = ctx.canvas, w = cv.width, h = cv.height;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, maxBlur = 0;
    for (const s of samples) {
      for (const p of layerCorners(s.st, L.bw, L.bh, vp)) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); }
      maxBlur = Math.max(maxBlur, s.st.blur);
    }
    let fx = 0;
    for (const f of L.clip.effects || []) if (f.enabled !== false && f.type === 'blur') fx += (num(f.amount, 50) / 100) * 30;
    const deco = L.clip.video || {};
    const m = vp.S * (3 * (maxBlur + fx) + 2 * num(deco.shadow) + num(deco.borderWidth) + 12) + (L.isText ? 0.25 * Math.hypot(x1 - x0, y1 - y0) : 0) + 2;
    let rx = Math.max(0, Math.floor(x0 - m)), ry = Math.max(0, Math.floor(y0 - m));
    let rw = Math.min(w, Math.ceil(x1 + m)) - rx, rh = Math.min(h, Math.ceil(y1 + m)) - ry;
    if (L.isGraphic || !Number.isFinite(rw + rh)) { rx = 0; ry = 0; rw = w; rh = h; }
    if (rw <= 0 || rh <= 0) return;
    const bg = scratchCanvas(env, 'mb-bg', w, h), comp = scratchCanvas(env, 'mb-comp', w, h), acc = scratchCanvas(env, 'mb-acc', w, h);
    const bx = bg.getContext('2d'), cx2 = comp.getContext('2d'), ax = acc.getContext('2d');
    // cópias pelo recorte com o canvas inteiro: no Skia, drawImage com retângulo de origem parcial mistura em baixa
    // precisão e a média corrida escurecia os tons escuros (10 → 1 em 16 amostras); assim sai exata
    const within = (c2, fn) => { c2.save(); resetCtx(c2); c2.beginPath(); c2.rect(rx, ry, rw, rh); c2.clip(); fn(); c2.restore(); };
    within(bx, () => { bx.clearRect(rx, ry, rw, rh); bx.drawImage(cv, 0, 0); });
    for (let k = 0; k < samples.length; k++) {
      within(cx2, () => {
        cx2.clearRect(rx, ry, rw, rh);
        cx2.drawImage(bg, 0, 0);
        paintLayer(cx2, env, vp, L, samples[k].st, samples[k].layer.localT);
      });
      within(ax, () => {
        if (k === 0) ax.clearRect(rx, ry, rw, rh);
        ax.globalAlpha = 1 / (k + 1);
        ax.drawImage(comp, 0, 0);
      });
    }
    ctx.save();
    resetCtx(ctx);
    ctx.beginPath(); ctx.rect(rx, ry, rw, rh); ctx.clip();
    ctx.drawImage(acc, 0, 0);
    ctx.restore();
  }

  /** Desenha a camada (já com quadro, layout e estado) em ctx. */
  /* ---------- Máscara de objeto (clip.objectMask) ---------- */

  const OBJECT_MASK_MODES = ['isolate', 'remove', 'object', 'background'];

  /** A máscara vale enquanto o clipe mostra a mídia em que ela foi feita (trocar a origem ou estabilizar a desliga). */
  function objectMaskOf(clip) {
    const om = clip && clip.objectMask;
    if (!om || om.enabled === false || !om.matte) return null;
    if (om.mediaName && clip.mediaName && om.mediaName !== clip.mediaName) return null;
    if (clip.video && clip.video.stabilize) return null;
    if (clip.type === 'audio' || clip.compound || clip.subject) return null;
    return om;
  }

  /**
   * Pseudo-clipe estável "<clip>~om" que toca o matte no mesmo instante da mídia: o matte começa em srcStart da
   * origem, então basta deslocar o inPoint; velocidade, rampa e quadro congelado seguem os do clipe.
   */
  function objectMatteClip(clip) {
    const om = objectMaskOf(clip);
    if (!om) return null;
    const base = { id: `${clip.id}~om`, objectMatte: clip.id, type: 'media', mediaName: om.matte, trackId: clip.trackId, start: clip.start, duration: clip.duration, mediaWidth: om.width, mediaHeight: om.height };
    if (om.still) return { ...base, mediaKind: 'image', inPoint: 0 };
    const s = num(om.srcStart);
    return { ...base, mediaKind: 'video', inPoint: num(clip.inPoint) - s, mediaDuration: Math.max(0.04, num(om.srcEnd) - s), speed: clip.speed, speedRamp: clip.speedRamp, freeze: clip.freeze };
  }

  /** Máscara ativa no instante lt do clipe: { mask, clip (o pseudo-clipe do matte) } ou null fora do trecho analisado. */
  function objectMatteAt(clip, lt) {
    const om = objectMaskOf(clip);
    if (!om) return null;
    if (!om.still) {
      const t = sourceTime(clip, lt);
      if (t < num(om.srcStart) - 0.021 || t > num(om.srcEnd) + 0.021) return null;
    }
    return { mask: om, clip: objectMatteClip(clip) };
  }

  /* ---------- Rostos desfocados (clip.faceBlur) ---------- */

  const FACE_STYLES = ['blur', 'pixelate', 'solid'];

  /**
   * Rostos visíveis no instante da FONTE (as trilhas são medidas na mídia, então corte, velocidade e rampa
   * não as desalinham). Cada chave é [t, cx, cy, w, h] em fração da mídia; entre chaves, interpolação linear.
   */
  function faceBoxesAt(clip, srcT) {
    const fb = clip && clip.faceBlur;
    if (!fb || fb.enabled === false || !Array.isArray(fb.tracks) || !fb.tracks.length) return null;
    if (fb.mediaName && clip.mediaName && fb.mediaName !== clip.mediaName) return null;
    const out = [];
    for (const tr of fb.tracks) {
      if (!tr || tr.on === false || !Array.isArray(tr.keys) || !tr.keys.length) continue;
      if (srcT < num(tr.from, -Infinity) || srcT > num(tr.to, Infinity)) continue;
      const K = tr.keys;
      let lo = 0, hi = K.length - 1;
      if (srcT <= K[0][0]) { out.push(K[0]); continue; }
      if (srcT >= K[hi][0]) { out.push(K[hi]); continue; }
      while (hi - lo > 1) { const m = (lo + hi) >> 1; if (K[m][0] <= srcT) lo = m; else hi = m; }
      const a = K[lo], b = K[hi], u = (srcT - a[0]) / Math.max(1e-6, b[0] - a[0]);
      out.push([srcT, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u, a[3] + (b[3] - a[3]) * u, a[4] + (b[4] - a[4]) * u]);
    }
    return out.length ? out : null;
  }

  /**
   * Desfoca (ou pixeliza, ou cobre) cada rosto na camada isolada, depois da mídia e antes da cor. A elipse cobre
   * a cabeça; o raio do desfoque acompanha o tamanho do rosto na tela, então o resultado não muda com a resolução.
   */
  function applyFaceBlur(tc, env, clip, faces, bw, bh, setLayerTransform, toScreen, k) {
    const fb = clip.faceBlur;
    const amount = clamp(num(fb.amount, 60), 0, 100) / 100;
    const grow = 1 + clamp(num(fb.grow, 20), 0, 100) / 100;
    const style = FACE_STYLES.includes(fb.style) ? fb.style : 'blur';
    const W = env.width, H = env.height;
    const src = env.scratch ? env.scratch('faceSrc') : env.createCanvas(W, H);
    const sc = src.getContext('2d');
    sc.setTransform(1, 0, 0, 1, 0, 0);
    sc.globalAlpha = 1; sc.globalCompositeOperation = 'source-over'; sc.filter = 'none';
    sc.clearRect(0, 0, W, H);
    sc.drawImage(tc.canvas, 0, 0);
    for (const f of faces) {
      const lx = (f[1] - 0.5) * bw, ly = (f[2] - 0.5) * bh, rx = Math.max(1e-3, f[3] * bw / 2 * grow), ry = Math.max(1e-3, f[4] * bh / 2 * grow);
      const c = toScreen(lx, ly), R = Math.max(rx, ry) * k;
      if (R < 0.5 || c.x + R < 0 || c.y + R < 0 || c.x - R > W || c.y - R > H) continue;
      tc.save();
      setLayerTransform(tc);
      tc.beginPath();
      tc.ellipse(lx, ly, rx, ry, 0, 0, Math.PI * 2);
      tc.clip();
      tc.setTransform(1, 0, 0, 1, 0, 0);
      tc.globalAlpha = 1;
      tc.globalCompositeOperation = 'source-over';
      if (style === 'solid') {
        tc.fillStyle = '#121212';
        tc.fillRect(Math.floor(c.x - R), Math.floor(c.y - R), Math.ceil(2 * R) + 1, Math.ceil(2 * R) + 1);
      } else if (style === 'pixelate') {
        const n = Math.max(3, Math.round(14 - 10 * amount));
        const pix = env.scratch ? env.scratch('facePix') : env.createCanvas(W, H);
        const pc = pix.getContext('2d');
        pc.setTransform(1, 0, 0, 1, 0, 0); pc.filter = 'none'; pc.globalAlpha = 1; pc.globalCompositeOperation = 'source-over';
        pc.imageSmoothingEnabled = true;
        pc.clearRect(0, 0, n, n);
        pc.drawImage(src, c.x - R, c.y - R, 2 * R, 2 * R, 0, 0, n, n);
        tc.imageSmoothingEnabled = false;
        tc.drawImage(pix, 0, 0, n, n, c.x - R, c.y - R, 2 * R, 2 * R);
        tc.imageSmoothingEnabled = true;
      } else {
        const r = Math.max(1.5, 2 * R * (0.06 + 0.2 * amount));
        const m = Math.ceil(r * 2.5);
        const x0 = Math.max(0, Math.floor(c.x - R - m)), y0 = Math.max(0, Math.floor(c.y - R - m));
        const x1 = Math.min(W, Math.ceil(c.x + R + m)), y1 = Math.min(H, Math.ceil(c.y + R + m));
        if (x1 - x0 >= 1 && y1 - y0 >= 1) {
          tc.filter = `blur(${r.toFixed(2)}px)`;
          // duas passadas: a segunda cobre a borda semitransparente que o desfoque deixa perto da beira do quadro
          tc.drawImage(src, x0, y0, x1 - x0, y1 - y0, x0, y0, x1 - x0, y1 - y0);
          tc.drawImage(src, x0, y0, x1 - x0, y1 - y0, x0, y0, x1 - x0, y1 - y0);
          tc.filter = 'none';
        }
      }
      tc.restore();
    }
  }

  /* ---------- Faixa desfocada (clip.regionBlur): legenda que já vem gravada na imagem ---------- */

  /** Retângulos { x, y, w, h } em fração da mídia; só valem para a mídia em que foram medidos. */
  function blurRegionsOf(clip) {
    const rb = clip && clip.regionBlur;
    if (!rb || rb.enabled === false || !Array.isArray(rb.regions) || !rb.regions.length) return null;
    if (rb.mediaName && clip.mediaName && rb.mediaName !== clip.mediaName) return null;
    return rb.regions;
  }

  /**
   * Desfoca cada retângulo na camada isolada, junto com os rostos (depois da mídia, antes da cor). O raio acompanha a
   * altura da faixa na tela: nenhuma letra fica legível, em qualquer resolução. A fonte do desfoque estende as bordas da
   * imagem (como se a imagem continuasse), senão o desfoque fica transparente perto da beira do quadro e o texto vaza.
   * As bordas somem num degradê por fora da faixa, só nos lados que não encostam na beira da mídia.
   */
  function applyRegionBlur(tc, env, clip, regions, bw, bh, setLayerTransform, toScreen, k) {
    const amount = clamp(num(clip.regionBlur.amount, 70), 0, 100) / 100;
    const W = env.width, H = env.height;
    const box = ps => ({ x0: Math.min(...ps.map(p => p.x)), y0: Math.min(...ps.map(p => p.y)), x1: Math.max(...ps.map(p => p.x)), y1: Math.max(...ps.map(p => p.y)) });
    const corners = (x, y, w, h) => [toScreen(x, y), toScreen(x + w, y), toScreen(x, y + h), toScreen(x + w, y + h)];
    // onde há imagem de verdade: a mídia na tela, dentro do quadro (pixels inteiros, sem a beira serrilhada)
    const mb = box(corners(-bw / 2, -bh / 2, bw, bh));
    const C = { x0: Math.max(0, Math.ceil(mb.x0)), y0: Math.max(0, Math.ceil(mb.y0)), x1: Math.min(W, Math.floor(mb.x1)), y1: Math.min(H, Math.floor(mb.y1)) };
    if (C.x1 - C.x0 < 2 || C.y1 - C.y0 < 2) return;
    const tmp = env.scratch ? env.scratch('regionTmp') : env.createCanvas(W, H);
    const mc = tmp.getContext('2d');
    for (const r of regions) {
      const rx = num(r.x), ry = num(r.y), rw = num(r.w), rh = num(r.h);
      const lx = (rx - 0.5) * bw, ly = (ry - 0.5) * bh, lw = Math.max(1e-3, rw * bw), lh = Math.max(1e-3, rh * bh);
      // degradê por fora da faixa, nos lados que não encostam na beira da mídia
      const f = Math.min(0.3 * lh, 0.06 * bh);
      const ex0 = rx <= 0.01 ? lx : Math.max(-bw / 2, lx - f), ex1 = rx + rw >= 0.99 ? lx + lw : Math.min(bw / 2, lx + lw + f);
      const ey0 = ry <= 0.01 ? ly : Math.max(-bh / 2, ly - f), ey1 = ry + rh >= 0.99 ? ly + lh : Math.min(bh / 2, ly + lh + f);
      const rad = Math.max(1.5, lh * k * (0.1 + 0.3 * amount));
      const m = Math.ceil(rad * 2.5);
      const R = box(corners(ex0, ey0, ex1 - ex0, ey1 - ey0));
      const x0 = Math.max(C.x0, Math.floor(R.x0)), y0 = Math.max(C.y0, Math.floor(R.y0)), x1 = Math.min(C.x1, Math.ceil(R.x1)), y1 = Math.min(C.y1, Math.ceil(R.y1));
      if (x1 - x0 < 1 || y1 - y0 < 1) continue;
      // fonte com margem m: pixels reais onde há imagem; fora dela, a última linha/coluna esticada
      const px0 = x0 - m, py0 = y0 - m, PW = x1 - x0 + 2 * m, PH = y1 - y0 + 2 * m;
      const sx0 = Math.max(C.x0, px0), sy0 = Math.max(C.y0, py0), sx1 = Math.min(C.x1, px0 + PW), sy1 = Math.min(C.y1, py0 + PH);
      const pad = scratchCanvas(env, 'regionPad', PW, PH), pc = pad.getContext('2d');
      resetCtx(pc);
      pc.clearRect(0, 0, PW, PH);
      const ix = sx0 - px0, iy = sy0 - py0, iw = sx1 - sx0, ih = sy1 - sy0;
      pc.drawImage(tc.canvas, sx0, sy0, iw, ih, ix, iy, iw, ih);
      if (ix > 0) pc.drawImage(pad, ix, iy, 1, ih, 0, iy, ix, ih);
      if (ix + iw < PW) pc.drawImage(pad, ix + iw - 1, iy, 1, ih, ix + iw, iy, PW - ix - iw, ih);
      if (iy > 0) pc.drawImage(pad, 0, iy, PW, 1, 0, 0, PW, iy);
      if (iy + ih < PH) pc.drawImage(pad, 0, iy + ih - 1, PW, 1, 0, iy + ih, PW, PH - iy - ih);
      resetCtx(mc);
      mc.clearRect(x0, y0, x1 - x0, y1 - y0);
      mc.save();
      setLayerTransform(mc);
      mc.beginPath();
      mc.rect(ex0, ey0, ex1 - ex0, ey1 - ey0);
      mc.clip();
      mc.setTransform(1, 0, 0, 1, 0, 0);
      mc.filter = `blur(${rad.toFixed(2)}px)`;
      mc.drawImage(pad, px0, py0);
      mc.filter = 'none';
      setLayerTransform(mc);
      mc.globalCompositeOperation = 'destination-in';
      const ramp = (g, a, b, lo, hi) => {
        const span = b - a, s0 = (lo - a) / span, s1 = (hi - a) / span;
        g.addColorStop(0, s0 > 0.001 ? 'rgba(0,0,0,0)' : 'rgba(0,0,0,1)'); g.addColorStop(clamp(s0, 0, 1), 'rgba(0,0,0,1)');
        g.addColorStop(clamp(s1, 0, 1), 'rgba(0,0,0,1)'); g.addColorStop(1, s1 < 0.999 ? 'rgba(0,0,0,0)' : 'rgba(0,0,0,1)');
        return g;
      };
      mc.fillStyle = ramp(mc.createLinearGradient(0, ey0, 0, ey1), ey0, ey1, ly, ly + lh);
      mc.fillRect(ex0, ey0, ex1 - ex0, ey1 - ey0);
      mc.fillStyle = ramp(mc.createLinearGradient(ex0, 0, ex1, 0), ex0, ex1, lx, lx + lw);
      mc.fillRect(ex0, ey0, ex1 - ex0, ey1 - ey0);
      mc.restore();
      tc.save();
      resetCtx(tc);
      tc.drawImage(tmp, x0, y0, x1 - x0, y1 - y0, x0, y0, x1 - x0, y1 - y0);
      tc.restore();
    }
  }

  function paintLayer(ctx, env, vp, L, st, lt) {
    const { timeline, layer, clip, isText, isGraphic, frame, textLayout, bw, bh } = L;
    const { W, H, S, ox, oy } = vp;
    const sc = Math.max(0.001, st.scale * st.sm);
    const cx = W / 2 + st.x + st.dx;
    const cy = H / 2 + st.y + st.dy;
    const mask = clip.mask && clip.mask.enabled !== false && clip.mask.type ? clip.mask : null;
    const effectiveColor = evalClipColor(clip, lt);
    const evaluatedEffects = st.fx ? [...evalClipEffects(clip, lt), ...st.fx] : evalClipEffects(clip, lt);
    const hasColorGrade = needsColorGrade(clip, effectiveColor, env);
    const oxLib = opticalFx();
    const hasOptical = !env.bypassAllVisual && Boolean(oxLib && oxLib.hasOpticalEffects(evaluatedEffects));
    const legacy = legacyGrade(clip, lt, env);
    const temp = num(legacy.temperature) / 100;
    const vig = env.bypassAllVisual ? 0 : vignetteAmount(evaluatedEffects);
    // privacidade vale também no rascunho (bypassAllVisual): rosto desfocado nunca aparece nítido
    const faces = !isText && !isGraphic && frame ? faceBoxesAt(clip, sourceTime(clip, lt)) : null;
    const regions = !isText && !isGraphic && frame ? blurRegionsOf(clip) : null;
    // máscara de objeto: o matte (branco com alfa) vem como um pseudo-clipe; sem quadro pronto vale como máscara vazia
    const om = !isText && !isGraphic && frame && env.createCanvas ? objectMatteAt(clip, lt) : null;
    const omFrame = om && env.getFrame ? env.getFrame(om.clip, sourceTime(om.clip, lt), { ...layer, clip: om.clip }) : null;
    const iso = Boolean(mask || hasColorGrade || hasOptical || temp || vig || faces || regions || om) && env.createCanvas;
    const blend = clip.blendMode && clip.blendMode !== 'normal' ? clip.blendMode : 'source-over';

    let tc = ctx;
    let isoCanvas = null;
    if (iso) {
      isoCanvas = env.scratch ? env.scratch('iso') : env.createCanvas(env.width, env.height);
      tc = isoCanvas.getContext('2d', { willReadFrequently: true });
      tc.setTransform(1, 0, 0, 1, 0, 0);
      tc.globalAlpha = 1;
      tc.globalCompositeOperation = 'source-over';
      tc.filter = 'none';
      tc.clearRect(0, 0, env.width, env.height);
    }

    const setLayerTransform = c2 => {
      c2.setTransform(S, 0, 0, S, ox, oy);
      c2.translate(cx, cy);
      c2.rotate((st.rotation * Math.PI) / 180);
      c2.scale(sc, sc);
    };

    // a mídia do clipe (recorte, cantos, sombra, inclinação) em qualquer contexto já posicionado
    const paintMedia = dc => {
      const tr = clip.transform || {};
      const cl = clamp(num(tr.cropLeft), 0, 0.95);
      const cr = clamp(num(tr.cropRight), 0, 0.95 - cl);
      const ct = clamp(num(tr.cropTop), 0, 0.95);
      const cb = clamp(num(tr.cropBottom), 0, 0.95 - ct);
      const fw = frame.width;
      const fh = frame.height;
      dc.imageSmoothingEnabled = true;
      dc.imageSmoothingQuality = env.smoothing || 'high';
      const rx = -bw / 2 + cl * bw, ry = -bh / 2 + ct * bh, rw = bw * (1-cl-cr), rh = bh * (1-ct-cb);
      const deco = clip.video || {};
      const outline = () => { dc.beginPath(); dc.roundRect(rx, ry, rw, rh, Math.min(num(deco.radius) / sc, rw / 2, rh / 2)); };
      if (deco.shadow > 0) {
        // mesma sombra de sempre: mudar cor ou deslocamento aqui altera a exportação de todo projeto que já usa sombra
        dc.save(); dc.shadowColor = '#000000aa'; dc.shadowBlur = deco.shadow * S; dc.shadowOffsetY = 4 * S;
        outline(); dc.fillStyle = '#000000'; dc.fill(); dc.restore();
      }
      dc.save(); outline(); dc.clip();
      const tiltX = prop(clip, 'tiltX', lt), tiltY = prop(clip, 'tiltY', lt);
      if (Math.abs(tiltX) > 0.05 || Math.abs(tiltY) > 0.05) {
        drawTilted(dc, frame.image, cl * fw, ct * fh, Math.max(1, fw * (1 - cl - cr)), Math.max(1, fh * (1 - ct - cb)), -bw / 2 + cl * bw, -bh / 2 + ct * bh, bw * (1 - cl - cr), bh * (1 - ct - cb), tiltX, tiltY);
      } else if (frame.region) {
        // janela da mídia já recortada e escalada pelo decodificador; o recorte do clipe vem do outline acima
        const rg = frame.region, iw = frame.image.width, ih = frame.image.height;
        const kx = S * sc * bw * rg.w / iw, ky = S * sc * bh * rg.h / ih;
        if (Math.abs(st.rotation) < 0.01 && Math.abs(kx - 1) < 0.002 && Math.abs(ky - 1) < 0.002) {
          // 1:1 com a tela: cópia sem reamostrar; parada, cai no pixel inteiro (desloca < 0,5 px, fica nítida)
          let X = ox + S * cx + S * sc * (rg.x - 0.5) * bw, Y = oy + S * cy + S * sc * (rg.y - 0.5) * bh;
          if (frame.snap) { X = Math.round(X); Y = Math.round(Y); }
          dc.setTransform(1, 0, 0, 1, 0, 0);
          dc.imageSmoothingQuality = 'low';
          dc.drawImage(frame.image, X, Y);
        } else dc.drawImage(frame.image, 0, 0, iw, ih, (rg.x - 0.5) * bw, (rg.y - 0.5) * bh, rg.w * bw, rg.h * bh);
      } else dc.drawImage(
        frame.image,
        cl * fw, ct * fh, Math.max(1, fw * (1 - cl - cr)), Math.max(1, fh * (1 - ct - cb)),
        -bw / 2 + cl * bw, -bh / 2 + ct * bh, bw * (1 - cl - cr), bh * (1 - ct - cb)
      );
      dc.restore();
      if (deco.borderWidth > 0) { outline(); dc.strokeStyle = deco.borderColor || "#ffffff"; dc.lineWidth = deco.borderWidth / sc; dc.stroke(); }
    };

    // cortina da transição: no quadro inteiro; animação "revelar": na caixa da própria camada (com folga para sombra e contorno)
    const clipWipe = c2 => {
      if (!st.wipe) return;
      if (st.wipe.local) {
        setLayerTransform(c2);
        const lw = bw * 1.2, lh = bh * 1.6;
        c2.beginPath();
        c2.rect(-lw / 2, -lh / 2, lw * st.wipe.p, lh);
      } else {
        c2.setTransform(S, 0, 0, S, ox, oy);
        wipePath(c2, st.wipe, W, H);
      }
      c2.clip();
    };
    tc.save();
    clipWipe(tc);
    if (!iso) {
      tc.globalAlpha = st.alpha;
      tc.globalCompositeOperation = blend;
    }
    setLayerTransform(tc);
    tc.filter = filterString(S, st.blur + prop(clip, 'camera.blur', lt), legacy, evaluatedEffects, env);
    if (clip.type === 'motion') {
      tc.translate(-W / 2, -H / 2);
      const r = motionRender().render(tc, clip, lt, { W, H, env, pass: layer.motionPass || 'all', fps: num(timeline.settings?.fps, 30), backdrop: tc !== ctx ? ctx.canvas : null });
      if (r && r.pending && env.onPending) env.onPending(clip.id);
    } else if (isGraphic) {
      tc.translate(-W / 2, -H / 2);
      graphics().draw(tc, clip, lt, W, H, clip.component === 'audio-visualizer' ? { audio: track => audioSourcesAt(timeline, num(clip.start) + lt, track) }
        : clip.component === 'progress-bar' ? { progress: progressOf(timeline, num(clip.start) + lt) } : null);
    } else if (isText) {
      textLayout.shadowScale = S * sc;
      if (textLayout.kinetic) drawKinetic(tc, clip, textLayout, lt);
      else drawTextBlock(tc, clip, textLayout, lt);
    } else {
      paintMedia(tc);
    }
    tc.filter = 'none';
    tc.restore();

    if (iso) {
      const th = (st.rotation * Math.PI) / 180, cs = Math.cos(th), sn = Math.sin(th);
      const toScreen = (x, y) => ({ x: ox + S * (cx + sc * (x * cs - y * sn)), y: oy + S * (cy + sc * (x * sn + y * cs)) });
      if (faces) applyFaceBlur(tc, env, clip, faces, bw, bh, setLayerTransform, toScreen, S * sc);
      if (regions) applyRegionBlur(tc, env, clip, regions, bw, bh, setLayerTransform, toScreen, S * sc);
      if (hasColorGrade) {
        applyColorPass(tc, clip, effectiveColor, env, vp);
      }
      if (hasOptical) {
        applyOpticalFxPass(tc, timeline, { ...layer, localT: lt }, st, evaluatedEffects, env, vp);
      }
      if (temp) {
        tc.save();
        tc.setTransform(1, 0, 0, 1, 0, 0);
        tc.globalCompositeOperation = 'source-atop';
        tc.fillStyle = temp > 0 ? `rgba(255,140,0,${(Math.abs(temp) * 0.28).toFixed(3)})` : `rgba(0,110,255,${(Math.abs(temp) * 0.28).toFixed(3)})`;
        tc.fillRect(0, 0, env.width, env.height);
        tc.restore();
      }
      if (vig) {
        tc.save();
        setLayerTransform(tc);
        tc.globalCompositeOperation = 'source-atop';
        const rad = Math.hypot(bw, bh) / 2;
        const g = tc.createRadialGradient(0, 0, rad * (0.75 - vig * 0.45), 0, 0, rad);
        g.addColorStop(0, 'rgba(0,0,0,0)');
        g.addColorStop(1, `rgba(0,0,0,${(0.35 + vig * 0.6).toFixed(3)})`);
        tc.fillStyle = g;
        tc.fillRect(-bw / 2, -bh / 2, bw, bh);
        tc.restore();
      }
      if (om) {
        const oCanvas = env.scratch ? env.scratch('objMatte') : env.createCanvas(env.width, env.height);
        const oc = oCanvas.getContext('2d');
        oc.setTransform(1, 0, 0, 1, 0, 0);
        oc.filter = 'none';
        oc.globalAlpha = 1;
        oc.globalCompositeOperation = 'source-over';
        oc.clearRect(0, 0, env.width, env.height);
        if (omFrame) {
          oc.save();
          const soft = Math.max(0, num(om.mask.feather)) * S * sc;
          oc.filter = soft > 0.2 ? `blur(${soft.toFixed(2)}px)` : 'none';
          setLayerTransform(oc);
          oc.imageSmoothingEnabled = true;
          oc.imageSmoothingQuality = env.smoothing || 'high';
          oc.drawImage(omFrame.image, -bw / 2, -bh / 2, bw, bh);
          oc.restore();
          oc.filter = 'none';
        }
        const mode = om.mask.mode;
        tc.save();
        tc.setTransform(1, 0, 0, 1, 0, 0);
        tc.globalCompositeOperation = mode === 'isolate' || mode === 'object' ? 'destination-in' : 'destination-out';
        tc.drawImage(oCanvas, 0, 0);
        tc.restore();
        if (mode === 'object' || mode === 'background') {
          // efeitos e cor só de um lado: por baixo vai o clipe sem tratamento, por cima a parte tratada
          const bCanvas = env.scratch ? env.scratch('objBase') : env.createCanvas(env.width, env.height);
          const bc = bCanvas.getContext('2d');
          bc.setTransform(1, 0, 0, 1, 0, 0);
          bc.filter = 'none';
          bc.globalAlpha = 1;
          bc.globalCompositeOperation = 'source-over';
          bc.clearRect(0, 0, env.width, env.height);
          bc.save();
          clipWipe(bc);
          setLayerTransform(bc);
          paintMedia(bc);
          bc.restore();
          if (faces) applyFaceBlur(bc, env, clip, faces, bw, bh, setLayerTransform, toScreen, S * sc);
          if (regions) applyRegionBlur(bc, env, clip, regions, bw, bh, setLayerTransform, toScreen, S * sc);
          bc.setTransform(1, 0, 0, 1, 0, 0);
          bc.globalAlpha = 1;
          bc.globalCompositeOperation = 'source-over';
          bc.drawImage(isoCanvas, 0, 0);
          tc.save();
          tc.setTransform(1, 0, 0, 1, 0, 0);
          tc.globalCompositeOperation = 'source-over';
          tc.clearRect(0, 0, env.width, env.height);
          tc.drawImage(bCanvas, 0, 0);
          tc.restore();
        }
      }
      if (mask) {
        const mCanvas = env.scratch ? env.scratch('mask') : env.createCanvas(env.width, env.height);
        const mc = mCanvas.getContext('2d');
        mc.setTransform(1, 0, 0, 1, 0, 0);
        mc.filter = 'none';
        mc.globalCompositeOperation = 'source-over';
        mc.clearRect(0, 0, env.width, env.height);
        mc.save();
        const feather = Math.max(0, prop(clip, 'mask.feather', lt)) * S * sc;
        mc.filter = feather > 0.2 ? `blur(${feather.toFixed(2)}px)` : 'none';
        setLayerTransform(mc);
        maskPath(mc, mask, clip, lt, bw, bh);
        mc.fillStyle = '#fff';
        mc.fill();
        mc.restore();
        mc.filter = 'none';
        tc.save();
        tc.setTransform(1, 0, 0, 1, 0, 0);
        tc.globalCompositeOperation = mask.invert ? 'destination-out' : 'destination-in';
        tc.drawImage(mCanvas, 0, 0);
        tc.restore();
      }
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = st.alpha;
      ctx.globalCompositeOperation = blend;
      ctx.drawImage(isoCanvas, 0, 0);
      ctx.restore();
    }
  }

  /**
   * Desenha o instante t da timeline em ctx. Retorna as caixas (em coordenadas do projeto)
   * de cada camada visível, usadas pelo player para seleção e alças de transformação.
   */
  function renderFrame(ctx, timeline, t, env) {
    const vp = viewport(timeline, env);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.filter = 'none';
    if (env.transparent) ctx.clearRect(0, 0, env.width, env.height); // exportação com alfa: sem fundo nem tarja
    else {
      ctx.fillStyle = env.letterboxColor || '#000000';
      ctx.fillRect(0, 0, env.width, env.height);
      ctx.fillStyle = timeline.settings.backgroundColor || '#000000';
      ctx.fillRect(vp.ox, vp.oy, vp.W * vp.S, vp.H * vp.S);
    }
    ctx.save();
    ctx.beginPath();
    ctx.rect(vp.ox, vp.oy, vp.W * vp.S, vp.H * vp.S);
    ctx.clip();
    const boxes = [];
    for (const layer of collectLayers(timeline, t)) {
      const b = drawLayer(ctx, timeline, layer, env, vp);
      if (b && !b.tail) boxes.push(b);
    }
    if (env.compareSplitClipId && Number.isFinite(env.compareSplitX)) {
      const sx = vp.ox + vp.W * vp.S * clamp(env.compareSplitX, 0, 1);
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      ctx.fillRect(Math.round(sx) - 1, vp.oy, 2, vp.H * vp.S);
      ctx.restore();
    }
    ctx.restore();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    return boxes;
  }

  /**
   * Cadeia de tratamento de voz (clip.audio.voice) como lista neutra de estágios. É a ÚNICA fonte
   * dos parâmetros: a exportação traduz para filtros FFmpeg (voice-processing.filters) e o preview
   * para nós WebAudio (player.js), então os dois ouvem a mesma cadeia. Os limites são os mesmos
   * da normalização persistida.
   */
  function voiceChain(v) {
    if (!v || typeof v !== 'object' || v.enabled === false) return [];
    const fin = (x, d) => (Number.isFinite(+x) ? +x : d);
    const r1 = x => Math.round(x * 10) / 10;
    const p = {
      hpf: Math.round(clamp(fin(v.hpf, 80), 60, 140)),
      denoise: Math.round(clamp(fin(v.denoise, 0), 0, 1) * 100) / 100,
      noiseFloorDb: r1(clamp(fin(v.noiseFloorDb ?? v.denoiseFloorDb, -50), -80, -20)),
      mudFreq: Math.round(clamp(fin(v.mudFreq, 300), 150, 600)), mudGain: r1(clamp(fin(v.mudGain, 0), -8, 0)),
      deess: Math.round(clamp(fin(v.deess, 0.3), 0, 0.95) * 100) / 100, deessFreq: Math.round(clamp(fin(v.deessFreq, 0.4), 0, 1) * 100) / 100,
      ratio: r1(clamp(fin(v.ratio, 2.5), 1, 6)), thresholdDb: r1(clamp(fin(v.thresholdDb, -24), -50, 0)),
      attackMs: Math.round(clamp(fin(v.attackMs, 10), 1, 100)), releaseMs: Math.round(clamp(fin(v.releaseMs, 140), 20, 1000)),
      presenceFreq: Math.round(clamp(fin(v.presenceFreq, 3500), 2000, 6000)), presenceGain: r1(clamp(fin(v.presenceGain, 0), -6, 6)),
      airGain: r1(clamp(fin(v.airGain, 0), 0, 4)), makeupDb: r1(clamp(fin(v.makeupDb, 0), -12, 12))
    };
    const out = [{ type: 'highpass', freq: p.hpf, poles: 2 }, { type: 'highpass', freq: p.hpf, poles: 2 }];
    // Redução conservadora de ruído (afftdn): após o passa-altas e antes do compressor
    if (p.denoise > 0.01) {
      out.push({ type: 'denoise', amount: p.denoise, nrDb: r1(clamp(p.denoise * 24, 0.5, 24)), noiseFloorDb: p.noiseFloorDb });
    }
    if (p.mudGain < -0.05) out.push({ type: 'peaking', freq: p.mudFreq, q: 1.1, gainDb: p.mudGain });
    if (p.ratio > 1.01) out.push({ type: 'compressor', thresholdDb: p.thresholdDb, ratio: p.ratio, attackMs: p.attackMs, releaseMs: p.releaseMs, knee: 4 });
    // previewShelfDb: efeito médio do de-esser medido na análise da voz (o preview não tem de-esser dinâmico)
    if (p.deess > 0.01) out.push({ type: 'deesser', intensity: p.deess, freq: p.deessFreq, previewShelfDb: Number.isFinite(+v.previewShelfDb) ? r1(clamp(+v.previewShelfDb, -12, 0)) : r1(-4 * p.deess) });
    if (Math.abs(p.presenceGain) > 0.05) out.push({ type: 'peaking', freq: p.presenceFreq, q: 1.0, gainDb: p.presenceGain });
    if (p.airGain > 0.05) out.push({ type: 'highshelf', freq: 10000, gainDb: p.airGain });
    if (Math.abs(p.makeupDb) > 0.05) out.push({ type: 'gain', gainDb: p.makeupDb });
    return out;
  }

  /**
   * EQ de timbre do clipe (clip.audio.match, feito por audio-match.js): sinos estáticos depois do tratamento de voz.
   * Mesmos estágios no preview (WebAudio) e na exportação (FFmpeg equalizer).
   */
  function matchChain(m) {
    if (!m || typeof m !== 'object' || !Array.isArray(m.bands)) return [];
    const out = [];
    for (const b of m.bands.slice(0, 16)) {
      const freq = Math.round(clamp(+b?.freq || 0, 40, 16000)), gainDb = Math.round(clamp(+b?.gainDb || 0, -12, 12) * 10) / 10;
      const q = Math.round(clamp(Number.isFinite(+b?.q) ? +b.q : 1.5, 0.4, 4) * 100) / 100;
      if (Math.abs(gainDb) >= 0.1) out.push({ type: 'peaking', freq, q, gainDb });
    }
    return out;
  }

  /**
   * Especificação canônica de ducking (broadband | dynamic-eq | hybrid), compartilhada entre
   * a exportação (frame-exporter.js) e o preview em tempo real (player.js / audio-chain.js).
   */
  function duckingSpec(duck = {}) {
    const fin = (x, d) => (Number.isFinite(+x) ? +x : d);
    const mode = ['broadband', 'dynamic-eq', 'hybrid'].includes(duck?.mode) ? duck.mode : 'broadband';
    const enabled = Boolean(duck?.enabled);
    const thresholdDb = clamp(fin(duck?.thresholdDb, -24), -60, -1);
    const rawRed = duck?.reductionDb !== undefined ? -Math.abs(fin(duck.reductionDb, 15)) : (mode === 'hybrid' ? -5 : -15);
    const reductionDb = -clamp(Math.abs(rawRed), 0, 40);
    const rawMin = duck?.minGainDb !== undefined ? -Math.abs(fin(duck.minGainDb, Math.abs(reductionDb))) : reductionDb;
    const minGainDb = -clamp(Math.abs(rawMin), 0, 60);
    const attackMs = clamp(fin(duck?.attackMs, 80), 0.1, 2000);
    const releaseMs = clamp(fin(duck?.releaseMs, 350), 20, 9000);
    const carveFreqHz = Math.round(clamp(fin(duck?.carveFreqHz, 1200), 300, 4000));
    const carveQ = Math.round(clamp(fin(duck?.carveQ, 1.4), 0.4, 6) * 100) / 100;
    const carveDb = -clamp(Math.abs(fin(duck?.carveDb, -9)), 0, 24);
    const broadbandEnabled = mode === 'broadband' || mode === 'hybrid';
    const carveEnabled = mode === 'dynamic-eq' || mode === 'hybrid';
    const broadbandRatio = Math.max(2, Math.min(20, Math.abs(reductionDb || -15) / 1.5));
    const broadbandFloor = broadbandEnabled ? Math.pow(10, minGainDb / 20) : 1;
    const carveRatio = 20;
    const carveStages = 2;
    const carveFloor = carveEnabled ? Math.pow(10, carveDb / 20) : 1;
    return {
      enabled,
      mode,
      voiceTrackId: duck?.voiceTrackId || 'a1',
      musicTrackId: duck?.musicTrackId || 'a2',
      thresholdDb,
      reductionDb,
      minGainDb,
      attackMs,
      releaseMs,
      carveFreqHz,
      carveQ,
      carveDb,
      broadbandEnabled,
      carveEnabled,
      broadbandRatio,
      broadbandFloor,
      carveRatio,
      carveStages,
      carveFloor
    };
  }

  /** Proteção do master na exportação (alimiter), também usada pelo monitor do preview. */
  function masterLimiter(settings = {}) {
    if (settings.clippingProtection === false) return null;
    if (settings.audioNormalize) {
      const tp = Number.isFinite(Number(settings.truePeakMax)) ? Number(settings.truePeakMax) : -1.5;
      return { ceiling: Math.min(0.95, Math.pow(10, (tp - 0.3) / 20)), attackMs: 5, releaseMs: 50 };
    }
    return { ceiling: 0.98, attackMs: 5, releaseMs: 50 };
  }

  return {
    VISUAL_TRACK_TYPES, TRANSITIONS, transitionPose, transitionOverlay, wipePath, OVERLAP_TRANSITIONS, TRANSITION_TYPES, ANIMATIONS, LOOP_ANIMATIONS, LOOP_ANIMATION_TYPES, ANIMATION_TYPES, TEXT_UNIT_ANIMS, KINETIC_MODES, SCREEN_STUDIO_PRESETS, graphics, colorPipeline, opticalFx, BLEND_MODES, KEYFRAME_PROPS, EFFECT_TYPES, TEXT_PRESETS, CAPTION_PRESETS,
    isAnimatableProp, keyframeBounds,
    clamp, interpolateKeyframes, baseValue, prop, position, motion, speedAt, instantSpeed, sourceOffset, sourceTime, sourceSpan,
    productionDuration, cutRanges, audioBus, localTimeForSource, collectLayers, collectDecodeLayers, hasDepth, collectAudible, audioSourcesAt, audioGain, evalState, layoutText, layoutClipText, viewport, mediaBox, renderFrame,
    voiceChain, matchChain, duckingSpec, masterLimiter, faceBoxesAt, FACE_STYLES, blurRegionsOf, objectMaskOf, objectMatteClip, objectMatteAt, OBJECT_MASK_MODES, compoundTimeline, allClips
  };
});
