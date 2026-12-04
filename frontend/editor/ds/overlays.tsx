// Sobreposições: modal, confirmação, menu de contexto, popover e toasts.
// Baseadas em Radix (foco preso, Esc, leitores de tela). Todas marcam `data-cs-modal` quando bloqueiam,
// para que os atalhos globais do editor legado (shortcuts.js) fiquem suspensos — mesmo contrato do `.shade`.
import { useState, useSyncExternalStore, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import * as Dialog from '@radix-ui/react-dialog';
import * as CM from '@radix-ui/react-context-menu';
import * as Pop from '@radix-ui/react-popover';
import { Button, IconButton, TooltipProvider } from './components';
import { Icon } from './Icon';

/* ---------- Modal ---------- */
export function Modal({ open, onOpenChange, title, description, children, footer, width = 520 }: {
  open: boolean; onOpenChange: (o: boolean) => void; title: string; description?: ReactNode; children?: ReactNode; footer?: ReactNode; width?: number;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="cs-scrim" data-cs-modal="" />
        {/* O foco de abertura fica no próprio modal: no botão Fechar ele abria a dica "Fechar",
            e o primeiro Esc só fechava a dica, não o modal. */}
        <Dialog.Content className="cs-modal" style={{ width: `min(${width}px, 94vw)` }} data-cs-modal="" tabIndex={-1}
          onOpenAutoFocus={e => { e.preventDefault(); (e.currentTarget as HTMLElement).focus(); }}
          aria-describedby={description ? undefined : undefined}>
          <header className="cs-modal__head">
            <Dialog.Title className="cs-modal__title">{title}</Dialog.Title>
            <Dialog.Close asChild><IconButton icon="x" label="Fechar" size="sm" /></Dialog.Close>
          </header>
          <div className="cs-modal__body">
            {description && <Dialog.Description className="cs-modal__desc">{description}</Dialog.Description>}
            {children}
          </div>
          {footer && <footer className="cs-modal__foot">{footer}</footer>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Confirmação imperativa (substitui `window.confirm`). Resolve true/false. */
export function confirmDialog({ title, message, confirmLabel = 'Confirmar', tone = 'primary' }: {
  title: string; message: ReactNode; confirmLabel?: string; tone?: 'primary' | 'danger';
}): Promise<boolean> {
  return new Promise(resolve => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const done = (v: boolean) => { resolve(v); setTimeout(() => { root.unmount(); host.remove(); }, 200); };
    function Confirm() {
      const [open, setOpen] = useState(true);
      const close = (v: boolean) => { setOpen(false); done(v); };
      return (
        <Modal open={open} onOpenChange={o => { if (!o) close(false); }} title={title} width={440}
          footer={<>
            <Button variant="ghost" onClick={() => close(false)}>Cancelar</Button>
            <Button variant={tone === 'danger' ? 'danger' : 'primary'} autoFocus onClick={() => close(true)}>{confirmLabel}</Button>
          </>}>
          <p className="cs-modal__text">{message}</p>
        </Modal>
      );
    }
    root.render(<TooltipProvider><Confirm /></TooltipProvider>);
  });
}

/* ---------- Menu de contexto ---------- */
export interface MenuItem { label: string; icon?: string; kbd?: string; onSelect?: () => void; disabled?: boolean; danger?: boolean }
export function ContextMenu({ items, children }: { items: Array<MenuItem | '-' | null | false>; children: ReactNode }) {
  return (
    <CM.Root>
      <CM.Trigger asChild>{children}</CM.Trigger>
      <CM.Portal>
        <CM.Content className="cs-menu" collisionPadding={8}>
          {items.filter(Boolean).map((it, i) => it === '-'
            ? <CM.Separator key={i} className="cs-menu__sep" />
            : (
              <CM.Item key={i} className={`cs-menu__item${(it as MenuItem).danger ? ' is-danger' : ''}`} disabled={(it as MenuItem).disabled} onSelect={() => (it as MenuItem).onSelect?.()}>
                <span className="cs-menu__icon">{(it as MenuItem).icon && <Icon name={(it as MenuItem).icon!} size={14} />}</span>
                <span>{(it as MenuItem).label}</span>
                {(it as MenuItem).kbd && <kbd className="cs-kbd">{(it as MenuItem).kbd}</kbd>}
              </CM.Item>
            ))}
        </CM.Content>
      </CM.Portal>
    </CM.Root>
  );
}

/* ---------- Popover ---------- */
export function Popover({ trigger, children, open, onOpenChange, align = 'end', width = 340 }: {
  trigger: ReactNode; children: ReactNode; open?: boolean; onOpenChange?: (o: boolean) => void; align?: 'start' | 'center' | 'end'; width?: number;
}) {
  return (
    <Pop.Root open={open} onOpenChange={onOpenChange}>
      <Pop.Trigger asChild>{trigger}</Pop.Trigger>
      <Pop.Portal>
        <Pop.Content className="cs-popover" align={align} sideOffset={6} collisionPadding={8} style={{ width }}
          onOpenAutoFocus={e => { e.preventDefault(); (e.currentTarget as HTMLElement).focus(); }}>
          {children}
        </Pop.Content>
      </Pop.Portal>
    </Pop.Root>
  );
}

/* ---------- Toasts ---------- */
/** key: avisos com a mesma chave se substituem no lugar (ex.: desfazer seguido) em vez de empilhar. */
/** sticky: não some sozinho (projeto recuperado, exportação interrompida): só no fechar ou no botão de ação. */
export interface ToastItem { id: number; message: string; tone: 'info' | 'error' | 'ok'; key?: string; action?: { label: string; run: () => void }; sticky?: boolean }
let toasts: ToastItem[] = [];
let seq = 0;
const listeners = new Set<() => void>();
const timers = new Map<number, ReturnType<typeof setTimeout>>();
const emitToasts = () => listeners.forEach(l => l());
const arm = (id: number, tone: ToastItem['tone'], sticky = false) => {
  clearTimeout(timers.get(id));
  timers.delete(id);
  if (sticky) return;
  timers.set(id, setTimeout(() => dismissToast(id), tone === 'error' ? 6000 : 2800));
};
export function pushToast(t: Omit<ToastItem, 'id'>) {
  const same = t.key ? toasts.find(x => x.key === t.key) : null;
  if (same) {
    toasts = toasts.map(x => (x === same ? { ...t, id: same.id } : x));
    emitToasts();
    arm(same.id, t.tone, t.sticky);
    return;
  }
  // agrupa mensagens idênticas consecutivas (evita pilhas de "Salvo")
  if (toasts.length && toasts[toasts.length - 1].message === t.message) return;
  const id = ++seq;
  toasts = [...toasts.slice(-3), { ...t, id }];
  emitToasts();
  arm(id, t.tone, t.sticky);
}
export function dismissToast(id: number) {
  clearTimeout(timers.get(id));
  timers.delete(id);
  toasts = toasts.filter(t => t.id !== id);
  emitToasts();
}

export function Toaster() {
  const list = useSyncExternalStore(l => { listeners.add(l); return () => { listeners.delete(l); }; }, () => toasts);
  return (
    <div className="cs-toaster" role="region" aria-label="Notificações">
      {list.map(t => (
        <div key={t.id} className={`cs-toast cs-toast--${t.tone}`} role={t.tone === 'error' ? 'alert' : 'status'}>
          <Icon name={t.tone === 'error' ? 'alert' : t.tone === 'ok' ? 'check' : 'info'} size={15} />
          <span className="cs-toast__msg">{t.message}</span>
          {t.action && <button type="button" className="cs-toast__action" onClick={() => { t.action!.run(); dismissToast(t.id); }}>{t.action.label}</button>}
          <button type="button" className="cs-toast__close" aria-label="Dispensar" onClick={() => dismissToast(t.id)}><Icon name="x" size={12} /></button>
        </div>
      ))}
    </div>
  );
}
