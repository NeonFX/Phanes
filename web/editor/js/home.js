// Tela inicial: gerenciamento profissional de projetos, pacotes .zip, histórico/snapshots, reconexão, armazenamento, sistema, Whisper e MCP.
import {
  state, h, toast, api, apiUrl, fmtDur, fmtBytes, copyText,
  cleanUiErrorMessage, navigateToStudio, loadProject, refreshMedias, reloadTimeline,
  isTauriDesktop, desktopIcon, desktopOpenPath, desktopPickPath, desktopRestartBackend,
  refreshDesktopSettings, saveDesktopSettings, refreshDesktopDependencies,
  refreshDesktopStorage, refreshWhisperModels, refreshMcpInfo,
  registerDesktopUi
} from './store.js';
import { icon } from './icons.js';
import { openModal, openMenu } from './ui.js';

const DEP_STATUS = {
  available_compatible: ['Pronto', 'ok'],
  ready: ['Pronto', 'ok'],
  ok: ['Pronto', 'ok'],
  available_incompatible: ['Incompatível', 'warn'],
  incompatible: ['Incompatível', 'warn'],
  warning: ['Incompatível', 'warn'],
  not_installed: ['Ausente', 'warn'],
  requires_download: ['Ausente', 'warn'],
  missing: ['Ausente', 'warn'],
  downloading: ['Baixando', 'info'],
  installed_pending_verification: ['Pendente', 'warn'],
  pending: ['Pendente', 'warn'],
  optional_disabled: ['Opcional', 'opt'],
  optional: ['Opcional', 'opt'],
  failed: ['Falhou', 'err'],
  error: ['Falhou', 'err']
};

const TIER_LABEL = {
  bundled: 'Empacotado',
  managed: 'Gerenciado',
  external_configured: 'Configurado',
  configured: 'Configurado',
  system_discovered: 'Sistema',
  system: 'Sistema',
  fallback: 'Fallback'
};

const WHISPER_HINTS = {
  tiny: 'Ultra rápido · ~75 MB · ideal para testes e rascunhos ágeis',
  base: 'Rápido · ~145 MB · bom equilíbrio inicial para áudios limpos',
  small: 'Recomendado · ~484 MB · ótimo equilíbrio velocidade/precisão em PT e EN',
  medium: 'Alta precisão · ~1,5 GB · excelente para termos técnicos e sotaques',
  'large-v3-turbo': 'Máxima precisão · ~1,6 GB · multilíngue avançado com velocidade turbo'
};

let activeOverlay = null;
let onboardingChecked = false;

function closeActiveOverlay() {
  if (activeOverlay) {
    activeOverlay.close();
    activeOverlay = null;
  }
}

function depStatusBadge(item) {
  const raw = String(item.status || '').toLowerCase();
  const [label, tone] = DEP_STATUS[raw] || [item.status || 'Desconhecido', 'opt'];
  const finalTone = (raw === 'not_installed' || raw === 'requires_download') && item.optional ? 'opt' : tone;
  return h('span', { class: `ds-badge ${finalTone}` }, label);
}

function tierBadge(sourceTier) {
  if (!sourceTier) return null;
  const label = TIER_LABEL[sourceTier] || sourceTier;
  return h('span', { class: 'ds-badge tier' }, label);
}

function isHfReused(model) {
  const src = String(model.sourceType || '').toLowerCase();
  const p = String(model.path || '').toLowerCase();
  return Boolean(
    model.reusedHfCache ||
    src.includes('hf') ||
    src.includes('huggingface') ||
    p.includes('.cache\\huggingface') ||
    p.includes('.cache/huggingface')
  );
}

function formatDevCommand(raw) {
  if (!raw) return '';
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'object') {
    return [raw.command, ...(Array.isArray(raw.args) ? raw.args : [])].filter(Boolean).join(' ');
  }
  return String(raw);
}

function formatClientSnippet(raw) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw === 'string') return raw;
  if (typeof raw.toml === 'string' && raw.toml.trim()) return raw.toml;
  return JSON.stringify(raw, null, 2);
}

function formatMcpTestSummary(r) {
  if (!r) return '';
  if (r.message) return r.message;
  const parts = [];
  if (r.toolCount != null) parts.push(`${r.toolCount} ferramentas`);
  if (r.httpReachable !== undefined) parts.push(`HTTP: ${r.httpReachable ? 'OK' : (r.httpError || 'indisponível')}`);
  if (r.stdioLauncherAvailable !== undefined) parts.push(`stdio: ${r.stdioLauncherAvailable ? 'launcher nativo OK' : (r.stdioScriptAvailable ? 'script Node' : 'ausente')}`);
  if (r.sampleToolOk !== undefined) parts.push(`tool check: ${r.sampleToolOk ? 'OK' : (r.sampleError || 'falhou')}`);
  if (r.latencyMs != null) parts.push(`${r.latencyMs}ms`);
  return parts.join(' · ') || r.error || 'Verificado';
}

function whisperStatusInfo(m) {
  const st = String(m.status || '').toLowerCase();
  if (['ready', 'available', 'installed'].includes(st)) return ['Pronto', 'ok', true];
  if (st === 'downloading') return ['Baixando', 'info', false];
  if (['failed', 'error'].includes(st)) return ['Falhou', 'err', false];
  if (st === 'cancelled') return ['Cancelado', 'warn', false];
  return ['Não baixado', 'opt', false];
}

const STORAGE_CAT_ORDER = [
  'tempRenders',
  'analysisCache',
  'thumbnails',
  'proxies',
  'exports',
  'backups',
  'projectMedia',
  'modelsAndDeps'
];

const STORAGE_CAT_COLORS = {
  projectMedia: '#3f7fd6',
  proxies: '#5fa4ff',
  thumbnails: '#8a63d2',
  analysisCache: '#a78bfa',
  tempRenders: '#e29a48',
  exports: '#3fa57a',
  backups: '#c7a93a',
  modelsAndDeps: '#eeb879'
};

const SNAPSHOT_KIND_META = {
  manual: ['Manual', 'info'],
  auto: ['Automático', 'opt'],
  'pre-restore': ['Pré-restauração', 'warn'],
  'pre-import': ['Pré-importação', 'warn'],
  'pre-relink': ['Pré-reconexão', 'warn']
};

const RELINK_CONFIDENCE_META = {
  exact_hash: ['Hash exato', 'ok'],
  name_and_size: ['Nome + Tamanho', 'ok'],
  size_match: ['Mesmo tamanho', 'warn'],
  name_only_ambiguous: ['Apenas nome (ambíguo)', 'err'],
  manual: ['Arquivo escolhido', 'info']
};

function formatDateShort(raw) {
  if (!raw) return '—';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return String(raw);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return `Hoje · ${d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`;
  const yest = new Date(now);
  yest.setDate(now.getDate() - 1);
  if (d.toDateString() === yest.toDateString()) return 'Ontem';
  return d.toLocaleDateString('pt-BR');
}

function formatDateTime(raw) {
  if (!raw) return '—';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return String(raw);
  return d.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
}

function resolveApiMediaUrl(rawUrl) {
  if (!rawUrl) return null;
  if (/^https?:\/\//i.test(rawUrl)) return rawUrl;
  if (rawUrl.startsWith('/api/')) return apiUrl(rawUrl.slice(4));
  return apiUrl(rawUrl);
}

function openConfirmModal({
  title,
  message,
  detail = null,
  confirmLabel = 'Confirmar',
  cancelLabel = 'Cancelar',
  danger = false,
  checkboxLabel = null,
  checkboxDefault = false,
  onConfirm
}) {
  let checked = Boolean(checkboxDefault);
  let busy = false;
  let errorMsg = null;

  const contentEl = h('div', { class: 'stack' });
  const footerEl = h('div', { class: 'row', style: { width: '100%', justifyContent: 'flex-end' } });

  const dlg = openModal({
    title,
    width: 'min(480px, 92vw)',
    body: contentEl,
    footer: footerEl
  });
  dlg.modal.classList.add('pm-confirm-modal');

  const render = () => {
    contentEl.replaceChildren(
      h('div', { class: 'pm-confirm-msg' }, message),
      detail ? h('div', { class: 'note', style: { margin: 0 } }, detail) : null,
      checkboxLabel ? h('label', { class: 'pm-check-row' },
        h('input', {
          type: 'checkbox',
          checked,
          disabled: busy,
          onchange: e => { checked = e.target.checked; }
        }),
        h('span', {}, checkboxLabel)
      ) : null,
      errorMsg ? h('div', { class: 'pm-alert err' }, errorMsg) : null
    );
    footerEl.replaceChildren(
      h('button', { type: 'button', class: 'btn', disabled: busy, onclick: dlg.close }, cancelLabel),
      h('button', {
        type: 'button',
        class: `btn ${danger ? 'danger pm-btn-danger-solid' : 'primary'}`,
        disabled: busy,
        onclick: async () => {
          busy = true;
          errorMsg = null;
          render();
          try {
            await onConfirm?.({ checked });
            dlg.close();
          } catch (err) {
            busy = false;
            errorMsg = cleanUiErrorMessage(err);
            render();
          }
        }
      }, busy ? 'Processando…' : confirmLabel)
    );
  };
  render();
  return dlg;
}

function openTextInputModal({ title, label, value = '', placeholder = '', confirmLabel = 'Salvar', onSubmit }) {
  let current = String(value || '');
  let busy = false;
  let errorMsg = null;
  const contentEl = h('div', { class: 'stack' });
  const footerEl = h('div', { class: 'row', style: { width: '100%', justifyContent: 'flex-end' } });

  const dlg = openModal({
    title,
    width: 'min(440px, 92vw)',
    body: contentEl,
    footer: footerEl
  });

  const submit = async () => {
    const trimmed = current.trim();
    if (!trimmed) {
      errorMsg = 'Informe um nome válido.';
      render();
      return;
    }
    busy = true;
    errorMsg = null;
    render();
    try {
      await onSubmit?.(trimmed);
      dlg.close();
    } catch (err) {
      busy = false;
      errorMsg = cleanUiErrorMessage(err);
      render();
    }
  };

  const render = () => {
    const input = h('input', {
      type: 'text',
      class: 'field',
      value: current,
      placeholder,
      disabled: busy,
      oninput: e => { current = e.target.value; },
      onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); submit(); } }
    });
    contentEl.replaceChildren(
      h('label', { class: 'pm-field-label' }, label),
      input,
      errorMsg ? h('div', { class: 'pm-alert err' }, errorMsg) : null
    );
    footerEl.replaceChildren(
      h('button', { type: 'button', class: 'btn', disabled: busy, onclick: dlg.close }, 'Cancelar'),
      h('button', { type: 'button', class: 'btn primary', disabled: busy, onclick: submit }, busy ? 'Salvando…' : confirmLabel)
    );
    queueMicrotask(() => { input.focus(); input.select(); });
  };
  render();
  return dlg;
}

function renderStorageBar(storage) {
  const usage = storage?.usage || {};
  const ws = Math.max(0, Number(usage.workspaceBytes) || 0);
  const md = Math.max(0, Number(usage.modelsBytes) || 0);
  const ca = Math.max(0, Number(usage.cacheBytes) || 0);
  const lg = Math.max(0, Number(usage.logsBytes) || 0);
  const sum = Math.max(1, ws + md + ca + lg);
  const pct = v => `${((v / sum) * 100).toFixed(1)}%`;
  return h('div', { class: 'ds-storage-box' },
    h('div', { class: 'ds-sec-title', style: { margin: 0 } },
      h('span', {}, `Uso em disco: ${fmtBytes(usage.totalBytes ?? (ws + md + ca + lg))}`),
      h('span', {}, usage.diskFreeBytes != null ? `Livre no volume: ${fmtBytes(usage.diskFreeBytes)}` : '')
    ),
    h('div', { class: 'ds-storage-bar' },
      ws ? h('div', { class: 'ds-storage-seg ws', style: { width: pct(ws) }, title: `Projetos e Workspace: ${fmtBytes(ws)}` }) : null,
      md ? h('div', { class: 'ds-storage-seg md', style: { width: pct(md) }, title: `Modelos Whisper: ${fmtBytes(md)}` }) : null,
      ca ? h('div', { class: 'ds-storage-seg ca', style: { width: pct(ca) }, title: `Cache: ${fmtBytes(ca)}` }) : null,
      lg ? h('div', { class: 'ds-storage-seg lg', style: { width: pct(lg) }, title: `Logs: ${fmtBytes(lg)}` }) : null
    ),
    h('div', { class: 'ds-legend' },
      h('span', {}, h('i', { style: { background: '#3f7fd6' } }), `Workspace: ${fmtBytes(ws)}`),
      h('span', {}, h('i', { style: { background: 'var(--accent)' } }), `Modelos: ${fmtBytes(md)}`),
      h('span', {}, h('i', { style: { background: '#8a63d2' } }), `Cache: ${fmtBytes(ca)}`),
      h('span', {}, h('i', { style: { background: '#3fa57a' } }), `Logs: ${fmtBytes(lg)}`)
    )
  );
}

function renderStorageCategoriesBar(storage) {
  const categories = storage?.categories || {};
  const usage = storage?.usage || {};
  const ordered = STORAGE_CAT_ORDER.map(k => categories[k]).filter(Boolean);
  const sum = Math.max(1, ordered.reduce((acc, c) => acc + (Number(c.bytes) || 0), 0));
  const pct = b => `${Math.max(0, ((Number(b) || 0) / sum) * 100).toFixed(1)}%`;

  return h('div', { class: 'ds-storage-box' },
    h('div', { class: 'ds-sec-title', style: { margin: 0 } },
      h('span', {}, `Uso total mapeado: ${fmtBytes(usage.totalBytes ?? sum)}`),
      h('span', {}, usage.diskFreeBytes != null ? `Livre no volume: ${fmtBytes(usage.diskFreeBytes)}` : '')
    ),
    h('div', { class: 'ds-storage-bar' },
      ordered.map(c => (Number(c.bytes) > 0
        ? h('div', {
            class: 'ds-storage-seg',
            style: { width: pct(c.bytes), background: STORAGE_CAT_COLORS[c.key] || '#555' },
            title: `${c.label}: ${fmtBytes(c.bytes)}`
          })
        : null))
    ),
    h('div', { class: 'ds-legend' },
      ordered.map(c => h('span', {},
        h('i', { style: { background: STORAGE_CAT_COLORS[c.key] || '#555' } }),
        `${c.label}: ${fmtBytes(c.bytes)}`
      ))
    )
  );
}

/* ---------- Modais Reutilizáveis (Histórico/Snapshots, Reconexão, Pacote .zip) ---------- */

export function openProjectHistoryModal(projectId, projectTitle = '', { onRestored } = {}) {
  closeActiveOverlay();

  let activeTab = 'snapshots';
  let loading = true;
  let busy = false;
  let closed = false;
  let snapshots = [];
  let revisions = [];
  let snapLabel = '';
  let errorMsg = null;

  const tabsEl = h('div', { class: 'ds-tabs' });
  const contentEl = h('div', { class: 'stack' });
  const footerEl = h('div', { class: 'row', style: { width: '100%', justifyContent: 'space-between' } });

  const modal = openModal({
    title: `Histórico e Snapshots — ${projectTitle || projectId}`,
    width: 'min(780px, 94vw)',
    body: h('div', { class: 'stack' }, tabsEl, contentEl),
    footer: footerEl,
    onClose: () => {
      closed = true;
      if (activeOverlay === modal) activeOverlay = null;
    }
  });
  modal.modal.classList.add('pm-modal', 'hist-modal');
  activeOverlay = modal;

  const loadData = async () => {
    loading = true;
    errorMsg = null;
    if (!closed) render();
    try {
      const [snapRes, histRes] = await Promise.all([
        api(`/projects/${encodeURIComponent(projectId)}/snapshots`),
        api(`/projects/${encodeURIComponent(projectId)}/timeline/history`)
      ]);
      snapshots = Array.isArray(snapRes?.snapshots)
        ? snapRes.snapshots
        : (Array.isArray(snapRes?.snapshots?.snapshots) ? snapRes.snapshots.snapshots : []);
      revisions = Array.isArray(histRes?.revisions)
        ? histRes.revisions
        : (Array.isArray(snapRes?.revisions)
            ? snapRes.revisions
            : (Array.isArray(snapRes?.snapshots?.revisions) ? snapRes.snapshots.revisions : []));
    } catch (err) {
      errorMsg = cleanUiErrorMessage(err, 'Não foi possível carregar o histórico do projeto.');
    } finally {
      loading = false;
      if (!closed) render();
    }
  };

  const createSnapshot = async () => {
    if (busy) return;
    busy = true;
    render();
    try {
      const label = snapLabel.trim() || undefined;
      await api(`/projects/${encodeURIComponent(projectId)}/snapshots`, {
        json: { label, kind: 'manual', client: 'web-ui' }
      });
      snapLabel = '';
      toast('Snapshot criado com sucesso');
      await loadData();
    } catch (err) {
      toast(cleanUiErrorMessage(err), true);
    } finally {
      busy = false;
      if (!closed) render();
    }
  };

  const restoreSnap = snap => {
    openConfirmModal({
      title: 'Restaurar snapshot do projeto',
      message: `Restaurar "${snap.label || snap.snapshotId}"?`,
      detail: 'Um snapshot de segurança do estado atual será criado automaticamente antes de restaurar.',
      confirmLabel: 'Restaurar snapshot',
      onConfirm: async () => {
        busy = true;
        render();
        try {
          const res = await api(`/projects/${encodeURIComponent(projectId)}/snapshots/${encodeURIComponent(snap.snapshotId)}/restore`, {
            json: { createSafetySnapshot: true, client: 'web-ui' }
          });
          toast(`Snapshot "${snap.label || snap.snapshotId}" restaurado`);
          if (state.projectId === projectId) {
            await loadProject(projectId, { resetView: false }).catch(() => {});
          }
          await onRestored?.(res);
          await loadData();
        } finally {
          busy = false;
          if (!closed) render();
        }
      }
    });
  };

  const deleteSnap = snap => {
    openConfirmModal({
      title: 'Excluir snapshot',
      message: `Remover o snapshot "${snap.label || snap.snapshotId}"?`,
      detail: 'As mídias originais e a timeline atual do projeto não serão afetadas.',
      confirmLabel: 'Excluir snapshot',
      danger: true,
      onConfirm: async () => {
        busy = true;
        render();
        try {
          await api(`/projects/${encodeURIComponent(projectId)}/snapshots/${encodeURIComponent(snap.snapshotId)}`, {
            method: 'DELETE'
          });
          toast('Snapshot removido');
          await loadData();
        } finally {
          busy = false;
          if (!closed) render();
        }
      }
    });
  };

  const restoreRevision = rev => {
    const currentRev = (state.projectId === projectId && state.timeline?.revision) || revisions[0]?.revision || null;
    openConfirmModal({
      title: 'Restaurar revisão da timeline',
      message: `Restaurar a timeline para ${rev.revision} (${rev.summary || 'sem resumo'})?`,
      detail: 'Uma nova revisão será adicionada ao histórico para que você ainda possa desfazer.',
      confirmLabel: 'Restaurar revisão',
      onConfirm: async () => {
        busy = true;
        render();
        try {
          const payload = { targetRevision: rev.revision, client: 'web-ui' };
          if (currentRev) payload.expectedRevision = currentRev;
          const res = await api(`/projects/${encodeURIComponent(projectId)}/timeline/restore`, {
            json: payload
          });
          toast(`Timeline restaurada para ${rev.revision}`);
          if (state.projectId === projectId) {
            await loadProject(projectId, { resetView: false }).catch(() => {});
          }
          await onRestored?.(res);
          await loadData();
        } finally {
          busy = false;
          if (!closed) render();
        }
      }
    });
  };

  const renderSnapshotsTab = () => {
    const createBar = h('div', { class: 'pm-create-snap-row' },
      h('input', {
        type: 'text',
        class: 'field',
        placeholder: 'Nome do snapshot manual (opcional, ex.: Antes da revisão final)',
        value: snapLabel,
        disabled: busy,
        oninput: e => { snapLabel = e.target.value; },
        onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); createSnapshot(); } }
      }),
      h('button', {
        type: 'button',
        class: 'btn primary',
        disabled: busy,
        onclick: createSnapshot
      }, busy ? 'Salvando…' : 'Criar Snapshot')
    );

    if (!snapshots.length) {
      return [
        createBar,
        h('div', { class: 'empty', style: { padding: '26px' } },
          h('b', {}, 'Nenhum snapshot registrado ainda'),
          'Crie um snapshot manual acima para guardar um ponto completo de recuperação do projeto.')
      ];
    }

    return [
      createBar,
      h('div', { class: 'pm-list' }, snapshots.map(snap => {
        const [kindLabel, kindTone] = SNAPSHOT_KIND_META[snap.kind] || [snap.kind || 'Snapshot', 'opt'];
        const stats = snap.stats || {};
        return h('div', { class: 'pm-list-card' },
          h('div', { class: 'pm-list-main' },
            h('div', { class: 'pm-list-title-row' },
              h('strong', {}, snap.label || snap.snapshotId),
              h('span', { class: `ds-badge ${kindTone}` }, kindLabel),
              stats.revision ? h('span', { class: 'ds-badge tier mono' }, stats.revision) : null
            ),
            h('div', { class: 'pm-list-meta' },
              h('span', {}, formatDateTime(snap.createdAt)),
              h('span', {}, `${stats.clipCount ?? 0} clipes · ${fmtDur(stats.duration || 0)}`),
              h('span', {}, fmtBytes(snap.bytes)),
              snap.createdBy ? h('span', {}, `por ${snap.createdBy}`) : null
            )
          ),
          h('div', { class: 'row' },
            h('button', { type: 'button', class: 'btn sm', disabled: busy, onclick: () => restoreSnap(snap) }, 'Restaurar'),
            h('button', { type: 'button', class: 'btn sm danger', disabled: busy, onclick: () => deleteSnap(snap) }, 'Excluir')
          )
        );
      }))
    ];
  };

  const renderRevisionsTab = () => {
    const currentRev = (state.projectId === projectId && state.timeline?.revision) || revisions[0]?.revision || null;
    if (!revisions.length) {
      return [
        h('div', { class: 'empty', style: { padding: '26px' } },
          h('b', {}, 'Nenhuma revisão de timeline gravada'),
          'As revisões aparecem aqui automaticamente conforme você edita a timeline.')
      ];
    }
    return [
      h('div', { class: 'pm-list' }, revisions.map((rev, idx) => {
        const isCurrent = rev.revision === currentRev || (idx === 0 && !currentRev);
        return h('div', { class: `pm-list-card${isCurrent ? ' is-current' : ''}` },
          h('div', { class: 'pm-list-main' },
            h('div', { class: 'pm-list-title-row' },
              h('strong', {}, rev.summary || rev.revision),
              h('span', { class: 'ds-badge tier mono' }, `#${rev.revisionNumber || rev.revision}`),
              isCurrent ? h('span', { class: 'ds-badge ok' }, 'Atual') : null
            ),
            h('div', { class: 'pm-list-meta' },
              h('span', {}, formatDateTime(rev.savedAt)),
              h('span', {}, `${rev.clipCount ?? 0} clipes · ${fmtDur(rev.duration || 0)}`),
              h('span', {}, fmtBytes(rev.bytes)),
              rev.updatedBy ? h('span', {}, `por ${rev.updatedBy}`) : null
            )
          ),
          h('div', { class: 'row' },
            isCurrent
              ? h('span', { class: 'muted', style: { fontSize: '11px', padding: '0 6px' } }, 'Versão ativa')
              : h('button', { type: 'button', class: 'btn sm', disabled: busy, onclick: () => restoreRevision(rev) }, 'Restaurar')
          )
        );
      }))
    ];
  };

  const render = () => {
    tabsEl.replaceChildren(
      h('button', {
        type: 'button',
        class: `ds-tab${activeTab === 'snapshots' ? ' on' : ''}`,
        onclick: () => { activeTab = 'snapshots'; render(); },
        html: `${desktopIcon('shield', 14)}<span>Snapshots do Projeto (${snapshots.length})</span>`
      }),
      h('button', {
        type: 'button',
        class: `ds-tab${activeTab === 'revisions' ? ' on' : ''}`,
        onclick: () => { activeTab = 'revisions'; render(); },
        html: `${desktopIcon('history', 14)}<span>Revisões da Timeline (${revisions.length})</span>`
      })
    );

    if (loading) {
      contentEl.replaceChildren(h('div', { class: 'note' }, 'Carregando snapshots e revisões…'));
    } else if (errorMsg) {
      contentEl.replaceChildren(h('div', { class: 'pm-alert err' }, errorMsg));
    } else {
      const nodes = activeTab === 'snapshots' ? renderSnapshotsTab() : renderRevisionsTab();
      contentEl.replaceChildren(...nodes.filter(Boolean));
    }

    footerEl.replaceChildren(
      h('button', { type: 'button', class: 'btn sm', disabled: loading || busy, onclick: loadData, html: `${desktopIcon('refresh', 13)} Atualizar` }),
      h('button', { type: 'button', class: 'btn', onclick: modal.close }, 'Fechar')
    );
  };

  loadData();
  return modal;
}

export function openRelinkModal(projectId, projectTitle = '', { onRelinked } = {}) {
  closeActiveOverlay();

  let closed = false;
  let busy = 'load';
  let report = null;
  let scanInfo = null;
  let errorMsg = null;
  const selections = new Map();

  const contentEl = h('div', { class: 'stack' });
  const footerEl = h('div', { class: 'row', style: { width: '100%', justifyContent: 'space-between' } });

  const modal = openModal({
    title: `Reconectar Mídias Ausentes — ${projectTitle || projectId}`,
    width: 'min(880px, 95vw)',
    body: contentEl,
    footer: footerEl,
    onClose: () => {
      closed = true;
      if (activeOverlay === modal) activeOverlay = null;
    }
  });
  modal.modal.classList.add('pm-modal', 'relink-modal');
  activeOverlay = modal;

  const requiresAmbiguousConfirm = entry => Boolean(
    entry &&
    !entry.manualPicked &&
    entry.chosenPath &&
    (entry.matchReason === 'name_only_ambiguous' || entry.autoSelect === false)
  );

  const isEntryReadyForRelink = entry => Boolean(
    entry &&
    entry.selected &&
    entry.chosenPath &&
    (!requiresAmbiguousConfirm(entry) || entry.ambiguousConfirmed)
  );

  const syncIntegrityReport = rep => {
    report = rep;
    const activeNames = new Set((rep?.missingItems || []).map(i => i.mediaName));
    for (const k of [...selections.keys()]) {
      if (!activeNames.has(k)) selections.delete(k);
    }
    for (const item of rep?.missingItems || []) {
      const prev = selections.get(item.mediaName);
      if (prev) {
        prev.item = item;
      } else {
        selections.set(item.mediaName, {
          item,
          selected: false,
          chosenPath: null,
          chosenBytes: null,
          matchReason: null,
          confidence: null,
          autoSelect: false,
          ambiguousConfirmed: false,
          manualPicked: false,
          warning: null,
          candidates: []
        });
      }
    }
  };

  const applyCandidateToEntry = (entry, cand) => {
    if (!cand) {
      entry.chosenPath = null;
      entry.chosenBytes = null;
      entry.matchReason = null;
      entry.confidence = null;
      entry.autoSelect = false;
      entry.warning = null;
      entry.ambiguousConfirmed = false;
      entry.selected = false;
      return;
    }
    const blocked = cand.matchReason === 'name_only_ambiguous' || cand.autoSelect === false;
    entry.chosenPath = cand.path;
    entry.chosenBytes = cand.bytes ?? null;
    entry.matchReason = cand.matchReason;
    entry.confidence = cand.confidence;
    entry.autoSelect = Boolean(cand.autoSelect) && cand.matchReason !== 'name_only_ambiguous';
    entry.warning = cand.warning || null;
    entry.manualPicked = false;
    entry.ambiguousConfirmed = false;
    entry.selected = !blocked;
  };

  const loadIntegrity = async () => {
    busy = 'load';
    errorMsg = null;
    if (!closed) render();
    try {
      const rep = await api(`/projects/${encodeURIComponent(projectId)}/integrity`);
      syncIntegrityReport(rep);
    } catch (err) {
      errorMsg = cleanUiErrorMessage(err, 'Falha ao verificar integridade do projeto.');
    } finally {
      busy = null;
      if (!closed) render();
    }
  };

  const scanFolder = async () => {
    try {
      const folder = await desktopPickPath({
        mode: 'folder',
        title: 'Selecionar pasta para procurar mídias ausentes'
      });
      if (!folder) return;
      busy = 'scan';
      errorMsg = null;
      render();
      const scan = await api(`/projects/${encodeURIComponent(projectId)}/media/relink-scan`, {
        json: { searchDirectory: folder }
      });
      scanInfo = {
        searchDirectory: scan.searchDirectory || folder,
        scannedFilesCount: scan.scannedFilesCount || 0
      };
      for (const sc of scan.items || []) {
        const entry = selections.get(sc.mediaName);
        if (!entry) continue;
        entry.candidates = Array.isArray(sc.candidates) ? sc.candidates : [];
        if (!entry.manualPicked) {
          applyCandidateToEntry(entry, sc.bestCandidate || entry.candidates[0] || null);
        }
      }
      const autoMatched = [...selections.values()].filter(e => e.selected).length;
      toast(`Pasta analisada (${scan.scannedFilesCount || 0} arquivos · ${autoMatched} correspondência(s) segura(s))`);
    } catch (err) {
      toast(cleanUiErrorMessage(err), true);
    } finally {
      busy = null;
      if (!closed) render();
    }
  };

  const pickFileForItem = async item => {
    try {
      const picked = await desktopPickPath({
        mode: 'file',
        title: `Selecionar arquivo para "${item.displayName || item.mediaName}"`
      });
      if (!picked) return;
      const entry = selections.get(item.mediaName);
      if (!entry) return;
      entry.manualPicked = true;
      entry.chosenPath = picked;
      entry.chosenBytes = null;
      entry.matchReason = 'manual';
      entry.confidence = 'high';
      entry.autoSelect = true;
      entry.ambiguousConfirmed = true;
      entry.warning = null;
      entry.selected = true;
      render();
    } catch (err) {
      toast(cleanUiErrorMessage(err), true);
    }
  };

  const runBatchRelink = async () => {
    const mappings = [];
    for (const entry of selections.values()) {
      if (!isEntryReadyForRelink(entry)) continue;
      mappings.push({
        mediaName: entry.item.mediaName,
        newPath: entry.chosenPath
      });
    }
    if (!mappings.length) return;
    busy = 'relink';
    errorMsg = null;
    render();
    try {
      const res = await api(`/projects/${encodeURIComponent(projectId)}/media/relink`, {
        json: { mappings, allowAmbiguous: true, copyToProject: true }
      });
      if (state.projectId === projectId) {
        await Promise.all([refreshMedias().catch(() => {}), reloadTimeline(true).catch(() => {})]);
      }
      await onRelinked?.(res);
      const count = res?.relinked?.length || mappings.length;
      toast(`${count} mídia${count > 1 ? 's' : ''} reconectada${count > 1 ? 's' : ''} com sucesso!`);
      const nextIntegrity = res?.integrity || await api(`/projects/${encodeURIComponent(projectId)}/integrity`);
      syncIntegrityReport(nextIntegrity);
      if ((nextIntegrity?.missingCount || 0) === 0 && !(nextIntegrity?.corruptedFiles?.length)) {
        modal.close();
        return;
      }
    } catch (err) {
      errorMsg = cleanUiErrorMessage(err);
      toast(errorMsg, true);
    } finally {
      busy = null;
      if (!closed) render();
    }
  };

  const render = () => {
    const missingItems = report?.missingItems || [];
    const corrupted = report?.corruptedFiles || [];
    const readyMappings = [...selections.values()].filter(isEntryReadyForRelink);

    const nodes = [];

    if (busy === 'load' && !report) {
      nodes.push(h('div', { class: 'note' }, 'Verificando integridade das mídias do projeto…'));
    } else if (errorMsg && !report) {
      nodes.push(h('div', { class: 'pm-alert err' }, errorMsg));
    } else {
      nodes.push(
        h('div', { class: 'ds-summary' },
          h('div', { class: 'ds-pills' },
            h('span', { class: `ds-badge ${missingItems.length ? 'err' : 'ok'}` },
              missingItems.length ? `${missingItems.length} ausente(s)` : 'Todas as mídias presentes'),
            report?.missingInTimelineCount ? h('span', { class: 'ds-badge warn' }, `${report.missingInTimelineCount} usada(s) na timeline`) : null,
            h('span', { class: 'ds-badge tier' }, `${report?.presentMediaCount ?? 0}/${report?.totalMediaCount ?? 0} presentes`),
            scanInfo ? h('span', { class: 'ds-badge info' }, `${scanInfo.scannedFilesCount} arquivos analisados`) : null
          ),
          h('div', { class: 'row' },
            missingItems.length ? h('button', {
              type: 'button',
              class: 'btn primary',
              disabled: Boolean(busy),
              onclick: scanFolder,
              html: `${desktopIcon('folder', 14)} ${busy === 'scan' ? 'Procurando…' : 'Procurar em Pasta…'}`
            }) : null
          )
        )
      );

      if (scanInfo) {
        nodes.push(h('div', { class: 'muted mono', style: { fontSize: '10.5px', overflowWrap: 'anywhere' } }, `Pasta verificada: ${scanInfo.searchDirectory}`));
      }

      if (errorMsg) {
        nodes.push(h('div', { class: 'pm-alert err' }, errorMsg));
      }

      if (corrupted.length) {
        nodes.push(h('div', { class: 'pm-alert warn' },
          h('strong', {}, `${corrupted.length} arquivo(s) corrompido(s) detectado(s): `),
          corrupted.map(c => `${c.file} (${c.error})`).join(' · ')
        ));
      }

      if (!missingItems.length) {
        nodes.push(h('div', { class: 'empty', style: { padding: '28px' } },
          h('b', {}, 'Nenhuma mídia ausente encontrada'),
          'Todas as referências de mídia deste projeto estão acessíveis no disco.'));
      } else {
        nodes.push(h('div', { class: 'relink-list' }, missingItems.map(item => {
          const entry = selections.get(item.mediaName);
          const needsConfirm = requiresAmbiguousConfirm(entry);
          const [badgeLabel, badgeTone] = entry?.matchReason
            ? (RELINK_CONFIDENCE_META[entry.matchReason] || [entry.matchReason, 'opt'])
            : [null, null];
          const shaPrefix = item.sha256
            ? item.sha256.slice(0, 12) + '…'
            : (item.fingerprint ? item.fingerprint.slice(0, 18) + '…' : '—');
          const checkboxDisabled = Boolean(busy) || !entry?.chosenPath || (needsConfirm && !entry.ambiguousConfirmed);

          return h('div', { class: `relink-card${entry?.selected ? ' has-choice' : ''}${needsConfirm ? ' is-ambiguous' : ''}` },
            h('div', { class: 'relink-card-head' },
              h('label', { class: 'relink-check', title: needsConfirm && !entry.ambiguousConfirmed ? 'Confirme a correspondência ambígua abaixo antes de incluir' : 'Incluir na reconexão em lote' },
                h('input', {
                  type: 'checkbox',
                  checked: Boolean(entry?.selected),
                  disabled: checkboxDisabled,
                  onchange: e => {
                    entry.selected = e.target.checked;
                    render();
                  }
                })
              ),
              h('div', { class: 'relink-card-title' },
                h('div', { class: 'pm-list-title-row' },
                  h('strong', {}, item.displayName || item.mediaName),
                  h('span', { class: 'ds-badge tier' }, item.kind || 'mídia'),
                  item.usedInTimeline
                    ? h('span', { class: 'ds-badge warn' }, `${item.clipCount} clipe(s) na timeline`)
                    : h('span', { class: 'ds-badge opt' }, 'Não usada na timeline'),
                  badgeLabel ? h('span', { class: `ds-badge ${badgeTone}` }, badgeLabel) : null
                ),
                h('div', { class: 'relink-specs' },
                  h('span', {}, `Tamanho: ${item.expectedBytes ? fmtBytes(item.expectedBytes) : '—'}`),
                  h('span', {}, `Duração: ${item.expectedDuration ? fmtDur(item.expectedDuration) : '—'}`),
                  h('span', { class: 'mono' }, `SHA-256: ${shaPrefix}`)
                ),
                h('div', { class: 'relink-old-path mono' }, `Caminho antigo: ${item.lastKnownPath || 'Desconhecido'}`),
                item.clips?.length ? h('div', { class: 'relink-clips' },
                  item.clips.slice(0, 4).map(c =>
                    h('span', { class: 'relink-clip-pill' }, `${c.trackId} · ${c.label || item.displayName} @ ${fmtDur(c.start)}`)
                  ),
                  item.clips.length > 4 ? h('span', { class: 'relink-clip-pill' }, `+${item.clips.length - 4}`) : null
                ) : null
              ),
              h('button', {
                type: 'button',
                class: 'btn sm',
                disabled: Boolean(busy),
                onclick: () => pickFileForItem(item)
              }, 'Escolher Arquivo…')
            ),
            entry?.candidates?.length > 1 ? h('div', { class: 'relink-cand-pick' },
              h('label', { class: 'muted', style: { fontSize: '11px' } }, 'Candidato encontrado:'),
              h('select', {
                class: 'field',
                disabled: Boolean(busy),
                onchange: e => {
                  const idx = Number(e.target.value);
                  const chosen = entry.candidates[idx] || null;
                  applyCandidateToEntry(entry, chosen);
                  render();
                }
              }, entry.candidates.map((cand, idx) => {
                const [rLabel] = RELINK_CONFIDENCE_META[cand.matchReason] || [cand.matchReason];
                return h('option', {
                  value: String(idx),
                  selected: !entry.manualPicked && entry.chosenPath === cand.path
                }, `${cand.fileName} · ${rLabel} · ${fmtBytes(cand.bytes)} — ${cand.path}`);
              }))
            ) : null,
            entry?.chosenPath ? h('div', { class: 'relink-chosen-path' },
              h('span', { class: 'muted' }, 'Destino selecionado:'),
              h('code', { class: 'mono' }, entry.chosenPath),
              entry.chosenBytes != null ? h('span', { class: 'muted' }, `(${fmtBytes(entry.chosenBytes)})`) : null
            ) : null,
            needsConfirm ? h('div', { class: 'relink-ambiguous-warn' },
              h('div', { class: 'relink-ambiguous-msg' },
                h('span', { html: desktopIcon('warn', 14) }),
                h('span', {}, entry.warning || 'Correspondência ambígua apenas por nome (autoSelect desabilitado). Verifique antes de confirmar.')
              ),
              h('label', { class: 'pm-check-row' },
                h('input', {
                  type: 'checkbox',
                  checked: entry.ambiguousConfirmed,
                  disabled: Boolean(busy),
                  onchange: e => {
                    entry.ambiguousConfirmed = e.target.checked;
                    entry.selected = e.target.checked;
                    render();
                  }
                }),
                h('span', {}, 'Confirmo explicitamente que este arquivo corresponde à mídia original')
              )
            ) : null
          );
        })));
      }
    }

    contentEl.replaceChildren(...nodes.filter(Boolean));
    footerEl.replaceChildren(
      h('span', { class: 'muted', style: { fontSize: '11px' } },
        readyMappings.length
          ? `${readyMappings.length} item(ns) pronto(s) para reconectar`
          : 'Selecione arquivos ou procure em uma pasta para reconectar'),
      h('div', { class: 'row' },
        h('button', { type: 'button', class: 'btn', disabled: busy === 'relink', onclick: modal.close }, 'Fechar'),
        missingItems.length ? h('button', {
          type: 'button',
          class: 'btn primary',
          disabled: Boolean(busy) || !readyMappings.length,
          onclick: runBatchRelink
        }, busy === 'relink' ? 'Reconectando…' : `Reconectar Selecionados (${readyMappings.length})`) : null
      )
    );
  };

  loadIntegrity();
  return modal;
}

export function openExportPackageModal(project) {
  closeActiveOverlay();
  const projectId = project?.id || state.projectId;
  const projectTitle = project?.title || projectId;

  let closed = false;
  let mode = 'full';
  let loadingEst = true;
  let estimate = null;
  let outputPath = '';
  let overwrite = false;
  let includePrivateVoiceReferences = false;
  let exporting = false;
  let exportResult = null;
  let errorMsg = null;

  const contentEl = h('div', { class: 'stack' });
  const footerEl = h('div', { class: 'row', style: { width: '100%', justifyContent: 'space-between' } });

  const modal = openModal({
    title: `Exportar Pacote Portátil (.zip) — ${projectTitle}`,
    width: 'min(660px, 94vw)',
    body: contentEl,
    footer: footerEl,
    onClose: () => {
      closed = true;
      if (activeOverlay === modal) activeOverlay = null;
    }
  });
  modal.modal.classList.add('pm-modal', 'pkg-modal');
  activeOverlay = modal;

  const loadEstimate = async targetMode => {
    loadingEst = true;
    errorMsg = null;
    if (!closed) render();
    try {
      estimate = await api(`/projects/${encodeURIComponent(projectId)}/package/estimate`, {
        json: { mode: targetMode }
      });
    } catch (err) {
      errorMsg = cleanUiErrorMessage(err, 'Não foi possível estimar o tamanho do pacote.');
    } finally {
      loadingEst = false;
      if (!closed) render();
    }
  };

  const pickOutput = async () => {
    try {
      const picked = await desktopPickPath({
        mode: 'save',
        title: 'Salvar pacote portátil do projeto (.zip)',
        defaultName: `${projectId}.creative-studio.zip`,
        filters: [['Pacote Creative Studio', ['zip']]]
      });
      if (!picked) return;
      outputPath = picked;
      errorMsg = null;
      render();
    } catch (err) {
      toast(cleanUiErrorMessage(err), true);
    }
  };

  const runExport = async () => {
    if (exporting) return;
    exporting = true;
    errorMsg = null;
    render();
    try {
      exportResult = await api(`/projects/${encodeURIComponent(projectId)}/package/export`, {
        json: {
          mode,
          outputPath: outputPath.trim() || undefined,
          overwrite,
          includePrivateVoiceReferences,
          client: 'web-ui'
        }
      });
      toast('Pacote .zip exportado com sucesso!');
    } catch (err) {
      errorMsg = cleanUiErrorMessage(err);
      if (err?.status === 409 || err?.data?.code === 'DESTINATION_EXISTS') {
        errorMsg = 'O arquivo de destino já existe. Marque "Sobrescrever se já existir" ou escolha outro destino.';
      }
      toast(errorMsg, true);
    } finally {
      exporting = false;
      if (!closed) render();
    }
  };

  const render = () => {
    if (exportResult) {
      contentEl.replaceChildren(
        h('div', { class: 'pkg-done-card' },
          h('div', { class: 'ds-pills' },
            h('span', { class: 'ds-badge ok' }, 'Pacote criado com sucesso'),
            h('span', { class: 'ds-badge tier' }, exportResult.mode === 'lightweight' ? 'Projeto Leve' : 'Projeto Completo'),
            h('span', { class: 'ds-badge info' }, `${fmtBytes(exportResult.bytes)} · ${exportResult.fileCount} arquivos`)
          ),
          h('div', { class: 'pm-field-label', style: { marginTop: '6px' } }, 'Arquivo salvo em:'),
          h('div', { class: 'ds-dep-path', style: { background: '#0e0e12', padding: '8px 10px', borderRadius: '6px', border: '1px solid var(--line)' } }, exportResult.outputPath),
          exportResult.missingMediaCount > 0
            ? h('div', { class: 'pm-alert warn' }, `Atenção: ${exportResult.missingMediaCount} mídia(s) estavam ausentes e foram registradas como referências pendentes no manifesto.`)
            : null,
          h('div', { class: 'row', style: { marginTop: '6px', flexWrap: 'wrap' } },
            h('button', {
              type: 'button',
              class: 'btn primary',
              onclick: () => desktopOpenPath({ targetPath: exportResult.outputPath, reveal: true }).catch(e => toast(e.message, true)),
              html: `${desktopIcon('folder', 14)} Revelar no Explorador`
            }),
            h('button', {
              type: 'button',
              class: 'btn',
              onclick: () => copyText(exportResult.outputPath, 'Caminho do pacote copiado'),
              html: `${desktopIcon('copy', 14)} Copiar caminho`
            })
          )
        )
      );
      footerEl.replaceChildren(
        h('span', {}),
        h('button', { type: 'button', class: 'btn', onclick: modal.close }, 'Fechar')
      );
      return;
    }

    const estFull = estimate?.estimates?.full;
    const estLight = estimate?.estimates?.lightweight;
    const activeEst = mode === 'lightweight' ? estLight : estFull;
    const counts = estimate?.counts || {};

    contentEl.replaceChildren(
      h('div', { class: 'pkg-mode-grid' },
        h('button', {
          type: 'button',
          class: `pkg-mode-card${mode === 'full' ? ' on' : ''}`,
          disabled: exporting,
          onclick: () => { if (mode !== 'full') { mode = 'full'; loadEstimate('full'); } }
        },
        h('div', { class: 'pkg-mode-head' },
          h('strong', {}, 'Projeto Completo'),
          h('span', { class: 'ds-badge ok' }, estFull ? fmtBytes(estFull.estimatedZipBytes) : (loadingEst ? 'Calculando…' : '—'))
        ),
        h('span', { class: 'muted' }, 'Inclui timeline, análises, composições, fontes e todas as mídias originais para abrir em qualquer computador.')),
        h('button', {
          type: 'button',
          class: `pkg-mode-card${mode === 'lightweight' ? ' on' : ''}`,
          disabled: exporting,
          onclick: () => { if (mode !== 'lightweight') { mode = 'lightweight'; loadEstimate('lightweight'); } }
        },
        h('div', { class: 'pkg-mode-head' },
          h('strong', {}, 'Projeto Leve'),
          h('span', { class: 'ds-badge info' }, estLight ? fmtBytes(estLight.estimatedZipBytes) : (loadingEst ? 'Calculando…' : '—'))
        ),
        h('span', { class: 'muted' }, 'Inclui apenas timeline, análises, composições, fontes e assinaturas SHA-256 das mídias (ideal para envio rápido).'))
      ),
      activeEst ? h('div', { class: 'ds-summary' },
        h('div', { class: 'stack', style: { gap: '3px' } },
          h('strong', { style: { fontSize: '12px' } },
            loadingEst ? 'Atualizando estimativa…' : `Estimativa do pacote (.zip): ~${fmtBytes(activeEst.estimatedZipBytes)}`),
          h('span', { class: 'muted', style: { fontSize: '11px' } },
            `Bruto: ${fmtBytes(activeEst.rawBytes)} · Mídias incluídas: ${fmtBytes(activeEst.mediaBytes)} · ${counts.clipCount ?? 0} clipes · ${counts.mediaFiles ?? 0} mídias · ${counts.compositions ?? 0} composições`)
        ),
        h('span', { class: 'ds-badge tier' }, mode === 'lightweight' ? 'Sem mídias' : 'Autocontido')
      ) : null,
      estimate?.missingMediaCount > 0
        ? h('div', { class: 'pm-alert warn' }, `${estimate.missingMediaCount} mídia(s) ausente(s) neste projeto serão mantidas apenas como referência no manifesto.`)
        : null,
      h('div', { class: 'stack', style: { gap: '6px' } },
        h('label', { class: 'pm-field-label' }, 'Destino do arquivo .zip'),
        h('div', { class: 'ds-path-row' },
          h('input', {
            type: 'text',
            class: 'field',
            value: outputPath,
            disabled: exporting,
            placeholder: `Automático na pasta de exportações (${estimate?.defaultFileName || `${projectId}.creative-studio.zip`})`,
            oninput: e => { outputPath = e.target.value; }
          }),
          h('button', { type: 'button', class: 'btn sm', disabled: exporting, onclick: pickOutput }, 'Escolher Destino…'),
          outputPath ? h('button', { type: 'button', class: 'btn sm ghost', disabled: exporting, onclick: () => { outputPath = ''; render(); } }, 'Padrão') : null
        ),
        h('label', { class: 'pm-check-row' },
          h('input', {
            type: 'checkbox',
            checked: overwrite,
            disabled: exporting,
            onchange: e => { overwrite = e.target.checked; }
          }),
          h('span', {}, 'Sobrescrever arquivo se já existir no destino')
        ),
        h('label', { class: 'pm-check-row' },
          h('input', { type: 'checkbox', checked: includePrivateVoiceReferences, disabled: exporting, onchange: e => { includePrivateVoiceReferences = e.target.checked; } }),
          h('span', {}, 'Incluir referências privadas de clonagem de voz (somente com autorização para compartilhar)')
        )
      ),
      errorMsg ? h('div', { class: 'pm-alert err' }, errorMsg) : null
    );

    footerEl.replaceChildren(
      h('span', { class: 'muted', style: { fontSize: '11px' } }, 'Formato portátil seguro com manifesto SHA-256'),
      h('div', { class: 'row' },
        h('button', { type: 'button', class: 'btn', disabled: exporting, onclick: modal.close }, 'Cancelar'),
        h('button', {
          type: 'button',
          class: 'btn primary',
          disabled: exporting || loadingEst,
          onclick: runExport
        }, exporting ? 'Empacotando .zip…' : 'Exportar Pacote (.zip)')
      )
    );
  };

  render();
  loadEstimate(mode);
  return modal;
}

export function openImportPackageModal({ onImported, openEditor } = {}) {
  closeActiveOverlay();

  let closed = false;
  let packagePath = '';
  let inspecting = false;
  let inspection = null;
  let inspectError = null;
  let customTitle = '';
  let conflictPolicy = 'new';
  let confirmReplace = false;
  let pinned = false;
  let searchMediaDirectory = '';
  let importing = false;
  let importResult = null;

  const contentEl = h('div', { class: 'stack' });
  const footerEl = h('div', { class: 'row', style: { width: '100%', justifyContent: 'space-between' } });

  const modal = openModal({
    title: 'Importar Pacote de Projeto (.zip)',
    width: 'min(700px, 95vw)',
    body: contentEl,
    footer: footerEl,
    onClose: () => {
      closed = true;
      if (activeOverlay === modal) activeOverlay = null;
    }
  });
  modal.modal.classList.add('pm-modal', 'pkg-modal');
  activeOverlay = modal;

  const inspectZip = async targetPath => {
    const clean = String(targetPath || '').trim();
    if (!clean) return;
    packagePath = clean;
    inspecting = true;
    inspection = null;
    inspectError = null;
    render();
    try {
      const res = await api('/packages/inspect', { json: { packagePath: clean } });
      inspection = res;
      customTitle = res?.conflicts?.suggestedTitle || res?.projectSummary?.title || '';
      conflictPolicy = 'new';
      confirmReplace = false;
    } catch (err) {
      inspectError = cleanUiErrorMessage(err, 'Não foi possível inspecionar o pacote .zip.');
    } finally {
      inspecting = false;
      if (!closed) render();
    }
  };

  const pickZipFile = async () => {
    try {
      const picked = await desktopPickPath({
        mode: 'file',
        title: 'Selecionar pacote do Creative Studio (.zip)',
        filters: [['Pacote Creative Studio', ['zip']]]
      });
      if (!picked) return;
      await inspectZip(picked);
    } catch (err) {
      toast(cleanUiErrorMessage(err), true);
    }
  };

  const pickSearchFolder = async () => {
    try {
      const folder = await desktopPickPath({
        mode: 'folder',
        title: 'Selecionar pasta com as mídias originais do projeto'
      });
      if (!folder) return;
      searchMediaDirectory = folder;
      render();
    } catch (err) {
      toast(cleanUiErrorMessage(err), true);
    }
  };

  const runImport = async () => {
    if (!inspection || importing) return;
    if (conflictPolicy === 'replace' && !confirmReplace) return;
    importing = true;
    inspectError = null;
    render();
    try {
      const res = await api('/packages/import', {
        json: {
          packagePath: inspection.packagePath || packagePath,
          customTitle: customTitle.trim() || undefined,
          conflictPolicy,
          confirmReplace: conflictPolicy === 'replace' ? confirmReplace : false,
          pinned,
          searchMediaDirectory: searchMediaDirectory.trim() || undefined,
          client: 'web-ui'
        }
      });
      importResult = res;
      toast(`Projeto "${res.project?.title || 'importado'}" pronto!`);
      await onImported?.(res);
    } catch (err) {
      inspectError = cleanUiErrorMessage(err, 'Falha ao importar o pacote.');
      toast(inspectError, true);
    } finally {
      importing = false;
      if (!closed) render();
    }
  };

  const render = () => {
    if (importResult?.project) {
      const missingCount = importResult.integrityReport?.missingCount || 0;
      contentEl.replaceChildren(
        h('div', { class: 'pkg-done-card' },
          h('div', { class: 'ds-pills' },
            h('span', { class: 'ds-badge ok' }, 'Projeto importado'),
            h('span', { class: 'ds-badge tier' }, importResult.importedMode === 'lightweight' ? 'Modo Leve' : 'Modo Completo'),
            missingCount > 0
              ? h('span', { class: 'ds-badge warn' }, `${missingCount} mídia(s) ausente(s)`)
              : h('span', { class: 'ds-badge ok' }, 'Todas as mídias íntegras')
          ),
          h('strong', { style: { fontSize: '14px' } }, importResult.project.title),
          missingCount > 0
            ? h('div', { class: 'pm-alert warn' }, `Este pacote não incluiu todas as mídias (${missingCount} pendente(s)). Você pode reconectar em lote agora mesmo.`)
            : null,
          h('div', { class: 'row', style: { flexWrap: 'wrap', marginTop: '4px' } },
            missingCount > 0 ? h('button', {
              type: 'button',
              class: 'btn',
              onclick: () => openRelinkModal(importResult.project.id, importResult.project.title, { onRelinked: onImported })
            }, 'Reconectar Mídias…') : null,
            openEditor ? h('button', {
              type: 'button',
              class: 'btn primary',
              onclick: () => {
                const pid = importResult.project.id;
                modal.close();
                openEditor(pid);
              }
            }, 'Abrir no Editor') : null
          )
        )
      );
      footerEl.replaceChildren(
        h('span', {}),
        h('button', { type: 'button', class: 'btn', onclick: modal.close }, 'Fechar')
      );
      return;
    }

    const nodes = [
      h('div', { class: 'stack', style: { gap: '6px' } },
        h('label', { class: 'pm-field-label' }, 'Arquivo de pacote (.zip)'),
        h('div', { class: 'ds-path-row' },
          h('input', {
            type: 'text',
            class: 'field',
            value: packagePath,
            placeholder: 'Selecione um arquivo .creative-studio.zip…',
            disabled: inspecting || importing,
            oninput: e => { packagePath = e.target.value; }
          }),
          h('button', { type: 'button', class: 'btn sm', disabled: inspecting || importing, onclick: pickZipFile }, 'Selecionar .zip…'),
          packagePath && !inspecting ? h('button', { type: 'button', class: 'btn sm', disabled: importing, onclick: () => inspectZip(packagePath) }, 'Inspecionar') : null
        )
      )
    ];

    if (inspecting) {
      nodes.push(h('div', { class: 'note' }, 'Inspecionando manifesto, arquivos e integridade do pacote…'));
    }

    if (inspectError) {
      nodes.push(h('div', { class: 'pm-alert err' }, inspectError));
    }

    if (inspection) {
      const ps = inspection.projectSummary || {};
      const mf = inspection.manifest || {};
      const ms = inspection.mediaSummary || {};
      const cf = inspection.conflicts || {};
      const sec = inspection.securityCheck || {};
      const isLightweight = mf.mode === 'lightweight' || (ms.externalCount || 0) > 0;

      nodes.push(
        h('div', { class: 'pkg-manifest-box' },
          h('div', { class: 'ds-dep-head' },
            h('strong', { style: { fontSize: '13.5px' } }, ps.title || 'Projeto sem título'),
            h('div', { class: 'ds-pills' },
              h('span', { class: `ds-badge ${mf.mode === 'lightweight' ? 'info' : 'ok'}` },
                mf.mode === 'lightweight' ? 'Pacote Leve' : 'Pacote Completo'),
              sec.passed
                ? h('span', { class: 'ds-badge ok' }, 'Integridade verificada')
                : h('span', { class: 'ds-badge err' }, 'Falha de integridade')
            )
          ),
          h('div', { class: 'pkg-manifest-grid' },
            h('div', {}, h('span', { class: 'muted' }, 'Formato'), h('strong', {}, `${ps.format || '16:9'} · ${ps.resolution || '1080p'} · ${ps.fps || 30} fps`)),
            h('div', {}, h('span', { class: 'muted' }, 'Timeline'), h('strong', {}, `${fmtDur(ps.durationSeconds || 0)} · ${ps.clipCount ?? 0} clipes`)),
            h('div', {}, h('span', { class: 'muted' }, 'Mídias'), h('strong', {}, `${ms.includedCount ?? 0} incluídas / ${ms.externalCount ?? 0} externas (${ms.totalCount ?? 0} total)`)),
            h('div', {}, h('span', { class: 'muted' }, 'Tamanho'), h('strong', {}, `${fmtBytes(inspection.packageBytes)} (${inspection.fileCount} arquivos)`))
          )
        )
      );

      if (cf.hasConflict) {
        nodes.push(
          h('div', { class: 'pm-alert warn' },
            h('div', { class: 'stack', style: { gap: '6px' } },
              h('div', {},
                h('strong', {}, 'Conflito detectado: '),
                `Já existe um projeto local correspondente (${cf.existingProjectTitle || cf.existingProjectId}).`),
              h('label', { class: 'pm-check-row' },
                h('input', {
                  type: 'radio',
                  name: 'pkg-conflict',
                  checked: conflictPolicy === 'new',
                  disabled: importing,
                  onchange: () => { conflictPolicy = 'new'; confirmReplace = false; render(); }
                }),
                h('span', {}, 'Importar como novo projeto (recomendado)')
              ),
              h('label', { class: 'pm-check-row' },
                h('input', {
                  type: 'radio',
                  name: 'pkg-conflict',
                  checked: conflictPolicy === 'replace',
                  disabled: importing,
                  onchange: () => { conflictPolicy = 'replace'; render(); }
                }),
                h('span', {}, `Substituir projeto existente "${cf.existingProjectTitle || cf.existingProjectId}"`)
              ),
              conflictPolicy === 'replace' ? h('label', { class: 'pm-check-row', style: { paddingLeft: '18px' } },
                h('input', {
                  type: 'checkbox',
                  checked: confirmReplace,
                  disabled: importing,
                  onchange: e => { confirmReplace = e.target.checked; render(); }
                }),
                h('span', {}, 'Confirmo substituir o projeto existente (um backup de segurança será criado)')
              ) : null
            )
          )
        );
      }

      nodes.push(
        h('div', { class: 'stack', style: { gap: '6px' } },
          h('label', { class: 'pm-field-label' }, 'Título do projeto importado'),
          h('input', {
            type: 'text',
            class: 'field',
            value: customTitle,
            disabled: importing,
            placeholder: ps.title || 'Nome do projeto',
            oninput: e => { customTitle = e.target.value; }
          })
        )
      );

      if (isLightweight) {
        nodes.push(
          h('div', { class: 'stack', style: { gap: '6px' } },
            h('label', { class: 'pm-field-label' }, 'Pasta opcional para buscar mídias externas (pacote leve)'),
            h('div', { class: 'ds-path-row' },
              h('input', {
                type: 'text',
                class: 'field',
                value: searchMediaDirectory,
                disabled: importing,
                placeholder: 'Opcional — escolha uma pasta para reconexão automática ao importar',
                oninput: e => { searchMediaDirectory = e.target.value; }
              }),
              h('button', { type: 'button', class: 'btn sm', disabled: importing, onclick: pickSearchFolder }, 'Procurar Pasta…')
            )
          )
        );
      }

      nodes.push(
        h('label', { class: 'pm-check-row' },
          h('input', {
            type: 'checkbox',
            checked: pinned,
            disabled: importing,
            onchange: e => { pinned = e.target.checked; }
          }),
          h('span', {}, 'Fixar projeto no topo após importar')
        )
      );
    }

    contentEl.replaceChildren(...nodes.filter(Boolean));
    const canImport = Boolean(inspection && !inspecting && !importing && (conflictPolicy !== 'replace' || confirmReplace));
    footerEl.replaceChildren(
      h('span', { class: 'muted', style: { fontSize: '11px' } }, inspection ? 'Extração validada em área isolada antes de publicar' : 'Escolha um pacote .zip para visualizar o manifesto'),
      h('div', { class: 'row' },
        h('button', { type: 'button', class: 'btn', disabled: importing, onclick: modal.close }, 'Cancelar'),
        h('button', {
          type: 'button',
          class: 'btn primary',
          disabled: !canImport,
          onclick: runImport
        }, importing ? 'Importando…' : 'Importar Projeto')
      )
    );
  };

  render();
  return modal;
}

/* ---------- Modal de Configurações: Sistema, Armazenamento, Whisper e MCP ---------- */

export function openDesktopSettings(initialTab = 'system', opts = {}) {
  closeActiveOverlay();

  let activeTab = ['system', 'storage', 'whisper', 'mcp'].includes(initialTab) ? initialTab : 'system';
  let closed = false;
  let whisperPollTimer = null;
  let busyAction = null;
  let diagnosticsResult = null;
  let mcpTestResult = null;
  let mcpPreviewKey = 'claudeDesktop';
  let settingsDraft = { ...(state.desktop.settings || {}) };
  let settingsLoaded = false;
  const selectedStorageCats = new Set(['tempRenders', 'analysisCache', 'thumbnails']);
  let storageProjectFilter = '';
  let confirmExports = false;
  let confirmBackups = false;
  let storagePreview = null;

  const tabsEl = h('div', { class: 'ds-tabs' });
  const contentEl = h('div', { class: 'stack' }, h('div', { class: 'note' }, 'Carregando informações do sistema…'));
  const body = h('div', { class: 'stack' }, tabsEl, contentEl);
  const footer = h('div', { class: 'row', style: { width: '100%', justifyContent: 'space-between' } });

  const modal = openModal({
    title: 'Configurações do Sistema',
    width: 'min(920px, 95vw)',
    body,
    footer,
    onClose: () => {
      closed = true;
      clearTimeout(whisperPollTimer);
      if (activeOverlay === modal) activeOverlay = null;
    }
  });
  modal.modal.classList.add('ds-modal');
  activeOverlay = modal;

  const scheduleWhisperPoll = () => {
    clearTimeout(whisperPollTimer);
    if (closed) return;
    const models = state.desktop.whisper?.models || [];
    if (!models.some(m => m.status === 'downloading')) return;
    whisperPollTimer = setTimeout(async () => {
      if (closed) return;
      try {
        await refreshWhisperModels();
        if (activeTab === 'whisper') renderContent();
      } catch {}
      scheduleWhisperPoll();
    }, 850);
  };

  const loadTabData = async (tab) => {
    try {
      if (tab === 'system') {
        const [depsRes, stgRes, setRes] = await Promise.all([
          refreshDesktopDependencies(),
          refreshDesktopStorage().catch(() => null),
          refreshDesktopSettings().catch(() => null)
        ]);
        if (setRes && !settingsLoaded) {
          settingsLoaded = true;
          const p = stgRes?.paths || {};
          settingsDraft = {
            projectsDir: setRes.projectsDir ?? p.projectsDir ?? '',
            assetsDir: setRes.assetsDir ?? p.assetsDir ?? '',
            cacheDir: setRes.cacheDir ?? p.cacheDir ?? '',
            exportsDir: setRes.exportsDir ?? p.exportsDir ?? '',
            obsPath: setRes.obsPath ?? '',
            blenderPath: setRes.blenderPath ?? '',
            whisperDefaultModel: setRes.whisperDefaultModel ?? 'small',
            onboardingCompleted: Boolean(setRes.onboardingCompleted)
          };
        }
        if (opts.runDiagnose) {
          opts.runDiagnose = false;
          diagnosticsResult = await api('/system/dependencies/diagnose', { method: 'POST', json: {} }).catch(e => ({ ok: false, error: e.message }));
          if (diagnosticsResult?.manifest) state.desktop.dependencies = diagnosticsResult.manifest;
          if (diagnosticsResult?.summary) state.desktop.dependencySummary = diagnosticsResult.summary;
        }
        void depsRes;
      } else if (tab === 'storage') {
        await refreshDesktopStorage();
      } else if (tab === 'whisper') {
        await refreshWhisperModels();
        scheduleWhisperPoll();
      } else if (tab === 'mcp') {
        await refreshMcpInfo();
      }
    } catch (err) {
      toast(err.message, true);
    }
    if (!closed) render();
  };

  const renderTabs = () => {
    const tabDefs = [
      ['system', 'cpu', 'Sistema e Dependências'],
      ['storage', 'folder', 'Armazenamento'],
      ['whisper', 'sparkles', 'Modelos Whisper'],
      ['mcp', 'terminal', 'Integrações MCP']
    ];
    tabsEl.replaceChildren(...tabDefs.map(([id, ic, label]) =>
      h('button', {
        class: `ds-tab${activeTab === id ? ' on' : ''}`,
        onclick: () => {
          activeTab = id;
          render();
          loadTabData(id);
        },
        html: `${desktopIcon(ic, 14)}<span>${label}</span>`
      })
    ));
  };

  const renderSystemTab = () => {
    const manifest = state.desktop.dependencies || [];
    const summary = state.desktop.dependencySummary || {
      total: manifest.length,
      ready: manifest.filter(d => d.status === 'available_compatible').length,
      warnings: manifest.filter(d => ['available_incompatible', 'not_installed', 'requires_download', 'installed_pending_verification'].includes(d.status)).length,
      failed: manifest.filter(d => d.status === 'failed').length
    };
    const storage = state.desktop.storage;
    const paths = storage?.paths || {};

    const verifyAll = async () => {
      busyAction = 'verify-all';
      renderContent();
      try {
        const res = await api('/system/dependencies/verify', { json: {} });
        state.desktop.dependencies = res.manifest || [];
        state.desktop.dependencySummary = res.summary || null;
        toast('Verificação de dependências concluída');
      } catch (err) { toast(err.message, true); }
      busyAction = null;
      if (!closed) renderContent();
    };

    const runDiagnose = async () => {
      busyAction = 'diagnose';
      renderContent();
      try {
        diagnosticsResult = await api('/system/dependencies/diagnose', { json: {} });
        if (diagnosticsResult.manifest) state.desktop.dependencies = diagnosticsResult.manifest;
        if (diagnosticsResult.summary) state.desktop.dependencySummary = diagnosticsResult.summary;
        toast('Diagnóstico completo executado');
      } catch (err) {
        diagnosticsResult = { ok: false, error: err.message };
        toast(err.message, true);
      }
      busyAction = null;
      if (!closed) renderContent();
    };

    const clearCache = async () => {
      if (!confirm('Limpar arquivos temporários e cache de frames/proxy? Seus projetos e mídias originais serão preservados.')) return;
      busyAction = 'clear-cache';
      renderContent();
      try {
        const res = await api('/system/cache/clear', { json: {} });
        const freed = res?.bytesFreed ?? res?.freedBytes;
        toast(`Cache limpo${freed ? ` (${fmtBytes(freed)} liberados)` : ''}`);
        await refreshDesktopStorage();
      } catch (err) { toast(err.message, true); }
      busyAction = null;
      if (!closed) renderContent();
    };

    const verifyOne = async id => {
      busyAction = `verify:${id}`;
      renderContent();
      try {
        const res = await api('/system/dependencies/verify', { json: { componentId: id } });
        if (res.manifest) state.desktop.dependencies = res.manifest;
        if (res.summary) state.desktop.dependencySummary = res.summary;
        toast(`Componente "${id}" verificado`);
      } catch (err) { toast(err.message, true); }
      busyAction = null;
      if (!closed) renderContent();
    };

    const repairOne = async id => {
      busyAction = `repair:${id}`;
      renderContent();
      try {
        const res = await api('/system/dependencies/repair', { json: { componentId: id } });
        if (res.manifest) state.desktop.dependencies = res.manifest;
        if (res.summary) state.desktop.dependencySummary = res.summary;
        toast(res.message || `Reparo executado para "${id}"`);
      } catch (err) { toast(err.message, true); }
      busyAction = null;
      if (!closed) renderContent();
    };

    const savePaths = async () => {
      busyAction = 'save-settings';
      renderContent();
      try {
        await saveDesktopSettings({
          projectsDir: settingsDraft.projectsDir,
          assetsDir: settingsDraft.assetsDir,
          cacheDir: settingsDraft.cacheDir,
          exportsDir: settingsDraft.exportsDir,
          obsPath: settingsDraft.obsPath,
          blenderPath: settingsDraft.blenderPath
        });
        await refreshDesktopStorage().catch(() => {});
        toast('Configurações salvas');
      } catch (err) { toast(err.message, true); }
      busyAction = null;
      if (!closed) renderContent();
    };

    const pickField = async (key, title, mode = 'folder') => {
      try {
        const filters = mode === 'file' ? [['Executáveis', ['exe', 'bat', 'cmd']]] : undefined;
        const chosen = await desktopPickPath({ mode, title, initialDir: settingsDraft[key] || paths.storageRoot || undefined, filters });
        if (!chosen) return;
        if (mode === 'folder') {
          const check = await api('/desktop/validate-dir', { json: { path: chosen, createIfMissing: true } });
          if (check?.writable === false) {
            toast('A pasta selecionada não tem permissão de escrita.', true);
            return;
          }
          settingsDraft[key] = check?.path || chosen;
          toast(`Pasta validada: ${settingsDraft[key]}`);
        } else {
          settingsDraft[key] = chosen;
        }
        renderContent();
      } catch (err) {
        toast(cleanUiErrorMessage(err, 'Não foi possível validar o caminho selecionado.'), true);
      }
    };

    const pathRow = (label, key, placeholder, mode = 'folder') => [
      h('label', {}, label),
      h('div', { class: 'ds-path-row' },
        h('input', {
          type: 'text',
          class: 'field',
          value: settingsDraft[key] || '',
          placeholder,
          oninput: e => { settingsDraft[key] = e.target.value; }
        }),
        h('button', {
          class: 'btn sm',
          onclick: () => pickField(key, `Selecionar ${label}`, mode)
        }, 'Procurar…')
      )
    ];

    const items = [
      h('div', { class: 'ds-summary' },
        h('div', { class: 'ds-pills' },
          h('span', { class: 'ds-badge info' }, isTauriDesktop() ? 'Aplicativo Desktop (Tauri)' : 'Navegador Local'),
          h('span', { class: 'ds-badge ok' }, `Prontos: ${summary.ready ?? 0}/${summary.total ?? manifest.length}`),
          summary.warnings ? h('span', { class: 'ds-badge warn' }, `Avisos: ${summary.warnings}`) : null,
          summary.failed ? h('span', { class: 'ds-badge err' }, `Falhas: ${summary.failed}`) : null
        ),
        h('div', { class: 'row', style: { flexWrap: 'wrap' } },
          h('button', { class: 'btn sm', disabled: Boolean(busyAction), onclick: verifyAll, html: `${desktopIcon('refresh', 13)} ${busyAction === 'verify-all' ? 'Verificando…' : 'Verificar novamente'}` }),
          h('button', { class: 'btn sm', disabled: Boolean(busyAction), onclick: runDiagnose }, busyAction === 'diagnose' ? 'Diagnosticando…' : 'Executar diagnóstico'),
          h('button', { class: 'btn sm', onclick: () => desktopOpenPath({ kind: 'logs', reveal: false }).catch(e => toast(e.message, true)), html: `${desktopIcon('folder', 13)} Abrir pasta de logs` }),
          h('button', { class: 'btn sm', disabled: Boolean(busyAction), onclick: clearCache }, busyAction === 'clear-cache' ? 'Limpando…' : 'Limpar cache'),
          h('button', { class: 'btn sm', onclick: () => { modal.close(); openOnboardingWizard(true); } }, 'Assistente inicial'),
          isTauriDesktop() ? h('button', { class: 'btn sm danger', onclick: async () => { if (!confirm('Reiniciar o servidor local do Creative Studio?')) return; try { await desktopRestartBackend(); toast('Backend reiniciado'); } catch (e) { toast(e.message, true); } } }, 'Reiniciar backend') : null
        )
      )
    ];

    if (diagnosticsResult) {
      const diag = diagnosticsResult.diagnostics || diagnosticsResult;
      const lines = [];
      if (Array.isArray(diag.recommendations) && diag.recommendations.length) {
        for (const r of diag.recommendations) lines.push(`• [${r.severity || 'info'}] ${r.message || r.componentId || ''}`);
      } else if (Array.isArray(diag.issues) && diag.issues.length) {
        for (const x of diag.issues) lines.push(`• ${typeof x === 'string' ? x : (x.message || x.id || JSON.stringify(x))}`);
      } else if (Array.isArray(diag.checks) && diag.checks.length) {
        for (const x of diag.checks) lines.push(`• ${x.name || x.id}: ${x.status || (x.ok ? 'OK' : 'Falhou')}${x.details ? ` — ${x.details}` : ''}`);
      }
      if (!lines.length) {
        lines.push(diag.summary || diag.message || (diagnosticsResult.ok ? 'Todos os componentes principais responderam ao diagnóstico sem erros.' : diagnosticsResult.error || 'Diagnóstico concluído com avisos.'));
      }
      if (diag.diskFreeBytes != null) {
        lines.push(`• Espaço livre no volume: ${fmtBytes(diag.diskFreeBytes)} · Plataforma: ${diag.platform || ''}/${diag.arch || ''}${diag.whisperDefaultModel ? ` · Whisper padrão: ${diag.whisperDefaultModel}` : ''}`);
      }
      items.push(h('div', { class: 'ds-diag-box' },
        h('div', { class: 'row', style: { justifyContent: 'space-between' } },
          h('strong', {}, diagnosticsResult.ok === false ? 'Resultado do diagnóstico (atenção)' : 'Resultado do diagnóstico'),
          h('button', { class: 'ib', style: { width: '22px', height: '22px' }, onclick: () => { diagnosticsResult = null; renderContent(); }, html: icon('x', 13) })
        ),
        ...lines.map(line => h('div', { class: 'muted', style: { fontSize: '11px' } }, line))
      ));
    }

    items.push(h('div', { class: 'ds-sec-title' }, 'Componentes e Dependências'));
    if (!manifest.length) {
      items.push(h('div', { class: 'note' }, 'Carregando manifesto de dependências…'));
    } else {
      items.push(h('div', { class: 'ds-dep-list' }, manifest.map(item => {
        const needsRepair = item.status !== 'available_compatible';
        const showOpen = Boolean(item.resolvedPath);
        return h('div', { class: 'ds-dep-card' },
          h('div', { class: 'ds-dep-head' },
            h('div', { class: 'ds-dep-title' },
              h('span', {}, item.name || item.id),
              depStatusBadge(item),
              tierBadge(item.sourceTier),
              item.optional ? h('span', { class: 'ds-badge opt' }, 'Opcional') : null
            ),
            h('div', { class: 'row' },
              h('button', {
                class: 'btn sm',
                disabled: Boolean(busyAction),
                onclick: () => verifyOne(item.id)
              }, busyAction === `verify:${item.id}` ? '…' : 'Verificar'),
              needsRepair ? h('button', {
                class: 'btn sm',
                disabled: Boolean(busyAction),
                onclick: () => repairOne(item.id)
              }, busyAction === `repair:${item.id}` ? 'Reparando…' : 'Reparar') : null
            )
          ),
          h('div', { class: 'ds-dep-meta' },
            h('span', {}, `Versão: ${item.detectedVersion || '—'}${item.requiredVersion ? ` (req: ${item.requiredVersion})` : ''}`),
            item.architecture ? h('span', {}, `Arq: ${item.architecture}`) : null,
            item.functionalCheckPassed === true
              ? h('span', { style: { color: 'var(--ok)' } }, 'Teste funcional OK')
              : item.functionalCheckPassed === false
                ? h('span', { style: { color: 'var(--accent)' } }, 'Verificação funcional pendente/fallback')
                : null
          ),
          item.details ? h('div', { class: 'muted', style: { fontSize: '11px' } }, item.details) : null,
          item.fallback ? h('div', { style: { fontSize: '11px', color: 'var(--faint)' } }, `Se indisponível: ${typeof item.fallback === 'string' ? item.fallback : (item.fallback.description || JSON.stringify(item.fallback))}`) : null,
          (item.resolvedPath || item.expectedPath) ? h('div', { class: 'ds-dep-path' },
            h('span', { class: 'grow' }, item.resolvedPath || `Esperado: ${item.expectedPath}`),
            showOpen ? h('button', {
              class: 'btn sm ghost',
              title: 'Revelar no Explorador',
              onclick: () => desktopOpenPath({ targetPath: item.resolvedPath, reveal: true }).catch(e => toast(e.message, true)),
              html: desktopIcon('folder', 12)
            }) : null
          ) : null
        );
      })));
    }

    items.push(h('div', { class: 'ds-sec-title', style: { marginTop: '8px' } }, 'Armazenamento e Diretórios'));
    if (storage) items.push(renderStorageBar(storage));
    items.push(h('div', { class: 'ds-form-grid' },
      ...pathRow('Projetos', 'projectsDir', paths.projectsDir || '%LOCALAPPDATA%\\CreativeStudio\\workspace\\projects'),
      ...pathRow('Biblioteca / Assets', 'assetsDir', paths.assetsDir || '%LOCALAPPDATA%\\CreativeStudio\\workspace\\assets'),
      ...pathRow('Cache', 'cacheDir', paths.cacheDir || '%LOCALAPPDATA%\\CreativeStudio\\cache'),
      ...pathRow('Exportações', 'exportsDir', paths.exportsDir || '%LOCALAPPDATA%\\CreativeStudio\\workspace\\exports'),
      ...pathRow('OBS Studio (exe)', 'obsPath', 'C:\\Program Files\\obs-studio\\bin\\64bit\\obs64.exe', 'file'),
      ...pathRow('Blender (exe)', 'blenderPath', 'C:\\Program Files\\Blender Foundation\\Blender\\blender.exe', 'file')
    ));
    items.push(h('div', { class: 'row', style: { justifyContent: 'space-between', marginTop: '4px' } },
      h('div', { class: 'row' },
        paths.appDataDir ? h('button', { class: 'btn sm', onclick: () => desktopOpenPath({ targetPath: paths.appDataDir, reveal: false }).catch(e => toast(e.message, true)), html: `${desktopIcon('folder', 13)} AppData` }) : null,
        paths.storageRoot ? h('button', { class: 'btn sm', onclick: () => desktopOpenPath({ targetPath: paths.storageRoot, reveal: false }).catch(e => toast(e.message, true)), html: `${desktopIcon('folder', 13)} Workspace` }) : null
      ),
      h('button', { class: 'btn primary', disabled: busyAction === 'save-settings', onclick: savePaths },
        busyAction === 'save-settings' ? 'Salvando…' : 'Salvar configurações')
    ));
    return items;
  };

  const renderWhisperTab = () => {
    const data = state.desktop.whisper;
    const models = data?.models || [];
    const defaultId = data?.defaultModel || state.desktop.settings?.whisperDefaultModel || 'small';

    const startDownload = async id => {
      try {
        await api(`/whisper/models/${encodeURIComponent(id)}/download`, { json: {} });
        toast(`Download do modelo "${id}" iniciado`);
        await refreshWhisperModels();
        scheduleWhisperPoll();
        if (!closed) renderContent();
      } catch (err) { toast(err.message, true); }
    };

    const cancelDownload = async id => {
      try {
        await api(`/whisper/models/${encodeURIComponent(id)}/cancel`, { json: {} });
        toast(`Download de "${id}" cancelado`);
        await refreshWhisperModels();
        if (!closed) renderContent();
      } catch (err) { toast(err.message, true); }
    };

    const setDefault = async id => {
      try {
        await api('/whisper/models/default', { json: { modelId: id } });
        toast(`Modelo padrão definido para "${id}"`);
        await refreshWhisperModels();
        if (!closed) renderContent();
      } catch (err) { toast(err.message, true); }
    };

    const deleteModel = async m => {
      if (!confirm(`Excluir os arquivos locais do modelo "${m.name || m.id}"?`)) return;
      try {
        await api(`/whisper/models/${encodeURIComponent(m.id)}`, { method: 'DELETE' });
        toast(`Modelo "${m.id}" removido`);
        await refreshWhisperModels();
        if (!closed) renderContent();
      } catch (err) { toast(err.message, true); }
    };

    const items = [
      h('div', { class: 'ds-summary' },
        h('div', { class: 'note', style: { margin: 0, maxWidth: '640px' } },
          'Transcrição e legendagem local com Faster-Whisper (GPU CUDA quando disponível, com fallback automático para CPU int8). Modelos já existentes no cache do HuggingFace são detectados e reutilizados automaticamente.'),
        h('button', { class: 'btn sm', onclick: () => loadTabData('whisper'), html: `${desktopIcon('refresh', 13)} Atualizar` })
      )
    ];

    if (!models.length) {
      items.push(h('div', { class: 'note' }, 'Nenhum modelo retornado por /api/whisper/models.'));
      return items;
    }

    items.push(...models.map(m => {
      const [statusLabel, tone, isReady] = whisperStatusInfo(m);
      const isDef = Boolean(m.isDefault || m.id === defaultId);
      const isDl = String(m.status || '').toLowerCase() === 'downloading';
      const hfReused = isHfReused(m);
      const pct = Math.max(0, Math.min(100, Number(m.downloadProgress?.percent) || 0));
      const dlText = m.downloadProgress?.totalBytes
        ? `${pct.toFixed(1)}% · ${fmtBytes(m.downloadProgress.bytesDownloaded)} / ${fmtBytes(m.downloadProgress.totalBytes)}`
        : `${pct.toFixed(1)}%`;

      return h('div', { class: `ds-whisper-card${isDef ? ' def' : ''}` },
        h('div', { class: 'ds-dep-head' },
          h('div', { class: 'ds-dep-title' },
            h('span', {}, m.name || m.id),
            h('span', { class: 'ds-badge tier' }, m.sizeLabel || fmtBytes(m.sizeBytes)),
            h('span', { class: `ds-badge ${tone}` }, statusLabel),
            isDef ? h('span', { class: 'ds-badge info' }, 'Padrão') : null,
            m.id === 'small' ? h('span', { class: 'ds-badge ok' }, 'Recomendado') : null,
            hfReused ? h('span', { class: 'ds-badge ok' }, 'Reutilizado do cache HF') : null
          ),
          h('div', { class: 'row' },
            isDl ? h('button', { class: 'btn sm danger', onclick: () => cancelDownload(m.id) }, 'Cancelar') : null,
            !isDl && !isReady ? h('button', { class: 'btn sm primary', onclick: () => startDownload(m.id) }, 'Baixar') : null,
            isReady && !isDef ? h('button', { class: 'btn sm', onclick: () => setDefault(m.id) }, 'Definir padrão') : null,
            isReady && m.path ? h('button', { class: 'btn sm', title: 'Abrir pasta do modelo', onclick: () => desktopOpenPath({ targetPath: m.path, reveal: false }).catch(e => toast(e.message, true)), html: desktopIcon('folder', 13) }) : null,
            isReady ? h('button', { class: 'btn sm danger', onclick: () => deleteModel(m) }, 'Excluir') : null
          )
        ),
        h('div', { class: 'muted', style: { fontSize: '11.5px' } }, m.description || WHISPER_HINTS[m.id] || ''),
        isDl ? h('div', { class: 'stack', style: { gap: '4px' } },
          h('div', { class: 'progress', style: { height: '6px' } }, h('i', { style: { width: `${pct}%` } })),
          h('div', { class: 'muted mono', style: { fontSize: '10.5px' } }, dlText)
        ) : null,
        m.path ? h('div', { class: 'ds-dep-path' }, m.path) : null
      );
    }));

    return items;
  };

  const renderMcpTab = () => {
    const info = state.desktop.mcp || {};
    const httpUrl = info.httpUrl || `${window.location.origin}/mcp`;
    const devCmdText = formatDevCommand(info.devCommand);
    const stdioPath = info.stdioLauncher || devCmdText || 'creative-studio-mcp.exe';
    const clients = info.clients || {};
    const ops = info.recentOperations || [];

    const copyClient = (key, label) => {
      mcpPreviewKey = key;
      const snippet = formatClientSnippet(clients[key]);
      if (!snippet) return toast(`Snippet "${label}" indisponível`, true);
      copyText(snippet, `Configuração ${label} copiada`);
      renderContent();
    };

    const runTest = async () => {
      busyAction = 'mcp-test';
      renderContent();
      try {
        mcpTestResult = await api('/mcp/test-connection', { json: {} });
        toast(mcpTestResult.ok ? 'Conexão MCP verificada com sucesso' : (mcpTestResult.error || 'Falha no teste MCP'), !mcpTestResult.ok);
      } catch (err) {
        mcpTestResult = { ok: false, error: err.message };
        toast(err.message, true);
      }
      busyAction = null;
      if (!closed) renderContent();
    };

    const previewText = formatClientSnippet(clients[mcpPreviewKey] || clients.genericStdio || clients.claudeDesktop);

    const items = [
      h('div', { class: 'ds-summary' },
        h('div', { class: 'stack', style: { gap: '4px' } },
          h('div', { class: 'ds-pills' },
            h('span', { class: 'ds-badge ok' }, `${info.toolCount || 104} ferramentas MCP`),
            h('span', { class: 'ds-badge info' }, 'Streamable HTTP + stdio')
          ),
          h('div', { class: 'muted', style: { fontSize: '11.5px' } }, 'HTTP: ', h('code', { class: 'mono' }, httpUrl)),
          h('div', { class: 'muted', style: { fontSize: '11.5px' } }, 'stdio: ', h('code', { class: 'mono' }, stdioPath)),
          devCmdText && devCmdText !== stdioPath ? h('div', { class: 'muted', style: { fontSize: '11px' } }, 'Dev: ', h('code', { class: 'mono' }, devCmdText)) : null
        ),
        h('div', { class: 'row', style: { flexWrap: 'wrap' } },
          h('button', { class: 'btn sm', onclick: () => copyText(httpUrl, 'URL Streamable HTTP copiada'), html: `${desktopIcon('copy', 13)} Copiar URL HTTP` }),
          h('button', { class: 'btn sm primary', disabled: busyAction === 'mcp-test', onclick: runTest },
            busyAction === 'mcp-test' ? 'Testando…' : 'Testar conexão MCP')
        )
      ),
      h('div', { class: 'row', style: { flexWrap: 'wrap' } },
        h('button', { class: `btn sm${mcpPreviewKey === 'claudeDesktop' ? ' primary' : ''}`, onclick: () => copyClient('claudeDesktop', 'Claude Desktop'), html: `${desktopIcon('copy', 13)} Copiar config Claude Desktop` }),
        h('button', { class: `btn sm${mcpPreviewKey === 'codex' ? ' primary' : ''}`, onclick: () => copyClient('codex', 'Codex'), html: `${desktopIcon('copy', 13)} Copiar config Codex` }),
        h('button', { class: `btn sm${mcpPreviewKey === 'genericStdio' ? ' primary' : ''}`, onclick: () => copyClient('genericStdio', 'MCP genérica'), html: `${desktopIcon('copy', 13)} Copiar config MCP genérica` }),
        clients.genericHttp ? h('button', { class: `btn sm${mcpPreviewKey === 'genericHttp' ? ' primary' : ''}`, onclick: () => copyClient('genericHttp', 'MCP HTTP'), html: `${desktopIcon('copy', 13)} Copiar config HTTP` }) : null
      )
    ];

    if (mcpTestResult) {
      items.push(h('div', { class: 'ds-diag-box' },
        h('div', { class: 'row', style: { justifyContent: 'space-between' } },
          h('strong', { style: { color: mcpTestResult.ok ? 'var(--ok)' : 'var(--danger)' } },
            mcpTestResult.ok ? 'Teste de Conexão MCP: OK' : 'Teste de Conexão MCP: Falhou'),
          h('span', { class: 'ds-badge tier' }, mcpTestResult.toolCount ? `${mcpTestResult.toolCount} tools` : (mcpTestResult.latencyMs != null ? `${mcpTestResult.latencyMs}ms` : ''))
        ),
        h('div', { class: 'muted', style: { fontSize: '11px' } }, formatMcpTestSummary(mcpTestResult))
      ));
    }

    if (previewText) {
      items.push(
        h('div', { class: 'ds-sec-title' }, `Pré-visualização (${mcpPreviewKey})`),
        h('pre', { class: 'ds-code' }, previewText)
      );
    }

    items.push(h('div', { class: 'ds-sec-title' }, `Operações MCP recentes (${ops.length})`));
    if (!ops.length) {
      items.push(h('div', { class: 'note' }, 'Nenhuma operação MCP registrada ainda nesta sessão.'));
    } else {
      items.push(h('div', { class: 'ds-ops-list' }, ops.slice(0, 20).map(op =>
        h('div', { class: 'ds-op-row' },
          h('div', { class: 'grow', style: { minWidth: 0 } },
            h('strong', { class: 'mono', style: { color: 'var(--accent)' } }, op.tool || op.name || 'mcp_tool'),
            ' · ',
            h('span', { class: 'muted' }, op.summary || op.message || op.client || '')
          ),
          h('span', { class: 'muted mono', style: { fontSize: '10px', whiteSpace: 'nowrap' } },
            op.timestamp ? new Date(op.timestamp).toLocaleTimeString() : (op.client || ''))
        )
      )));
    }
    return items;
  };

  const renderStorageTab = () => {
    const storage = state.desktop.storage;
    if (!storage) {
      return [
        h('div', { class: 'note' }, 'Carregando diagnóstico de armazenamento…'),
        h('div', { class: 'row' },
          h('button', { type: 'button', class: 'btn sm', onclick: () => loadTabData('storage') }, 'Tentar novamente')
        )
      ];
    }

    const categories = storage.categories || {};
    const breakdown = storage.projectsBreakdown || [];
    const paths = storage.paths || {};
    const selectedList = STORAGE_CAT_ORDER.filter(k => {
      const cat = categories[k];
      return cat && !cat.protected && cat.cleanable && selectedStorageCats.has(k);
    });
    const needsConfirmExports = selectedList.includes('exports') && !confirmExports;
    const needsConfirmBackups = selectedList.includes('backups') && !confirmBackups;
    const missingConfirm = needsConfirmExports || needsConfirmBackups;

    const buildPayload = () => ({
      categories: selectedList,
      projectIds: storageProjectFilter ? [storageProjectFilter] : undefined,
      confirmExports: Boolean(confirmExports),
      confirmBackups: Boolean(confirmBackups)
    });

    const runPreview = async () => {
      if (!selectedList.length || busyAction) return;
      busyAction = 'storage-preview';
      renderContent();
      try {
        storagePreview = await api('/system/storage/cleanup-preview', { method: 'POST', json: buildPayload() });
      } catch (err) {
        toast(err.message, true);
      }
      busyAction = null;
      if (!closed) renderContent();
    };

    const runCleanup = () => {
      if (!selectedList.length || missingConfirm || busyAction) return;
      const previewText = storagePreview
        ? `Serão removidos ${storagePreview.totalFilesToDelete} arquivo(s) (${fmtBytes(storagePreview.totalBytesToFree)}).`
        : 'A limpeza removerá apenas caches temporários e itens selecionados fora de projetos em execução.';
      openConfirmModal({
        title: 'Executar Limpeza Segura',
        message: 'Confirmar remoção dos arquivos temporários e categorias selecionadas?',
        detail: `${previewText} Mídias originais de projetos e modelos Whisper permanecem protegidos.`,
        danger: selectedList.includes('exports') || selectedList.includes('backups'),
        confirmLabel: 'Limpar agora',
        onConfirm: async () => {
          busyAction = 'storage-cleanup';
          if (!closed) renderContent();
          try {
            const res = await api('/system/storage/cleanup', { method: 'POST', json: buildPayload() });
            storagePreview = null;
            state.desktop.storage = {
              ...(state.desktop.storage || {}),
              usage: res.usage || state.desktop.storage?.usage,
              categories: res.categories || state.desktop.storage?.categories,
              projectsBreakdown: res.projectsBreakdown || state.desktop.storage?.projectsBreakdown
            };
            toast(`Limpeza concluída: ${res.filesRemoved || 0} arquivo(s), ${fmtBytes(res.bytesFreed || 0)} liberados`);
            await refreshDesktopStorage().catch(() => {});
          } finally {
            busyAction = null;
            if (!closed) renderContent();
          }
        }
      });
    };

    const selectPreset = keys => {
      selectedStorageCats.clear();
      keys.forEach(k => selectedStorageCats.add(k));
      if (!selectedStorageCats.has('exports')) confirmExports = false;
      if (!selectedStorageCats.has('backups')) confirmBackups = false;
      storagePreview = null;
      renderContent();
    };

    const safetyBadge = cat => {
      if (cat.protected || !cat.cleanable) {
        return h('span', { class: 'st-badge st-protected' }, 'Protegido');
      }
      if (cat.requiresConfirmFlag) {
        return h('span', { class: 'st-badge st-confirm' }, 'Requer confirmação');
      }
      return h('span', { class: 'st-badge st-clean' }, 'Limpeza segura');
    };

    const items = [
      h('div', { class: 'ds-sec-title' },
        h('span', {}, 'Armazenamento em 8 Categorias'),
        h('div', { class: 'row' },
          paths.storageRoot ? h('button', {
            type: 'button',
            class: 'btn sm',
            onclick: () => desktopOpenPath({ kind: 'workspace', targetPath: paths.storageRoot, reveal: false }).catch(err => toast(cleanUiErrorMessage(err), true)),
            html: `${desktopIcon('folder', 13)} Abrir Workspace`
          }) : null,
          h('button', {
            type: 'button',
            class: 'btn sm',
            disabled: Boolean(busyAction),
            onclick: () => { storagePreview = null; loadTabData('storage'); },
            html: `${desktopIcon('refresh', 13)} Atualizar`
          })
        )
      ),
      renderStorageCategoriesBar(storage),
      h('div', { class: 'ds-sec-title' },
        h('span', {}, 'Seleção de Limpeza Segura'),
        h('div', { class: 'row' },
          h('button', {
            type: 'button',
            class: 'btn sm',
            disabled: Boolean(busyAction),
            onclick: () => selectPreset(['tempRenders', 'analysisCache', 'thumbnails'])
          }, 'Caches leves'),
          h('button', {
            type: 'button',
            class: 'btn sm',
            disabled: Boolean(busyAction),
            onclick: () => selectPreset(['tempRenders', 'analysisCache', 'thumbnails', 'proxies'])
          }, 'Todos os caches seguros')
        )
      ),
      h('div', { class: 'st-scope-row' },
        h('label', { class: 'row', style: { flex: '1', minWidth: '220px' } },
          h('span', { class: 'muted', style: { fontSize: '11px', whiteSpace: 'nowrap' } }, 'Escopo do projeto:'),
          h('select', {
            class: 'field',
            disabled: Boolean(busyAction),
            onchange: e => { storageProjectFilter = e.target.value; storagePreview = null; renderContent(); }
          },
          h('option', { value: '', selected: !storageProjectFilter }, 'Todos os projetos e caches globais'),
          breakdown.map(p => h('option', { value: p.id, selected: storageProjectFilter === p.id }, `${p.title} (${fmtBytes(p.totalBytes)})`)))
        )
      ),
      h('div', { class: 'st-cat-list' },
        STORAGE_CAT_ORDER.map(key => {
          const cat = categories[key];
          if (!cat) return null;
          const isProtected = Boolean(cat.protected || !cat.cleanable);
          const isChecked = !isProtected && selectedStorageCats.has(key);
          return h('label', { class: `st-cat-item${isProtected ? ' is-protected' : ''}${isChecked ? ' is-selected' : ''}` },
            h('input', {
              type: 'checkbox',
              checked: isChecked,
              disabled: isProtected || Boolean(busyAction),
              onchange: e => {
                if (e.target.checked) selectedStorageCats.add(key);
                else {
                  selectedStorageCats.delete(key);
                  if (key === 'exports') confirmExports = false;
                  if (key === 'backups') confirmBackups = false;
                }
                storagePreview = null;
                renderContent();
              }
            }),
            h('span', { class: 'st-cat-dot', style: { background: STORAGE_CAT_COLORS[key] || '#555' } }),
            h('div', { class: 'st-cat-info' },
              h('div', { class: 'st-cat-head' },
                h('strong', {}, cat.label || key),
                safetyBadge(cat)
              ),
              h('div', { class: 'st-cat-desc' }, cat.description || '')
            ),
            h('div', { class: 'st-cat-size' },
              h('strong', { class: 'mono' }, fmtBytes(cat.bytes || 0)),
              h('span', { class: 'muted' }, `${cat.fileCount || 0} arq.`)
            )
          );
        })
      )
    ];

    if (selectedList.includes('exports') || selectedList.includes('backups')) {
      items.push(h('div', { class: 'st-confirm-box' },
        h('strong', {}, 'Confirmação explícita necessária para categorias sensíveis'),
        selectedList.includes('exports') ? h('label', { class: 'pm-check-row' },
          h('input', {
            type: 'checkbox',
            checked: confirmExports,
            disabled: Boolean(busyAction),
            onchange: e => { confirmExports = e.target.checked; storagePreview = null; renderContent(); }
          }),
          h('span', {}, 'Confirmo a remoção de vídeos exportados e pacotes .zip nas pastas selecionadas.')
        ) : null,
        selectedList.includes('backups') ? h('label', { class: 'pm-check-row' },
          h('input', {
            type: 'checkbox',
            checked: confirmBackups,
            disabled: Boolean(busyAction),
            onchange: e => { confirmBackups = e.target.checked; storagePreview = null; renderContent(); }
          }),
          h('span', {}, 'Confirmo a limpeza de revisões/snapshots automáticos excedentes (preserva snapshots manuais e os 5 mais recentes).')
        ) : null
      ));
    }

    items.push(h('div', { class: 'st-actions-bar' },
      h('span', { class: 'muted', style: { fontSize: '11px' } },
        !selectedList.length
          ? 'Selecione ao menos uma categoria limpa para simular ou executar.'
          : missingConfirm
            ? 'Marque as confirmações explícitas acima para incluir Exportações/Backups.'
            : `${selectedList.length} categoria(s) selecionada(s). Projetos em renderização ativa são preservados automaticamente.`
      ),
      h('div', { class: 'row' },
        h('button', {
          type: 'button',
          class: 'btn',
          disabled: !selectedList.length || Boolean(busyAction),
          onclick: runPreview
        }, busyAction === 'storage-preview' ? 'Simulando…' : 'Simular Limpeza (Dry-Run)'),
        h('button', {
          type: 'button',
          class: 'btn primary',
          disabled: !selectedList.length || missingConfirm || Boolean(busyAction),
          onclick: runCleanup
        }, busyAction === 'storage-cleanup' ? 'Limpando…' : 'Executar Limpeza Segura')
      )
    ));

    if (storagePreview) {
      const catSummary = Object.entries(storagePreview.byCategory || {}).map(([k, v]) => {
        const label = categories[k]?.label || k;
        return `${label}: ${v.files} arq. (${fmtBytes(v.bytes)})`;
      });
      const sample = storagePreview.sampleFiles || [];
      items.push(h('div', { class: 'st-preview-card' },
        h('div', { class: 'st-preview-head' },
          h('strong', {}, `Prévia Dry-Run: ${storagePreview.totalFilesToDelete || 0} arquivo(s) · ${fmtBytes(storagePreview.totalBytesToFree || 0)} a liberar`),
          h('button', {
            type: 'button',
            class: 'ib',
            style: { width: '22px', height: '22px' },
            onclick: () => { storagePreview = null; renderContent(); },
            html: icon('x', 12)
          })
        ),
        catSummary.length ? h('div', { class: 'muted', style: { fontSize: '11px' } }, catSummary.join(' · ')) : null,
        (storagePreview.skippedActiveProjects || []).length
          ? h('div', { class: 'pm-alert warn' }, `Projetos ativos ignorados por segurança: ${storagePreview.skippedActiveProjects.join(', ')}`)
          : null,
        (storagePreview.blockedCategories || []).length
          ? h('div', { class: 'pm-alert warn' }, storagePreview.blockedCategories.map(b => b.reason).join(' '))
          : null,
        sample.length
          ? h('div', { class: 'st-preview-samples' },
              sample.slice(0, 12).map(s => h('div', { class: 'st-sample-row' },
                h('span', { class: 'mono truncate' }, s.name || s.path),
                h('span', { class: 'muted' }, s.reason || s.category),
                h('span', { class: 'mono' }, fmtBytes(s.bytes || 0))
              )),
              sample.length > 12 ? h('div', { class: 'muted', style: { fontSize: '10.5px', paddingTop: '4px' } }, `+ ${sample.length - 12} arquivo(s) adicionais…`) : null
            )
          : h('div', { class: 'muted', style: { fontSize: '11px' } }, 'Nenhum arquivo elegível encontrado para os critérios selecionados.')
      ));
    }

    items.push(h('div', { class: 'ds-sec-title' },
      h('span', {}, `Uso por Projeto (${breakdown.length})`),
      h('span', { class: 'muted', style: { fontWeight: 400, textTransform: 'none', letterSpacing: 0 } }, 'Ordenado por tamanho total em disco')
    ));

    if (!breakdown.length) {
      items.push(h('div', { class: 'note' }, 'Nenhum projeto encontrado na pasta de projetos.'));
    } else {
      items.push(h('div', { class: 'st-proj-table-wrap' },
        h('table', { class: 'st-proj-table' },
          h('thead', {},
            h('tr', {},
              h('th', {}, 'Projeto'),
              h('th', {}, 'Mídias'),
              h('th', {}, 'Proxies'),
              h('th', {}, 'Thumbs'),
              h('th', {}, 'Cache/Temp'),
              h('th', {}, 'Exports/Backups'),
              h('th', {}, 'Total')
            )
          ),
          h('tbody', {},
            breakdown.map(row => h('tr', {
              class: storageProjectFilter === row.id ? 'is-focused' : '',
              onclick: () => {
                storageProjectFilter = storageProjectFilter === row.id ? '' : row.id;
                storagePreview = null;
                renderContent();
              },
              title: 'Clique para filtrar a limpeza por este projeto'
            },
              h('td', {},
                h('div', { class: 'st-proj-cell' },
                  h('strong', {}, row.title || row.id),
                  row.missingMediaCount > 0 ? h('span', { class: 'st-miss-pill' }, `${row.missingMediaCount} ausente(s)`) : null
                )
              ),
              h('td', { class: 'mono' }, fmtBytes(row.mediaBytes || 0)),
              h('td', { class: 'mono' }, fmtBytes(row.proxiesBytes || 0)),
              h('td', { class: 'mono' }, fmtBytes(row.thumbnailsBytes || 0)),
              h('td', { class: 'mono' }, fmtBytes((row.analysisBytes || 0) + (row.tempBytes || 0))),
              h('td', { class: 'mono' }, fmtBytes((row.exportsBytes || 0) + (row.backupsBytes || 0))),
              h('td', { class: 'mono' }, h('strong', {}, fmtBytes(row.totalBytes || 0)))
            ))
          )
        )
      ));
    }

    return items;
  };

  const renderContent = () => {
    const fn = activeTab === 'storage'
      ? renderStorageTab
      : activeTab === 'whisper'
        ? renderWhisperTab
        : activeTab === 'mcp'
          ? renderMcpTab
          : renderSystemTab;
    contentEl.replaceChildren(...fn().filter(Boolean));
  };

  const renderFooter = () => {
    footer.replaceChildren(
      h('span', { class: 'muted', style: { fontSize: '11px' } }, 'Creative Studio Desktop · Runtime Local Autossuficiente'),
      h('button', { class: 'btn', onclick: modal.close }, 'Fechar')
    );
  };

  const render = () => {
    renderTabs();
    renderContent();
    renderFooter();
  };

  render();
  loadTabData(activeTab);
}

/* ---------- Assistente de Primeiro Uso (Onboarding Wizard, 5 passos) ---------- */

export function openOnboardingWizard(force = false) {
  closeActiveOverlay();

  let step = 1;
  let closed = false;
  let whisperPollTimer = null;
  let mcpTestResult = null;
  let saving = false;
  let draft = { ...(state.desktop.settings || {}) };

  const stepsMeta = [
    [1, '1. Boas-vindas'],
    [2, '2. Componentes'],
    [3, '3. Whisper'],
    [4, '4. Diretórios'],
    [5, '5. MCP & Concluir']
  ];

  const stepsEl = h('div', { class: 'ob-steps' });
  const contentEl = h('div', { class: 'stack' });
  const body = h('div', { class: 'stack' }, stepsEl, contentEl);
  const footer = h('div', { class: 'row', style: { width: '100%', justifyContent: 'space-between' } });

  const dismissSession = () => {
    try { sessionStorage.setItem('cs.onboarding.dismissed', '1'); } catch {}
  };

  const modal = openModal({
    title: 'Assistente Inicial — Creative Studio Desktop',
    width: 'min(760px, 94vw)',
    body,
    footer,
    onClose: () => {
      closed = true;
      clearTimeout(whisperPollTimer);
      if (!force) dismissSession();
      if (activeOverlay === modal) activeOverlay = null;
    }
  });
  modal.modal.classList.add('ob-modal');
  activeOverlay = modal;

  const scheduleWhisperPoll = () => {
    clearTimeout(whisperPollTimer);
    if (closed) return;
    const models = state.desktop.whisper?.models || [];
    if (!models.some(m => m.status === 'downloading')) return;
    whisperPollTimer = setTimeout(async () => {
      if (closed) return;
      try {
        await refreshWhisperModels();
        if (step === 3) render();
      } catch {}
      scheduleWhisperPoll();
    }, 850);
  };

  const loadStepData = async targetStep => {
    try {
      if (targetStep === 1 || targetStep === 4) {
        const [setRes, stgRes] = await Promise.all([
          refreshDesktopSettings().catch(() => null),
          refreshDesktopStorage().catch(() => null)
        ]);
        const p = stgRes?.paths || {};
        draft = {
          projectsDir: draft.projectsDir || setRes?.projectsDir || p.projectsDir || '',
          assetsDir: draft.assetsDir || setRes?.assetsDir || p.assetsDir || '',
          cacheDir: draft.cacheDir || setRes?.cacheDir || p.cacheDir || '',
          exportsDir: draft.exportsDir || setRes?.exportsDir || p.exportsDir || '',
          whisperDefaultModel: draft.whisperDefaultModel || setRes?.whisperDefaultModel || 'small'
        };
      }
      if (targetStep === 2) {
        await refreshDesktopDependencies();
      }
      if (targetStep === 3) {
        await refreshWhisperModels();
        scheduleWhisperPoll();
      }
      if (targetStep === 5) {
        await refreshMcpInfo();
      }
    } catch {}
    if (!closed) render();
  };

  const completeOnboarding = async (skipMessage = false) => {
    if (saving) return;
    saving = true;
    renderFooter();
    try {
      await saveDesktopSettings({
        ...draft,
        onboardingCompleted: true
      });
      dismissSession();
      if (!skipMessage) toast('Creative Studio Desktop pronto para uso!');
      modal.close();
    } catch (err) {
      toast(err.message, true);
      saving = false;
      if (!closed) renderFooter();
    }
  };

  const renderStepBody = () => {
    if (step === 1) {
      return [
        h('div', { class: 'ob-hero' },
          h('h3', {}, 'Bem-vindo ao Creative Studio Desktop'),
          h('p', {}, 'Seu estúdio de edição multicamadas offline, renderização acelerada, transcrição local com Whisper e servidor MCP universal está configurado e pronto para trabalhar localmente sem depender de nuvem.')
        ),
        h('div', { class: 'ob-features' },
          h('div', { class: 'ob-feat' }, h('b', {}, 'Editor NLE + Motion 2D/3D'), h('span', {}, 'Timeline multicamadas, compositor em tempo real, chroma key, keyframes e templates HTML/3D.')),
          h('div', { class: 'ob-feat' }, h('b', {}, 'Motor Local (FFmpeg + GPU)'), h('span', {}, 'Runtime empacotado com suporte a NVENC quando disponível e fallback automático em CPU.')),
          h('div', { class: 'ob-feat' }, h('b', {}, 'Transcrição Offline Whisper'), h('span', {}, 'Legendas automáticas e busca por fala rodando localmente sem custos de API.')),
          h('div', { class: 'ob-feat' }, h('b', {}, 'Agentes via MCP Universal'), h('span', {}, 'Conecte Claude Desktop, Codex ou qualquer cliente MCP via HTTP ou launcher stdio nativo.'))
        )
      ];
    }

    if (step === 2) {
      const manifest = state.desktop.dependencies || [];
      const coreIds = ['node_runtime', 'ffmpeg', 'ffprobe', 'canvas_compositor', 'python_runtime', 'faster_whisper', 'mcp_server', 'webview2'];
      const filtered = manifest.filter(m => coreIds.includes(m.id));
      const shown = filtered.length ? filtered : manifest;

      return [
        h('div', { class: 'ds-summary' },
          h('span', { class: 'muted' }, 'Verificação automática do motor local, aceleração de vídeo, Python/Whisper e servidor MCP.'),
          h('button', {
            class: 'btn sm',
            onclick: async () => {
              try {
                const res = await api('/system/dependencies/verify', { json: {} });
                state.desktop.dependencies = res.manifest || [];
                state.desktop.dependencySummary = res.summary || null;
                render();
              } catch (e) { toast(e.message, true); }
            },
            html: `${desktopIcon('refresh', 13)} Reverificar`
          })
        ),
        shown.length
          ? h('div', { class: 'ds-dep-list' }, shown.map(item =>
              h('div', { class: 'ds-dep-card' },
                h('div', { class: 'ds-dep-head' },
                  h('div', { class: 'ds-dep-title' },
                    h('span', {}, item.name || item.id),
                    depStatusBadge(item),
                    tierBadge(item.sourceTier)
                  ),
                  item.status !== 'available_compatible'
                    ? h('button', {
                        class: 'btn sm',
                        onclick: async () => {
                          try {
                            const r = await api('/system/dependencies/repair', { json: { componentId: item.id } });
                            if (r.manifest) state.desktop.dependencies = r.manifest;
                            toast(r.message || 'Reparo concluído');
                            render();
                          } catch (e) { toast(e.message, true); }
                        }
                      }, 'Reparar')
                    : null
                ),
                item.details ? h('div', { class: 'muted', style: { fontSize: '11px' } }, item.details) : null
              )
            ))
          : h('div', { class: 'note' }, 'Verificando componentes instalados…')
      ];
    }

    if (step === 3) {
      const models = state.desktop.whisper?.models || [];
      const def = draft.whisperDefaultModel || state.desktop.whisper?.defaultModel || 'small';
      return [
        h('div', { class: 'note', style: { margin: 0 } }, 'Escolha o modelo Faster-Whisper padrão para legendas e transcrição. Se você já baixou algum modelo no HuggingFace, ele é reutilizado automaticamente.'),
        models.length
          ? models.map(m => {
              const [label, tone, isReady] = whisperStatusInfo(m);
              const isDl = String(m.status || '').toLowerCase() === 'downloading';
              const hfReused = isHfReused(m);
              const isDef = m.id === def || m.isDefault;
              const pct = Math.max(0, Math.min(100, Number(m.downloadProgress?.percent) || 0));
              return h('div', { class: `ds-whisper-card${isDef ? ' def' : ''}` },
                h('div', { class: 'ds-dep-head' },
                  h('div', { class: 'ds-dep-title' },
                    h('span', {}, m.name || m.id),
                    h('span', { class: 'ds-badge tier' }, m.sizeLabel || fmtBytes(m.sizeBytes)),
                    h('span', { class: `ds-badge ${tone}` }, label),
                    isDef ? h('span', { class: 'ds-badge info' }, 'Selecionado') : null,
                    hfReused ? h('span', { class: 'ds-badge ok' }, 'Reutilizado do cache HF') : null
                  ),
                  h('div', { class: 'row' },
                    isDl ? h('button', { class: 'btn sm danger', onclick: async () => { await api(`/whisper/models/${m.id}/cancel`, { json: {} }); await refreshWhisperModels(); render(); } }, 'Cancelar') : null,
                    !isDl && !isReady ? h('button', { class: 'btn sm primary', onclick: async () => { await api(`/whisper/models/${m.id}/download`, { json: {} }); await refreshWhisperModels(); scheduleWhisperPoll(); render(); } }, 'Baixar') : null,
                    isReady && !isDef ? h('button', { class: 'btn sm', onclick: async () => { draft.whisperDefaultModel = m.id; await api('/whisper/models/default', { json: { modelId: m.id } }); await refreshWhisperModels(); render(); } }, 'Usar este') : null
                  )
                ),
                h('div', { class: 'muted', style: { fontSize: '11px' } }, m.description || WHISPER_HINTS[m.id] || ''),
                isDl ? h('div', { class: 'progress', style: { height: '6px' } }, h('i', { style: { width: `${pct}%` } })) : null
              );
            })
          : h('div', { class: 'note' }, 'Consultando catálogo de modelos Whisper…')
      ];
    }

    if (step === 4) {
      const paths = state.desktop.storage?.paths || {};
      const pickDir = async (key, title) => {
        try {
          const chosen = await desktopPickPath({ mode: 'folder', title, initialDir: draft[key] || paths.storageRoot });
          if (!chosen) return;
          const check = await api('/desktop/validate-dir', { json: { path: chosen, createIfMissing: true } });
          if (check?.writable === false) {
            toast('A pasta selecionada não tem permissão de escrita.', true);
            return;
          }
          draft[key] = check?.path || chosen;
          toast(`Pasta validada: ${draft[key]}`);
          render();
        } catch (err) {
          toast(cleanUiErrorMessage(err, 'Não foi possível validar a pasta selecionada.'), true);
        }
      };
      const row = (label, key, fb) => [
        h('label', {}, label),
        h('div', { class: 'ds-path-row' },
          h('input', { type: 'text', class: 'field', value: draft[key] || fb || '', oninput: e => { draft[key] = e.target.value; } }),
          h('button', { class: 'btn sm', onclick: () => pickDir(key, label) }, 'Procurar…')
        )
      ];
      return [
        h('div', { class: 'note', style: { margin: 0 } }, `Seus projetos, mídias importadas e exportações ficam salvos localmente em ${paths.storageRoot || '%LOCALAPPDATA%\\CreativeStudio\\workspace'}.`),
        state.desktop.storage ? renderStorageBar(state.desktop.storage) : null,
        h('div', { class: 'ds-form-grid' },
          ...row('Projetos', 'projectsDir', paths.projectsDir),
          ...row('Biblioteca / Assets', 'assetsDir', paths.assetsDir),
          ...row('Cache temporário', 'cacheDir', paths.cacheDir),
          ...row('Exportações', 'exportsDir', paths.exportsDir)
        )
      ];
    }

    // Step 5: MCP & Concluir
    const info = state.desktop.mcp || {};
    const httpUrl = info.httpUrl || `${window.location.origin}/mcp`;
    const clients = info.clients || {};
    return [
      h('div', { class: 'ds-summary' },
        h('div', { class: 'stack', style: { gap: '4px' } },
          h('div', { class: 'ds-pills' },
            h('span', { class: 'ds-badge ok' }, `${info.toolCount || 104} ferramentas MCP prontas`),
            h('span', { class: 'ds-badge info' }, 'Claude Desktop · Codex · stdio/HTTP')
          ),
          h('div', { class: 'muted', style: { fontSize: '11.5px' } }, 'HTTP: ', h('code', { class: 'mono' }, httpUrl)),
          h('div', { class: 'muted', style: { fontSize: '11.5px' } }, 'stdio: ', h('code', { class: 'mono' }, info.stdioLauncher || formatDevCommand(info.devCommand) || 'creative-studio-mcp.exe'))
        ),
        h('button', {
          class: 'btn sm',
          onclick: async () => {
            try {
              mcpTestResult = await api('/mcp/test-connection', { json: {} });
              render();
            } catch (e) { toast(e.message, true); }
          }
        }, 'Testar conexão')
      ),
      h('div', { class: 'row', style: { flexWrap: 'wrap' } },
        h('button', { class: 'btn sm', onclick: () => copyText(formatClientSnippet(clients.claudeDesktop), 'Config Claude Desktop copiada'), html: `${desktopIcon('copy', 13)} Copiar Claude Desktop` }),
        h('button', { class: 'btn sm', onclick: () => copyText(formatClientSnippet(clients.codex), 'Config Codex copiada'), html: `${desktopIcon('copy', 13)} Copiar Codex` }),
        h('button', { class: 'btn sm', onclick: () => copyText(formatClientSnippet(clients.genericStdio), 'Config MCP genérica copiada'), html: `${desktopIcon('copy', 13)} Copiar config genérica` })
      ),
      mcpTestResult ? h('div', { class: 'ds-diag-box' },
        h('strong', { style: { color: mcpTestResult.ok ? 'var(--ok)' : 'var(--danger)' } },
          mcpTestResult.ok ? 'Conexão MCP verificada!' : 'Falha na conexão MCP'),
        h('span', { class: 'muted', style: { fontSize: '11px' } }, formatMcpTestSummary(mcpTestResult))
      ) : null,
      h('div', { class: 'note', style: { margin: 0 } }, 'Você pode reabrir estas configurações e integrações a qualquer momento pelo botão Configurações na barra superior.')
    ];
  };

  const renderFooter = () => {
    footer.replaceChildren(
      h('div', { class: 'row' },
        h('button', { class: 'btn ghost sm', onclick: () => { dismissSession(); modal.close(); } }, 'Pular por agora'),
        h('button', { class: 'btn ghost sm', disabled: saving, onclick: () => completeOnboarding(true) }, 'Não mostrar novamente')
      ),
      h('div', { class: 'row' },
        step > 1 ? h('button', { class: 'btn', onclick: () => { step--; render(); loadStepData(step); } }, 'Voltar') : null,
        step < 5
          ? h('button', { class: 'btn primary', onclick: () => { step++; render(); loadStepData(step); } }, 'Avançar')
          : h('button', { class: 'btn primary', disabled: saving, onclick: () => completeOnboarding(false) }, saving ? 'Concluindo…' : 'Concluir configuração')
      )
    );
  };

  const render = () => {
    stepsEl.replaceChildren(...stepsMeta.map(([n, label]) =>
      h('button', {
        class: `ob-step${step === n ? ' on' : n < step ? ' done' : ''}`,
        onclick: () => { step = n; render(); loadStepData(n); }
      }, label)
    ));
    contentEl.replaceChildren(...renderStepBody().filter(Boolean));
    renderFooter();
  };

  render();
  loadStepData(1);
}

registerDesktopUi({
  openSettings: openDesktopSettings,
  openOnboarding: openOnboardingWizard
});

async function checkAutoOnboardingAndDeepLinks() {
  if (typeof window === 'undefined') return;
  const params = new URLSearchParams(window.location.search || '');
  const reqSettings = params.get('settings');
  const reqOnboarding = params.get('onboarding');

  if (reqOnboarding === '1') {
    onboardingChecked = true;
    openOnboardingWizard(true);
    return;
  }
  if (reqSettings) {
    onboardingChecked = true;
    openDesktopSettings(reqSettings);
    return;
  }

  if (onboardingChecked) return;
  onboardingChecked = true;
  try {
    const [settings] = await Promise.all([
      refreshDesktopSettings(),
      refreshDesktopDependencies().catch(() => null)
    ]);
    if (settings && !settings.onboardingCompleted) {
      let dismissed = false;
      try { dismissed = sessionStorage.getItem('cs.onboarding.dismissed') === '1'; } catch {}
      if (!dismissed && !activeOverlay) {
        openOnboardingWizard(false);
      }
    }
  } catch { /* backend antigo ou sem rota desktop */ }
}

export async function renderHome(root, openEditor) {
  root.replaceChildren(h('div', { class: 'home' }, h('div', { class: 'note' }, 'Carregando projetos e verificação de recuperação…')));

  let data;
  let recovery = null;
  try {
    const [projRes, recRes] = await Promise.all([
      api('/editor/projects'),
      api('/system/recovery').catch(() => null)
    ]);
    data = projRes;
    recovery = recRes;
  } catch (err) {
    root.replaceChildren(
      h('div', { class: 'home' },
        h('div', { class: 'home-top' },
          h('button', { type: 'button', class: 'btn nav-back-btn', onclick: () => navigateToStudio(), html: `${icon('back', 14)}<span>Voltar ao Studio</span>` }),
          h('h1', {}, 'Editor de Vídeo')
        ),
        h('div', { class: 'pm-alert err' }, `Não foi possível carregar os projetos: ${cleanUiErrorMessage(err)}`)
      )
    );
    return;
  }

  const refresh = () => renderHome(root, openEditor);
  const templates = Array.isArray(data.templates) ? data.templates : [];
  const allProjects = [...(data.projects || [])];

  let filterQuery = '';
  let activeFilter = 'all'; // 'all' | 'pinned' | 'recent' | 'issues'
  let sortBy = 'updatedAt'; // 'updatedAt' | 'created' | 'title' | 'sizeBytes' | 'duration'
  let recoveryHiddenLocally = false;

  const shape = fmt => {
    const [a, b] = String(fmt || '16:9').split(':').map(Number);
    const k = 28 / Math.max(a || 16, b || 9);
    return h('span', { class: 'shape', style: { width: `${(a || 16) * k}px`, height: `${(b || 9) * k}px` } });
  };

  const openNewProjectModal = (defaultTplId = templates[0]?.id || 'blank') => {
    const initialTpl = templates.find(t => t.id === defaultTplId) || templates[0] || {
      id: 'blank', name: 'Vídeo padrão', format: '16:9', resolution: '1080p', fps: 30
    };
    let title = initialTpl.id?.startsWith('blank') ? 'Novo vídeo' : (initialTpl.name || 'Novo vídeo');
    let templateId = initialTpl.id || 'blank';
    let format = initialTpl.format || '16:9';
    let resolution = initialTpl.resolution || '1080p';
    let fps = Number(initialTpl.fps) || 30;
    let pinned = false;
    let busy = false;
    let errMsg = null;

    const contentEl = h('div', { class: 'stack' });
    const footerEl = h('div', { class: 'row', style: { width: '100%', justifyContent: 'flex-end' } });
    const dlg = openModal({
      title: 'Novo Projeto',
      width: 'min(520px, 94vw)',
      body: contentEl,
      footer: footerEl
    });

    const submit = async () => {
      if (busy) return;
      busy = true;
      errMsg = null;
      renderModal();
      try {
        const res = await api('/editor/projects', {
          method: 'POST',
          json: {
            title: title.trim() || 'Novo vídeo',
            templateId,
            format,
            resolution,
            fps: Number(fps) || 30,
            pinned
          }
        });
        dlg.close();
        openEditor(res.project.id);
      } catch (err) {
        busy = false;
        errMsg = cleanUiErrorMessage(err);
        renderModal();
      }
    };

    const segBtn = (active, label, onclick) => h('button', {
      type: 'button',
      class: `pm-seg-btn${active ? ' on' : ''}`,
      disabled: busy,
      onclick
    }, label);

    const renderModal = () => {
      contentEl.replaceChildren(
        h('div', { class: 'pm-field' },
          h('label', {}, 'Nome do projeto'),
          h('input', {
            type: 'text',
            class: 'field',
            value: title,
            disabled: busy,
            placeholder: 'Ex.: Campanha Lançamento Q4',
            oninput: e => { title = e.target.value; },
            onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); submit(); } }
          })
        ),
        templates.length ? h('div', { class: 'pm-field' },
          h('label', {}, 'Modelo inicial'),
          h('select', {
            class: 'field',
            disabled: busy,
            onchange: e => {
              templateId = e.target.value;
              const picked = templates.find(t => t.id === templateId);
              if (picked) {
                format = picked.format || format;
                resolution = picked.resolution || resolution;
                fps = Number(picked.fps) || fps;
                renderModal();
              }
            }
          }, templates.map(t => h('option', { value: t.id, selected: templateId === t.id }, `${t.name} (${t.format} · ${t.resolution || '1080p'} · ${t.fps || 30}fps)`)))
        ) : null,
        h('div', { class: 'pm-grid-3' },
          h('div', { class: 'pm-field' },
            h('label', {}, 'Formato'),
            h('div', { class: 'pm-seg' },
              ['16:9', '9:16', '1:1'].map(f => segBtn(format === f, f, () => { format = f; renderModal(); }))
            )
          ),
          h('div', { class: 'pm-field' },
            h('label', {}, 'Resolução'),
            h('div', { class: 'pm-seg' },
              ['720p', '1080p', '4k'].map(r => segBtn(resolution === r, r.toUpperCase(), () => { resolution = r; renderModal(); }))
            )
          ),
          h('div', { class: 'pm-field' },
            h('label', {}, 'FPS'),
            h('div', { class: 'pm-seg' },
              window.CSTimebase.PRESETS.map(r => { const v = window.CSTimebase.value(r); return segBtn(Number(fps) === v, v.toFixed(r.endsWith('/1001') ? 3 : 0), () => { fps = v; renderModal(); }); })
            )
          )
        ),
        h('label', { class: 'pm-check-row' },
          h('input', {
            type: 'checkbox',
            checked: pinned,
            disabled: busy,
            onchange: e => { pinned = e.target.checked; }
          }),
          h('span', {}, 'Fixar projeto no topo da lista')
        ),
        errMsg ? h('div', { class: 'pm-alert err' }, errMsg) : null
      );

      footerEl.replaceChildren(
        h('button', { type: 'button', class: 'btn', disabled: busy, onclick: dlg.close }, 'Cancelar'),
        h('button', { type: 'button', class: 'btn primary', disabled: busy, onclick: submit }, busy ? 'Criando…' : 'Criar e Abrir')
      );
    };

    renderModal();
    setTimeout(() => contentEl.querySelector('input[type="text"]')?.select?.(), 20);
  };

  const togglePin = async (p) => {
    try {
      await api(`/projects/${encodeURIComponent(p.id)}/pin`, { method: 'POST', json: { pinned: !p.pinned } });
      toast(p.pinned ? 'Projeto desafixado' : 'Projeto fixado');
      refresh();
    } catch (err) {
      toast(err.message, true);
    }
  };

  const renameProject = (p) => {
    openTextInputModal({
      title: 'Renomear projeto',
      label: 'Novo nome do projeto',
      value: p.title,
      confirmLabel: 'Renomear',
      onSubmit: async (nextTitle) => {
        if (nextTitle === p.title) return;
        await api(`/projects/${encodeURIComponent(p.id)}`, { method: 'PATCH', json: { title: nextTitle } });
        toast('Projeto renomeado');
        refresh();
      }
    });
  };

  const duplicateProject = (p) => {
    openTextInputModal({
      title: 'Duplicar projeto',
      label: 'Nome da cópia',
      value: `${p.title} (Cópia)`,
      confirmLabel: 'Duplicar',
      onSubmit: async (copyTitle) => {
        await api(`/projects/${encodeURIComponent(p.id)}/duplicate`, { method: 'POST', json: { title: copyTitle } });
        toast('Projeto duplicado');
        refresh();
      }
    });
  };

  const deleteProject = (p) => {
    openConfirmModal({
      title: `Excluir "${p.title}"?`,
      message: 'O projeto, sua timeline e suas mídias armazenadas nesta pasta serão removidos.',
      detail: 'Recomendamos manter um backup de recuperação caso precise restaurar o projeto pela tela inicial.',
      danger: true,
      confirmLabel: 'Excluir projeto',
      checkboxLabel: 'Criar backup de recuperação antes de excluir',
      checkboxDefault: true,
      onConfirm: async ({ checked }) => {
        await api(`/projects/${encodeURIComponent(p.id)}`, {
          method: 'DELETE',
          json: { createBackup: checked, deleteFiles: true }
        });
        toast(checked ? 'Projeto excluído com backup salvo' : 'Projeto excluído');
        refresh();
      }
    });
  };

  const openProjectContextMenu = (ev, p) => {
    ev.preventDefault();
    ev.stopPropagation();
    const x = ev.clientX ?? ev.currentTarget?.getBoundingClientRect?.().right ?? 200;
    const y = ev.clientY ?? ev.currentTarget?.getBoundingClientRect?.().bottom ?? 200;
    openMenu(x, y, [
      { label: 'Abrir no Editor', icon: 'play', action: () => openEditor(p.id) },
      { label: p.pinned ? 'Desafixar projeto' : 'Fixar projeto', icon: 'keyframe', action: () => togglePin(p) },
      '-',
      { label: 'Renomear…', icon: 'edit', action: () => renameProject(p) },
      { label: 'Duplicar…', icon: 'copy', action: () => duplicateProject(p) },
      { label: 'Exportar Pacote (.zip)…', icon: 'download', action: () => openExportPackageModal(p) },
      { label: 'Histórico e Snapshots…', icon: 'reset', action: () => openProjectHistoryModal(p.id, p.title, { onRestored: refresh }) },
      { label: 'Reconectar Mídias…', icon: 'effects', action: () => openRelinkModal(p.id, p.title, { onRelinked: refresh }) },
      { label: 'Abrir Pasta no Explorador', icon: 'expand', action: () => desktopOpenPath({ projectId: p.id, reveal: false }).catch(err => toast(cleanUiErrorMessage(err), true)) },
      '-',
      { label: 'Excluir Projeto…', icon: 'trash', action: () => deleteProject(p) }
    ]);
  };

  const createProjectCard = (p) => {
    const thumbUrl = resolveApiMediaUrl(p.thumbnailUrl);
    const fallbackEl = h('div', { class: 'poster-fallback' },
      h('span', { html: icon('film', 26) }),
      h('span', { class: 'poster-ratio' }, p.format || '16:9')
    );
    const posterChildren = [fallbackEl];
    if (thumbUrl) {
      const img = h('img', {
        class: 'poster-img',
        src: thumbUrl,
        alt: p.title || 'Miniatura do projeto',
        loading: 'lazy',
        draggable: false
      });
      img.addEventListener('error', () => { img.remove(); });
      posterChildren.push(img);
    }

    const badges = [];
    if (p.missingMediaCount > 0) {
      badges.push(h('div', { class: 'proj-issue warn' },
        h('span', {}, `${p.missingMediaCount} mídia(s) ausente(s)`),
        h('button', {
          type: 'button',
          class: 'proj-issue-btn',
          onclick: ev => {
            ev.stopPropagation();
            openRelinkModal(p.id, p.title, { onRelinked: refresh });
          }
        }, 'Reconectar')
      ));
    }
    if (p.corrupted) {
      badges.push(h('div', { class: 'proj-issue err' },
        h('span', {}, p.corruptedFilesCount > 1 ? `${p.corruptedFilesCount} arquivos com falha` : 'Timeline corrompida'),
        h('button', {
          type: 'button',
          class: 'proj-issue-btn',
          onclick: ev => {
            ev.stopPropagation();
            openProjectHistoryModal(p.id, p.title, { onRestored: refresh });
          }
        }, 'Recuperar')
      ));
    }

    const updatedLabel = formatDateShort(p.updatedAt) || 'agora';
    const openedLabel = p.lastOpenedAt ? ` · Aberto ${formatDateShort(p.lastOpenedAt)}` : '';

    return h('div', {
      class: `proj${p.pinned ? ' is-pinned' : ''}${p.hasIssues ? ' has-issues' : ''}`,
      onclick: () => openEditor(p.id),
      oncontextmenu: ev => openProjectContextMenu(ev, p)
    },
    h('div', { class: 'poster' },
      ...posterChildren,
      h('button', {
        type: 'button',
        class: `proj-pin-btn${p.pinned ? ' on' : ''}`,
        title: p.pinned ? 'Desafixar projeto' : 'Fixar projeto',
        html: desktopIcon('pin', 13),
        onclick: ev => { ev.stopPropagation(); togglePin(p); }
      }),
      h('div', { class: 'acts' },
        h('button', {
          type: 'button',
          class: 'ib',
          title: 'Histórico e Snapshots',
          html: desktopIcon('history', 13),
          onclick: ev => { ev.stopPropagation(); openProjectHistoryModal(p.id, p.title, { onRestored: refresh }); }
        }),
        h('button', {
          type: 'button',
          class: 'ib',
          title: 'Exportar Pacote (.zip)',
          html: desktopIcon('package', 13),
          onclick: ev => { ev.stopPropagation(); openExportPackageModal(p); }
        }),
        h('button', {
          type: 'button',
          class: 'ib',
          title: 'Mais opções',
          html: icon('more', 14),
          onclick: ev => openProjectContextMenu(ev, p)
        })
      ),
      h('div', { class: 'poster-specs' },
        h('span', { class: 'proj-chip' }, p.format || '16:9'),
        h('span', { class: 'proj-chip' }, String(p.resolution || '1080p').toUpperCase()),
        h('span', { class: 'proj-chip' }, `${p.fps || 30}fps`),
        h('span', { class: 'proj-chip dur' }, fmtDur(p.duration || 0))
      )
    ),
    h('div', { class: 'meta' },
      h('div', { class: 'proj-title-row' },
        h('b', { title: p.title }, p.title),
        h('span', { class: 'proj-size mono' }, fmtBytes(p.sizeBytes || 0))
      ),
      h('div', { class: 'proj-sub' },
        `${p.clipCount || 0} clipe(s) · ${p.mediaCount || 0} mídia(s)`
      ),
      h('div', { class: 'proj-date' }, `Editado ${updatedLabel}${openedLabel}`),
      badges.length ? h('div', { class: 'proj-issues' }, ...badges) : null
    ));
  };

  const sortProjects = (list) => {
    const arr = [...list];
    if (activeFilter === 'recent' && sortBy === 'updatedAt') {
      arr.sort((a, b) => String(b.lastOpenedAt || b.updatedAt || '').localeCompare(String(a.lastOpenedAt || a.updatedAt || '')));
      return arr;
    }
    arr.sort((a, b) => {
      if (sortBy === 'title') return String(a.title || '').localeCompare(String(b.title || ''), 'pt-BR');
      if (sortBy === 'sizeBytes') return (Number(b.sizeBytes) || 0) - (Number(a.sizeBytes) || 0);
      if (sortBy === 'duration') return (Number(b.duration) || 0) - (Number(a.duration) || 0);
      if (sortBy === 'created') return String(b.created || '').localeCompare(String(a.created || ''));
      return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    });
    return arr;
  };

  const recoveryHost = h('div', {});
  const filterTabsHost = h('div', { class: 'home-filters' });
  const countHeading = h('h2', { style: { margin: 0 } });
  const gridHost = h('div', {});

  const renderRecoveryBanner = () => {
    if (recoveryHiddenLocally || !recovery) {
      recoveryHost.replaceChildren();
      return;
    }
    const deletedBackups = Array.isArray(recovery.deletedProjectBackups) ? recovery.deletedProjectBackups : [];
    const corruptedProjects = Array.isArray(recovery.corruptedTimelineProjects) ? recovery.corruptedTimelineProjects : [];
    const hasSessionAlert = Boolean(recovery.hasAlert);
    if (!hasSessionAlert && !corruptedProjects.length && !deletedBackups.length) {
      recoveryHost.replaceChildren();
      return;
    }

    const dismissAlert = async () => {
      try {
        if (hasSessionAlert) await api('/system/recovery/dismiss', { method: 'POST', json: {} });
      } catch {}
      recoveryHiddenLocally = true;
      renderRecoveryBanner();
    };

    const restoreDeleted = async (bk) => {
      try {
        await api(`/system/recovery/deleted/${encodeURIComponent(bk.backupFile)}/restore`, { method: 'POST', json: {} });
        toast(`Projeto "${bk.title}" restaurado`);
        refresh();
      } catch (err) {
        toast(err.message, true);
      }
    };

    const bannerDetails = [];
    if (hasSessionAlert) {
      const msg = recovery.stateRecovery?.message
        || recovery.sessionReport?.message
        || 'A sessão anterior foi encerrada de forma inesperada. Verificamos a integridade dos projetos e do estado.';
      bannerDetails.push(h('div', { class: 'home-rec-line' }, h('span', {}, msg)));
    }
    if (corruptedProjects.length) {
      bannerDetails.push(h('div', { class: 'home-rec-list' },
        corruptedProjects.map(cp => h('div', { class: 'home-rec-item' },
          h('div', { class: 'grow' },
            h('strong', {}, cp.title || cp.projectId),
            h('span', { class: 'muted' }, ` · ${cp.corruptedFiles?.length || 1} arquivo(s) de timeline isolado(s)`)
          ),
          h('button', {
            type: 'button',
            class: 'btn sm',
            onclick: () => openProjectHistoryModal(cp.projectId, cp.title, { onRestored: refresh })
          }, 'Recuperar Snapshot')
        ))
      ));
    }
    if (deletedBackups.length) {
      bannerDetails.push(h('div', { class: 'home-rec-list' },
        deletedBackups.slice(0, 4).map(bk => h('div', { class: 'home-rec-item' },
          h('div', { class: 'grow' },
            h('strong', {}, bk.title || bk.projectId),
            h('span', { class: 'muted' }, ` · Excluído em ${formatDateShort(bk.deletedAt)} · ${fmtBytes(bk.bytes || 0)}`)
          ),
          h('button', {
            type: 'button',
            class: 'btn sm',
            onclick: () => restoreDeleted(bk)
          }, 'Restaurar Projeto')
        ))
      ));
    }

    recoveryHost.replaceChildren(
      h('div', { class: `home-recovery-banner${corruptedProjects.length || hasSessionAlert ? ' is-warn' : ''}` },
        h('div', { class: 'home-rec-head' },
          h('div', { class: 'row' },
            h('span', { html: desktopIcon('shield', 16) }),
            h('strong', {}, hasSessionAlert || corruptedProjects.length ? 'Recuperação e Integridade' : `Backups de Projetos Excluídos (${deletedBackups.length})`)
          ),
          h('button', {
            type: 'button',
            class: 'btn sm',
            onclick: dismissAlert
          }, 'Dispensar')
        ),
        ...bannerDetails
      )
    );
  };

  const renderFilterPills = () => {
    const pinnedCount = allProjects.filter(p => p.pinned).length;
    const issuesCount = allProjects.filter(p => p.hasIssues || p.missingMediaCount > 0 || p.corrupted).length;
    const defs = [
      ['all', `Todos (${allProjects.length})`],
      ['pinned', `Fixados (${pinnedCount})`],
      ['recent', 'Recentes'],
      ['issues', issuesCount ? `Com Pendências (${issuesCount})` : 'Com Pendências']
    ];
    filterTabsHost.replaceChildren(...defs.map(([id, label]) =>
      h('button', {
        type: 'button',
        class: `home-filter-pill${activeFilter === id ? ' on' : ''}${id === 'issues' && issuesCount ? ' has-warn' : ''}`,
        onclick: () => { activeFilter = id; renderProjects(); }
      }, label)
    ));
  };

  const renderProjects = () => {
    renderFilterPills();

    let filtered = allProjects.filter(p => {
      if (activeFilter === 'pinned' && !p.pinned) return false;
      if (activeFilter === 'issues' && !(p.hasIssues || p.missingMediaCount > 0 || p.corrupted)) return false;
      if (activeFilter === 'recent') {
        const refTs = Date.parse(p.lastOpenedAt || p.updatedAt || p.created || '') || 0;
        const thirtyDaysAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;
        if (!p.lastOpenedAt && refTs < thirtyDaysAgo) return false;
      }
      if (filterQuery) {
        const hay = `${p.title || ''} ${p.format || ''} ${p.resolution || ''} ${(p.tags || []).join(' ')} ${p.id || ''}`.toLowerCase();
        if (!hay.includes(filterQuery)) return false;
      }
      return true;
    });

    filtered = sortProjects(filtered);
    countHeading.textContent = filtered.length === allProjects.length
      ? `Projetos (${allProjects.length})`
      : `Projetos (${filtered.length} de ${allProjects.length})`;

    if (!filtered.length) {
      const emptyMsg = filterQuery || activeFilter !== 'all'
        ? 'Nenhum projeto encontrado para este filtro ou busca.'
        : 'Nenhum projeto ainda. Crie seu primeiro vídeo ou importe um pacote .zip.';
      gridHost.replaceChildren(h('div', { class: 'empty' }, h('b', {}, emptyMsg)));
      return;
    }

    const pinnedInView = activeFilter === 'all' && !filterQuery ? filtered.filter(p => p.pinned) : [];
    const mainList = pinnedInView.length ? filtered.filter(p => !p.pinned) : filtered;
    const sections = [];

    if (pinnedInView.length) {
      sections.push(
        h('div', { class: 'home-pinned-section' },
          h('div', { class: 'home-sub-head' },
            h('span', { html: desktopIcon('pin', 13) }),
            h('span', {}, `Projetos Fixados (${pinnedInView.length})`)
          ),
          h('div', { class: 'proj-grid' }, pinnedInView.map(createProjectCard))
        )
      );
    }

    if (mainList.length) {
      sections.push(
        pinnedInView.length ? h('div', { class: 'home-sub-head', style: { marginTop: '20px' } }, h('span', {}, `Todos os demais (${mainList.length})`)) : null,
        h('div', { class: 'proj-grid' }, mainList.map(createProjectCard))
      );
    }

    gridHost.replaceChildren(...sections.filter(Boolean));
  };

  const searchIn = h('input', {
    type: 'search',
    class: 'field home-search',
    placeholder: 'Buscar projeto por nome, formato ou tag…',
    oninput: e => { filterQuery = e.target.value.trim().toLowerCase(); renderProjects(); }
  });

  const sortSelect = h('select', {
    class: 'field home-sort',
    title: 'Ordenar projetos',
    onchange: e => { sortBy = e.target.value; renderProjects(); }
  },
  [
    ['updatedAt', 'Última edição'],
    ['created', 'Data de criação'],
    ['title', 'Nome (A–Z)'],
    ['sizeBytes', 'Tamanho em disco'],
    ['duration', 'Duração']
  ].map(([val, lbl]) => h('option', { value: val, selected: sortBy === val }, lbl)));

  renderRecoveryBanner();
  renderProjects();

  root.replaceChildren(h('div', { class: 'home' },
    h('div', { class: 'home-top' },
      h('button', { type: 'button', class: 'btn nav-back-btn', title: 'Voltar ao Creative Studio', onclick: () => navigateToStudio(), html: `${icon('back', 14)}<span>Voltar ao Studio</span>` }),
      h('h1', {}, 'Editor de Vídeo'),
      h('span', { class: 'sp' }),
      h('div', { class: 'home-top-actions' },
        h('button', {
          type: 'button',
          class: 'btn',
          onclick: () => openImportPackageModal({ onImported: refresh, openEditor }),
          html: `${desktopIcon('package', 14)}<span>Importar Pacote (.zip)</span>`
        }),
        h('button', {
          type: 'button',
          class: 'btn',
          onclick: () => openDesktopSettings('storage'),
          html: `${desktopIcon('folder', 14)}<span>Armazenamento</span>`
        }),
        h('button', {
          type: 'button',
          class: 'btn',
          onclick: () => openDesktopSettings('system'),
          html: `${desktopIcon('settings', 14)}<span>Configurações</span>`
        }),
        h('button', {
          type: 'button',
          class: 'btn',
          onclick: () => openDesktopSettings('system', { runDiagnose: true }),
          html: `${icon('insight', 14)}<span>Diagnóstico</span>`
        }),
        h('button', {
          type: 'button',
          class: 'btn primary',
          onclick: () => openNewProjectModal(templates[0]?.id),
          html: `${icon('plus', 14)}<span>Novo Projeto</span>`
        })
      )
    ),
    recoveryHost,
    h('h2', {}, 'Começar de um modelo'),
    h('div', { class: 'tpl-row' }, templates.map(t => h('button', {
      type: 'button',
      class: 'tpl',
      onclick: () => openNewProjectModal(t.id)
    }, shape(t.format), h('div', {}, h('b', {}, t.name), h('span', {}, t.description || t.format))))),
    h('div', { class: 'home-proj-head' },
      countHeading,
      h('div', { class: 'home-toolbar' },
        filterTabsHost,
        h('div', { class: 'home-search-sort' },
          searchIn,
          sortSelect
        )
      )
    ),
    gridHost
  ));

  checkAutoOnboardingAndDeepLinks();
}
