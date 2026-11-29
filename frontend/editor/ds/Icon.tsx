// Ícones: reaproveita o conjunto linear do editor (icons.js + ícones desktop do store), garantindo
// a mesma família visual nos painéis legados e React.
import { memo } from 'react';
import { icon as legacyIcon } from 'legacy:icons';
import { desktopIcon } from 'legacy:store';

const DESKTOP = new Set(['settings', 'folder', 'link', 'refresh', 'check', 'warn', 'cpu', 'terminal', 'sparkles', 'external', 'harddrive', 'copy', 'pin', 'history', 'package', 'shield', 'clock', 'search']);

// Ícones extras do design system (mesmo grid 24×24, traço 1.7)
const EXTRA: Record<string, string> = {
  activity: '<path d="M3 12h4l2.5-6 5 12 2.5-6h4"/>',
  grid: '<rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1"/><circle cx="4.5" cy="12" r="1"/><circle cx="4.5" cy="18" r="1"/>',
  sort: '<path d="M7 4v16M3.5 16.5L7 20l3.5-3.5M14 6h7M14 12h5M14 18h3"/>',
  dot: '<circle cx="12" cy="12" r="3"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5h.01"/>',
  alert: '<circle cx="12" cy="12" r="9"/><path d="M12 7v6M12 16.5h.01"/>',
  chevron: '<path d="M9 6l6 6-6 6"/>',
  insert: '<path d="M12 3v8M8.5 7.5L12 11l3.5-3.5"/><path d="M3 15h5v5H3M21 15h-5v5h5"/>',
  overwrite: '<path d="M12 3v6M8.5 5.5L12 9l3.5-3.5"/><rect x="6" y="12" width="12" height="8" rx="1.5"/>',
  upload: '<path d="M12 16V4M7 9l5-5 5 5"/><path d="M4 15v4a2 2 0 002 2h12a2 2 0 002-2v-4"/>',
  'sidebar-left': '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M9.5 4.5v15"/>',
  'sidebar-right': '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M14.5 4.5v15"/>',
  sliders: '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
  'star-fill': '<path fill="currentColor" d="M12 4l2.4 5 5.6.8-4 3.9.9 5.5-4.9-2.6-4.9 2.6.9-5.5-4-3.9 5.6-.8z"/>',
  globe: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.4 2.3 3.6 5.1 3.6 8.5s-1.2 6.2-3.6 8.5c-2.4-2.3-3.6-5.1-3.6-8.5s1.2-6.2 3.6-8.5z"/>',
  'folder-plus': '<path d="M3.5 7.5a2 2 0 012-2h4l2 2h7a2 2 0 012 2v8a2 2 0 01-2 2h-13a2 2 0 01-2-2z"/><path d="M12 11v5M9.5 13.5h5"/>'
};

export const Icon = memo(function Icon({ name, size = 16, className }: { name: string; size?: number; className?: string }) {
  const html = EXTRA[name]
    ? `<svg class="ic" viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true">${EXTRA[name]}</svg>`
    : DESKTOP.has(name) ? desktopIcon(name, size) : legacyIcon(name, size);
  return <span className={`cs-icon${className ? ` ${className}` : ''}`} style={{ width: size, height: size }} aria-hidden="true" dangerouslySetInnerHTML={{ __html: html }} />;
});
