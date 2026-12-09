// Atalhos de teclado configuráveis (salvos no navegador).
import { state, h, undo, redo, select, setPlayhead } from './store.js';
import { openModal, closeMenu } from './ui.js';
import * as A from './actions.js';
import { togglePlay, stepFrame, shuttle, pause } from './player.js';
import { zoomBy, zoomFit, deleteActiveKeyframe } from './timeline.js';
import { toggleMixer } from './mixer.js';
import { emit, hasPending, whenIdle } from './store.js';
import { markIn, markOut, clearMarks, copyForAgent } from './agent-focus.js';
import { snapToBeat } from './beats.js';
import { cutToAngle } from './multicam.js';
import { openFind } from './find-replace.js';

const ACTIONS = {
  play: ['Reproduzir / pausar', 'Space', togglePlay],
  shuttleBack: ['Tocar para trás (de novo acelera; com K segurado, um quadro)', 'J', () => (kHeld ? stepFrame(-1) : shuttle(-1))],
  shuttleStop: ['Pausar (J/K/L)', 'K', pause],
  shuttleFwd: ['Tocar para frente (de novo acelera; com K segurado, um quadro)', 'L', () => (kHeld ? stepFrame(1) : shuttle(1))],
  insertMedia: ['Inserir a mídia escolhida no playhead (empurra o resto)', ',', () => A.placeMedia(null, 'insert')],
  overwriteMedia: ['Sobrescrever com a mídia escolhida no playhead', '.', () => A.placeMedia(null, 'overwrite')],
  split: ['Dividir no playhead', 'Ctrl+B', A.splitAtPlayhead],
  delete: ['Excluir', 'Delete', () => { if (!deleteActiveKeyframe()) A.deleteSelected(false); }],
  ripple: ['Excluir e fechar espaço', 'Shift+Delete', () => A.deleteSelected(true)],
  undo: ['Desfazer', 'Ctrl+Z', undo],
  redo: ['Refazer', 'Ctrl+Shift+Z', redo],
  copy: ['Copiar', 'Ctrl+C', A.copySelected],
  cut: ['Recortar', 'Ctrl+X', A.cutSelected],
  paste: ['Colar', 'Ctrl+V', A.paste],
  duplicate: ['Duplicar', 'Ctrl+D', A.duplicateSelected],
  selectAll: ['Selecionar tudo', 'Ctrl+A', A.selectAll],
  group: ['Agrupar', 'Ctrl+G', A.groupSelected],
  ungroup: ['Desagrupar', 'Ctrl+Shift+G', A.ungroupSelected],
  compound: ['Criar clipe composto (ou desfazer, com um composto selecionado)', 'Ctrl+Alt+G', A.toggleCompound],
  copyProps: ['Copiar propriedades', 'Ctrl+Alt+C', A.copyProps],
  pasteProps: ['Colar propriedades', 'Ctrl+Alt+V', A.pasteProps],
  presets: ['Presets de clipe (aplicar ou salvar o visual)', 'Ctrl+Alt+P', () => A.openPresets()],
  trimStart: ['Aparar início até o playhead (fecha o espaço)', 'Q', () => A.trimToPlayhead('left')],
  trimEnd: ['Aparar fim até o playhead (fecha o espaço)', 'W', () => A.trimToPlayhead('right')],
  toolSelect: ['Ferramenta: seleção', 'V', () => A.setTool('select')],
  toolRoll: ['Ferramenta: rolar o corte entre dois clipes', 'R', () => A.setTool('roll')],
  toolSlip: ['Ferramenta: slip (troca o trecho dentro do clipe)', 'Y', () => A.setTool('slip')],
  toolSlide: ['Ferramenta: slide (anda o clipe entre os vizinhos)', 'U', () => A.setTool('slide')],
  magnet: ['Faixa principal magnética', 'Shift+N', () => A.toggleMagnet()],
  nudgeBack: ['Empurrar clipe 1 quadro para a esquerda', 'Alt+ArrowLeft', () => A.nudgeSelected(-1)],
  nudgeFwd: ['Empurrar clipe 1 quadro para a direita', 'Alt+ArrowRight', () => A.nudgeSelected(1)],
  nudgeBack5: ['Empurrar clipe 5 quadros para a esquerda', 'Shift+Alt+ArrowLeft', () => A.nudgeSelected(-5)],
  nudgeFwd5: ['Empurrar clipe 5 quadros para a direita', 'Shift+Alt+ArrowRight', () => A.nudgeSelected(5)],
  keyframe: ['Adicionar keyframes no playhead', 'Shift+K', A.addKeyframesAtPlayhead],
  marker: ['Adicionar marcador', 'M', A.addMarker],
  find: ['Localizar e substituir em legendas e textos', 'Ctrl+F', openFind],
  mixer: ['Abrir ou fechar o mixer', 'Shift+M', () => toggleMixer()],
  markIn: ['Marcar entrada do trecho', 'I', markIn],
  markOut: ['Marcar saída do trecho', 'O', markOut],
  clearMarks: ['Limpar trecho marcado', 'Ctrl+Shift+X', clearMarks],
  copyForAgent: ['Copiar para o agente (trecho, clipes ou ponto)', 'Ctrl+Shift+C', () => copyForAgent()],
  beatSnap: ['Encaixar seleção na batida', 'Shift+B', () => snapToBeat(true)],
  snap: ['Alternar snapping', 'N', () => { state.snap = !state.snap; emit('timeline'); }],
  frameBack: ['Quadro anterior', 'ArrowLeft', () => stepFrame(-1)],
  frameFwd: ['Próximo quadro', 'ArrowRight', () => stepFrame(1)],
  secBack: ['Voltar 1 segundo', 'Shift+ArrowLeft', () => setPlayhead(state.playhead - 1)],
  secFwd: ['Avançar 1 segundo', 'Shift+ArrowRight', () => setPlayhead(state.playhead + 1)],
  prevEdit: ['Corte anterior', 'ArrowUp', () => A.jumpEdit(-1)],
  nextEdit: ['Próximo corte', 'ArrowDown', () => A.jumpEdit(1)],
  home: ['Ir para o início', 'Home', () => setPlayhead(0)],
  end: ['Ir para o fim', 'End', () => setPlayhead(state.timeline.duration)],
  zoomIn: ['Aumentar zoom', '=', () => zoomBy(1.3)],
  zoomOut: ['Reduzir zoom', '-', () => zoomBy(1 / 1.3)],
  zoomFit: ['Ajustar timeline à janela', 'Shift+Z', zoomFit],
  full: ['Visualização ampliada', 'F', () => emit('toggle-full')],
  freeze: ['Congelar quadro', 'Shift+F', A.freezeFrame],
  text: ['Adicionar texto', 'T', () => A.addText('minimal')],
  deselect: ['Limpar seleção (e volta à ferramenta de seleção)', 'Escape', () => { select([]); if (state.tlTool !== 'select') A.setTool('select'); }]
};

const KEY = 'cs-editor-shortcuts';
let custom = {};
try { custom = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch {}
const binding = id => custom[id] || ACTIONS[id][1];

function combo(ev) {
  let key = ev.key;
  if (['Control', 'Shift', 'Alt', 'Meta'].includes(key)) return null;
  if (key === ' ') key = 'Space';
  else if (key === '+') key = '=';
  else if (key.length === 1) key = key.toUpperCase();
  return `${ev.ctrlKey || ev.metaKey ? 'Ctrl+' : ''}${ev.shiftKey ? 'Shift+' : ''}${ev.altKey ? 'Alt+' : ''}${key}`;
}

let recording = null;
let kHeld = false; // K segurado + J/L anda um quadro (como nos editores profissionais)

export function initShortcuts() {
  window.addEventListener('keyup', ev => { if (ev.key === 'k' || ev.key === 'K') kHeld = false; });
  window.addEventListener('blur', () => { kHeld = false; });
  window.addEventListener('keydown', ev => {
    if (!state.timeline || recording) return;
    const t = ev.target;
    const typing = t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || (t.tagName === 'INPUT' && !['range', 'checkbox', 'color'].includes(t.type)) || t.isContentEditable;
    if (typing) { if (ev.key === 'Escape') t.blur(); return; }
    // controles que usam as setas/Home/End (slider, separador de painéis, abas, campo de scrub) ficam com a tecla
    if (/^(Arrow|Home$|End$|Page)/.test(ev.key) && t.closest?.('input[type=range], [role=slider], [role=separator], [role=tab], [role=menuitem]')) return;
    // Modais legados (.shade) e React ([data-cs-modal]) suspendem os atalhos globais.
    if (document.querySelector('.shade, [data-cs-modal]')) return;
    // Popovers React (editor de curva etc.) tratam as próprias teclas: Esc fecha o popover, não limpa a seleção.
    if (t.closest?.('.cs-popover, [data-radix-popper-content-wrapper]')) return;
    const c = combo(ev);
    if (!c) return;
    if (c === 'K') { if (ev.repeat) { ev.preventDefault(); return; } kHeld = true; }
    if (ev.repeat && c === 'Space') { ev.preventDefault(); return; }
    // multicam: 1 a 9 cortam para a câmera (só com o playhead num trecho de multicam)
    if (/^[1-9]$/.test(c) && !ev.repeat && cutToAngle(Number(c))) { ev.preventDefault(); return; }
    const id = Object.keys(ACTIONS).find(k => binding(k) === c);
    if (!id) return;
    ev.preventDefault();
    closeMenu();
    if (t.tagName === 'INPUT' || t.tagName === 'BUTTON') t.blur();
    if (hasPending()) whenIdle().then(() => ACTIONS[id][2]()); else ACTIONS[id][2]();
  });
}

export function openShortcuts() {
  const grid = h('div', { class: 'keys' });
  const draw = (focusId = null) => {
    grid.replaceChildren(...Object.entries(ACTIONS).flatMap(([id, [label]]) => {
      const btn = h('button', { 'data-action': id, 'aria-label': `${label}: ${binding(id) || 'sem atalho'} — pressione Enter para redefinir`, title: 'Clique e pressione a nova combinação', onclick: () => {
        btn.classList.add('rec'); btn.textContent = 'Pressione…';
        recording = ev => {
          ev.preventDefault(); ev.stopPropagation();
          if (ev.key === 'Escape') { recording = null; window.removeEventListener('keydown', onKey, true); return draw(id); }
          const c = combo(ev);
          if (!c) return;
          for (const other of Object.keys(ACTIONS)) if (other !== id && binding(other) === c) custom[other] = '';
          custom[id] = c;
          try { localStorage.setItem(KEY, JSON.stringify(custom)); } catch {}
          recording = null;
          window.removeEventListener('keydown', onKey, true);
          draw(id);
        };
        const onKey = ev => recording?.(ev);
        window.addEventListener('keydown', onKey, true);
      } }, binding(id) || '—');
      return [h('span', {}, label), btn];
    }));
    // o redesenho recria os botões: devolve o foco ao atalho editado (senão ele cai fora do modal)
    if (focusId) grid.querySelector(`[data-action="${focusId}"]`)?.focus();
  };
  draw();
  const m = openModal({
    title: 'Atalhos de teclado', body: [h('div', { class: 'note', style: { margin: 0 } }, 'Clique em um atalho para redefinir. Ctrl+roda do mouse dá zoom na timeline; Alt desativa o snapping durante o arraste; Alt+clique no clipe selecionado (ou Shift+K) cria keyframes; no envelope de volume, Ctrl+clique cria um ponto.'), grid],
    footer: [h('button', { class: 'btn', onclick: () => { custom = {}; try { localStorage.removeItem(KEY); } catch {} draw(); } }, 'Restaurar padrão'), h('button', { class: 'btn primary', onclick: () => m.close() }, 'Concluir')],
    onClose: () => { recording = null; }
  });
}
