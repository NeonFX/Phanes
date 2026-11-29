// Recursos opcionais (modelos grandes que a pessoa instala e remove): estado compartilhado, confirmação
// de download e "instale e continue" — o botão do recurso pede a instalação e, ao terminar, faz o que a
// pessoa tinha pedido. A lista completa fica em Motores › Recursos opcionais.
import { api, toast, fmtBytes, cleanUiErrorMessage } from './store.js';
import { openConfirmModal } from './home.js';

let cache = null, timer = null, loading = null;
const subs = new Set();
const pending = new Map(); // id → ação a retomar quando a instalação terminar
const fail = err => toast(cleanUiErrorMessage(err), true);

export const addonList = () => cache?.addons || [];
export const addonState = id => addonList().find(a => a.id === id) || null;
export const addonReady = id => Boolean(addonState(id)?.installed);
export function onAddons(fn) { subs.add(fn); return () => subs.delete(fn); }

function emit() { for (const fn of subs) { try { fn(cache); } catch {} } }

export async function loadAddons() {
  if (loading) return loading;
  loading = (async () => {
    const before = new Map(addonList().map(a => [a.id, a.state]));
    try { cache = await api('/addons'); } finally { loading = null; }
    for (const a of addonList()) {
      const was = before.get(a.id);
      // pronto com ação esperando: roda mesmo sem ter visto "installing" (recurso pequeno ou do cache termina
      // antes da primeira consulta e o estado pula direto de ausente para pronto)
      if (a.state === 'ready' && (was === 'installing' || pending.has(a.id))) {
        if (was !== 'ready') toast(a.label + ' instalado');
        const then = pending.get(a.id); pending.delete(a.id);
        if (then) { try { await then(); } catch (err) { fail(err); } }
      } else if (was === 'installing' && a.state !== 'installing') {
        pending.delete(a.id);
        if (a.state === 'failed') toast('A instalação de ' + a.label + ' não terminou: ' + (a.error?.message || 'tente de novo.'), true);
      }
    }
    emit();
    clearTimeout(timer);
    if (addonList().some(a => a.state === 'installing')) timer = setTimeout(() => loadAddons().catch(() => {}), 700);
    return cache;
  })();
  return loading;
}

const hosts = a => [...new Set((a.sources || []).map(s => s.host))].join(', ');

/** Confirma e inicia a instalação; `then` roda quando terminar. */
export function askInstall(id, then) {
  const a = addonState(id);
  if (!a) return;
  openConfirmModal({
    title: 'Instalar ' + a.label + '?',
    message: 'Download de ' + fmtBytes(a.bytes) + '. Roda só neste computador e pode ser removido em Motores.',
    detail: 'Origem: ' + hosts(a) + ' · Licença: ' + a.license,
    confirmLabel: 'Baixar e instalar',
    onConfirm: async () => {
      if (then) pending.set(id, then);
      await api('/addons/' + id + '/install', { json: {} });
      await loadAddons();
    }
  });
}

/** Roda `then` se o recurso estiver pronto; senão oferece instalar e roda ao terminar. */
export async function ensureAddon(id, then) {
  try { if (!cache) await loadAddons(); } catch (err) { return fail(err); }
  const a = addonState(id);
  if (!a) return fail(new Error('Recurso indisponível nesta versão.'));
  if (a.installed) return then?.();
  if (a.state === 'installing') { if (then) pending.set(id, then); return toast('Instalando ' + a.label + '…'); }
  askInstall(id, then);
}

export async function cancelInstall(id) {
  pending.delete(id);
  try { await api('/addons/' + id + '/cancel', { json: {} }); } catch (err) { fail(err); }
  await loadAddons().catch(() => {});
}

export function askRemove(id) {
  const a = addonState(id);
  if (!a) return;
  openConfirmModal({
    title: 'Remover ' + a.label + '?',
    message: 'Libera ' + fmtBytes(a.diskBytes || a.bytes) + '. O que você já fez com ele fica nos projetos; dá para instalar de novo depois.',
    danger: true, confirmLabel: 'Remover',
    onConfirm: async () => { await api('/addons/' + id, { method: 'DELETE' }); toast(a.label + ' removido'); await loadAddons(); }
  });
}

/** Texto curto de progresso ("Baixando · 42%") ou null. */
export function addonProgress(a) {
  if (a?.state !== 'installing' || !a.progress) return null;
  const pct = a.progress.total ? Math.min(100, (a.progress.bytes / a.progress.total) * 100) : 0;
  return { pct, label: 'Baixando · ' + pct.toFixed(0) + '%' };
}
