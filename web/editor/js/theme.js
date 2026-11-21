// Temas da identidade Phanes. "Aether" é a identidade completa (prancha do ovo órfico ao fundo, brilho e grão);
// "Nyx" mantém a mesma estrutura e tipografia, sem arte nem brilho, para quem prefere a tela sóbria.
// O tema vale para a casa do programa e o editor; a área de vídeo (preview e timeline) nunca recebe arte nem tinta.
// index.html aplica o tema salvo antes da primeira pintura; este módulo troca e lembra a escolha.

export const THEMES = [
  { id: 'aether', label: 'Aether', hint: 'Identidade completa: a prancha do ovo órfico, o brilho e o grão' },
  { id: 'nyx', label: 'Nyx', hint: 'Sóbrio: mesma estrutura, sem arte de fundo nem brilho' }
];
const KEY = 'ph.theme';

export function currentTheme() {
  const id = document.documentElement.dataset.phTheme;
  return THEMES.some(t => t.id === id) ? id : 'aether';
}

export function setTheme(id) {
  const next = THEMES.some(t => t.id === id) ? id : 'aether';
  document.documentElement.dataset.phTheme = next;
  try { localStorage.setItem(KEY, next); } catch { /* armazenamento bloqueado: vale só nesta sessão */ }
  window.dispatchEvent(new CustomEvent('ph-theme', { detail: next }));
  return next;
}

export function cycleTheme() {
  const i = THEMES.findIndex(t => t.id === currentTheme());
  return setTheme(THEMES[(i + 1) % THEMES.length].id);
}

export const themeOf = id => THEMES.find(t => t.id === id) || THEMES[0];
