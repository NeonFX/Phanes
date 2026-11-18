// Modais de projeto usados pela tela inicial e pelo editor: histórico/snapshots, reconexão de mídias e pacotes .zip.
// A casa do programa (projetos, agente, modelos, armazenamento, sistema) fica em shell.js.
import {
  state, h, put, toast, api, apiUrl, fmtDur, fmtBytes, copyText,
  cleanUiErrorMessage, loadProject, refreshMedias, reloadTimeline,
  desktopIcon, desktopOpenPath, desktopPickPath
} from './store.js';
import { openModal, hint } from './ui.js';

let activeOverlay = null;

function closeActiveOverlay() {
  if (activeOverlay) {
    activeOverlay.close();
    activeOverlay = null;
  }
}

/** Título de modal: nome da ação + (em cinza) o projeto a que ela se refere. */
const modalTitle = (main, sub) => [main, sub ? h('span', { class: 'pm-sub' }, sub) : null];
/** "1 mídia" / "3 mídias". */
const pl = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const emptyNote = text => h('div', { class: 'pg-empty' }, text);

const SNAPSHOT_KIND_META = {
  manual: ['Manual', 'info'],
  auto: ['Automático', 'opt'],
  'pre-restore': ['Antes de restaurar', 'warn'],
  'pre-import': ['Antes de importar', 'warn'],
  'pre-relink': ['Antes de reconectar', 'warn']
};

const RELINK_CONFIDENCE_META = {
  exact_hash: ['Arquivo idêntico', 'ok'],
  name_and_size: ['Nome e tamanho', 'ok'],
  size_match: ['Mesmo tamanho', 'warn'],
  name_only_ambiguous: ['Só o nome', 'err'],
  manual: ['Escolhido por você', 'info']
};

export function formatDateShort(raw) {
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

export function resolveApiMediaUrl(rawUrl) {
  if (!rawUrl) return null;
  if (/^https?:\/\//i.test(rawUrl)) return rawUrl;
  if (rawUrl.startsWith('/api/')) return apiUrl(rawUrl.slice(4));
  return apiUrl(rawUrl);
}

export function openConfirmModal({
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
    put(contentEl, 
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
    put(footerEl, 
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
      }, busy ? 'Aguarde…' : confirmLabel)
    );
  };
  render();
  return dlg;
}

export function openTextInputModal({ title, label, value = '', placeholder = '', confirmLabel = 'Salvar', onSubmit }) {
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
      errorMsg = 'Dê um nome.';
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
    put(contentEl, 
      h('label', { class: 'pm-field-label' }, label),
      input,
      errorMsg ? h('div', { class: 'pm-alert err' }, errorMsg) : null
    );
    put(footerEl, 
      h('button', { type: 'button', class: 'btn', disabled: busy, onclick: dlg.close }, 'Cancelar'),
      h('button', { type: 'button', class: 'btn primary', disabled: busy, onclick: submit }, busy ? 'Salvando…' : confirmLabel)
    );
    queueMicrotask(() => { input.focus(); input.select(); });
  };
  render();
  return dlg;
}

/* Modais de projeto: histórico, reconectar mídias, pacote .zip */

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
    title: modalTitle('Histórico', projectTitle || projectId),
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
      errorMsg = cleanUiErrorMessage(err, 'Não foi possível carregar o histórico.');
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
      toast('Ponto de restauração criado');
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
      title: 'Restaurar este ponto?',
      message: `O projeto volta para “${snap.label || snap.snapshotId}”.`,
      detail: 'O estado atual fica guardado antes, para você poder voltar.',
      confirmLabel: 'Restaurar',
      onConfirm: async () => {
        busy = true;
        render();
        try {
          const res = await api(`/projects/${encodeURIComponent(projectId)}/snapshots/${encodeURIComponent(snap.snapshotId)}/restore`, {
            json: { createSafetySnapshot: true, client: 'web-ui' }
          });
          toast(`“${snap.label || snap.snapshotId}” restaurado`);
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
      title: 'Excluir este ponto?',
      message: `“${snap.label || snap.snapshotId}” deixa de existir. O projeto atual não muda.`,
      confirmLabel: 'Excluir',
      danger: true,
      onConfirm: async () => {
        busy = true;
        render();
        try {
          await api(`/projects/${encodeURIComponent(projectId)}/snapshots/${encodeURIComponent(snap.snapshotId)}`, {
            method: 'DELETE'
          });
          toast('Ponto excluído');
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
      title: 'Voltar para esta edição?',
      message: `A timeline volta para “${rev.summary || rev.revision}”.`,
      detail: 'A volta entra no histórico e pode ser desfeita.',
      confirmLabel: 'Restaurar',
      onConfirm: async () => {
        busy = true;
        render();
        try {
          const payload = { targetRevision: rev.revision, client: 'web-ui' };
          if (currentRev) payload.expectedRevision = currentRev;
          const res = await api(`/projects/${encodeURIComponent(projectId)}/timeline/restore`, {
            json: payload
          });
          toast('Timeline restaurada');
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
        placeholder: 'Nome do ponto (opcional)',
        'aria-label': 'Nome do ponto de restauração',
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
      }, busy ? 'Salvando…' : 'Criar ponto')
    );

    if (!snapshots.length) {
      return [
        createBar,
        emptyNote('Nenhum ponto de restauração ainda.')
      ];
    }

    return [
      createBar,
      h('div', { class: 'pm-list' }, snapshots.map(snap => {
        const [kindLabel, kindTone] = SNAPSHOT_KIND_META[snap.kind] || [snap.kind || 'Ponto', 'opt'];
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
        emptyNote('As edições da timeline aparecem aqui.')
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
              ? null
              : h('button', { type: 'button', class: 'btn sm', disabled: busy, onclick: () => restoreRevision(rev) }, 'Restaurar')
          )
        );
      }))
    ];
  };

  const render = () => {
    put(tabsEl, 
      h('button', {
        type: 'button',
        class: `ds-tab${activeTab === 'snapshots' ? ' on' : ''}`,
        onclick: () => { activeTab = 'snapshots'; render(); },
        html: `${desktopIcon('shield', 14)}<span>Pontos de restauração</span>${snapshots.length ? `<i>${snapshots.length}</i>` : ''}`
      }),
      h('button', {
        type: 'button',
        class: `ds-tab${activeTab === 'revisions' ? ' on' : ''}`,
        onclick: () => { activeTab = 'revisions'; render(); },
        html: `${desktopIcon('history', 14)}<span>Edições</span>${revisions.length ? `<i>${revisions.length}</i>` : ''}`
      })
    );

    if (loading) {
      put(contentEl, h('div', { class: 'note' }, 'Carregando…'));
    } else if (errorMsg) {
      put(contentEl, h('div', { class: 'pm-alert err' }, errorMsg));
    } else {
      const nodes = activeTab === 'snapshots' ? renderSnapshotsTab() : renderRevisionsTab();
      put(contentEl, ...nodes.filter(Boolean));
    }

    put(footerEl, 
      h('button', { type: 'button', class: 'btn icon sm', disabled: loading || busy, onclick: loadData, 'aria-label': 'Atualizar', title: 'Atualizar', html: desktopIcon('refresh', 14) }),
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
    title: modalTitle('Reconectar mídias', projectTitle || projectId),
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
      errorMsg = cleanUiErrorMessage(err, 'Não foi possível verificar as mídias.');
    } finally {
      busy = null;
      if (!closed) render();
    }
  };

  const scanFolder = async () => {
    try {
      const folder = await desktopPickPath({
        mode: 'folder',
        title: 'Onde procurar as mídias'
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
      toast(autoMatched ? `${pl(autoMatched, 'mídia encontrada', 'mídias encontradas')}` : 'Nenhuma mídia encontrada nessa pasta');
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
        title: `Arquivo de “${item.displayName || item.mediaName}”`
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
      toast(pl(count, 'mídia reconectada', 'mídias reconectadas'));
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
      nodes.push(h('div', { class: 'note' }, 'Verificando mídias…'));
    } else if (errorMsg && !report) {
      nodes.push(h('div', { class: 'pm-alert err' }, errorMsg));
    } else {
      nodes.push(
        h('div', { class: 'ds-summary' },
          h('div', { class: 'ds-pills' },
            missingItems.length ? h('span', { class: 'ds-badge err' }, pl(missingItems.length, 'ausente')) : null,
            report?.missingInTimelineCount ? h('span', { class: 'ds-badge warn' }, `${report.missingInTimelineCount} na timeline`) : null,
            h('span', { class: `ds-badge ${missingItems.length ? 'tier' : 'ok'}` }, `${report?.presentMediaCount ?? 0} de ${report?.totalMediaCount ?? 0} no lugar`),
            scanInfo ? h('span', { class: 'ds-badge info', title: scanInfo.searchDirectory }, pl(scanInfo.scannedFilesCount, 'arquivo visto', 'arquivos vistos')) : null
          ),
          h('div', { class: 'row' },
            missingItems.length ? h('button', {
              type: 'button',
              class: 'btn primary',
              disabled: Boolean(busy),
              onclick: scanFolder,
              html: `${desktopIcon('folder', 14)} ${busy === 'scan' ? 'Procurando…' : 'Procurar em pasta…'}`
            }) : null
          )
        )
      );

      if (errorMsg) {
        nodes.push(h('div', { class: 'pm-alert err' }, errorMsg));
      }

      if (corrupted.length) {
        nodes.push(h('div', { class: 'pm-alert warn' },
          h('strong', {}, `${pl(corrupted.length, 'arquivo corrompido', 'arquivos corrompidos')}: `),
          corrupted.map(c => `${c.file} (${c.error})`).join(' · ')
        ));
      }

      if (!missingItems.length) {
        nodes.push(emptyNote('Nenhuma mídia faltando.'));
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
              h('label', { class: 'relink-check', title: needsConfirm && !entry.ambiguousConfirmed ? 'Confirme abaixo antes de incluir' : 'Incluir' },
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
                    ? h('span', { class: 'ds-badge warn' }, `${pl(item.clipCount, 'clipe')} na timeline`)
                    : h('span', { class: 'ds-badge opt' }, 'Fora da timeline'),
                  badgeLabel ? h('span', { class: `ds-badge ${badgeTone}` }, badgeLabel) : null
                ),
                h('div', { class: 'relink-specs' },
                  item.expectedBytes ? h('span', {}, fmtBytes(item.expectedBytes)) : null,
                  item.expectedDuration ? h('span', {}, fmtDur(item.expectedDuration)) : null,
                  h('span', { class: 'mono', title: 'Assinatura do arquivo original' }, shaPrefix)
                ),
                item.lastKnownPath ? h('div', { class: 'relink-old-path mono', title: 'Onde o arquivo estava' }, item.lastKnownPath) : null,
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
              }, 'Escolher arquivo…')
            ),
            entry?.candidates?.length > 1 ? h('div', { class: 'relink-cand-pick' },
              h('label', { class: 'muted', style: { fontSize: '11px' } }, 'Encontrado'),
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
              h('span', { class: 'muted' }, 'Novo arquivo'),
              h('code', { class: 'mono' }, entry.chosenPath),
              entry.chosenBytes != null ? h('span', { class: 'muted' }, `(${fmtBytes(entry.chosenBytes)})`) : null
            ) : null,
            needsConfirm ? h('div', { class: 'relink-ambiguous-warn' },
              h('div', { class: 'relink-ambiguous-msg' },
                h('span', { html: desktopIcon('warn', 14) }),
                h('span', {}, entry.warning || 'Só o nome bate. Confira antes de confirmar.')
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
                h('span', {}, 'É o mesmo arquivo')
              )
            ) : null
          );
        })));
      }
    }

    put(contentEl, ...nodes.filter(Boolean));
    put(footerEl, 
      h('span', { class: 'muted', style: { fontSize: '11px' } },
        readyMappings.length ? pl(readyMappings.length, 'pronta', 'prontas') : ''),
      h('div', { class: 'row' },
        h('button', { type: 'button', class: 'btn', disabled: busy === 'relink', onclick: modal.close }, 'Fechar'),
        missingItems.length ? h('button', {
          type: 'button',
          class: 'btn primary',
          disabled: Boolean(busy) || !readyMappings.length,
          onclick: runBatchRelink
        }, busy === 'relink' ? 'Reconectando…' : (readyMappings.length ? `Reconectar ${readyMappings.length}` : 'Reconectar')) : null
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
    title: modalTitle('Exportar pacote', projectTitle),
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
      errorMsg = cleanUiErrorMessage(err, 'Não foi possível calcular o tamanho do pacote.');
    } finally {
      loadingEst = false;
      if (!closed) render();
    }
  };

  const pickOutput = async () => {
    try {
      const picked = await desktopPickPath({
        mode: 'save',
        title: 'Salvar pacote do projeto',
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
      toast('Pacote exportado');
    } catch (err) {
      errorMsg = cleanUiErrorMessage(err);
      if (err?.status === 409 || err?.data?.code === 'DESTINATION_EXISTS') {
        errorMsg = 'Já existe um arquivo com esse nome. Marque “Substituir se já existir” ou escolha outro lugar.';
      }
      toast(errorMsg, true);
    } finally {
      exporting = false;
      if (!closed) render();
    }
  };

  const render = () => {
    if (exportResult) {
      put(contentEl, 
        h('div', { class: 'pkg-done-card' },
          h('div', { class: 'ds-pills' },
            h('span', { class: 'ds-badge ok' }, 'Pacote criado'),
            h('span', { class: 'ds-badge tier' }, exportResult.mode === 'lightweight' ? 'Leve' : 'Completo'),
            h('span', { class: 'ds-badge info' }, `${fmtBytes(exportResult.bytes)} · ${pl(exportResult.fileCount, 'arquivo')}`)
          ),
          h('div', { class: 'pm-path' }, exportResult.outputPath),
          exportResult.missingMediaCount > 0
            ? h('div', { class: 'pm-alert warn' }, `${pl(exportResult.missingMediaCount, 'mídia ausente foi', 'mídias ausentes foram')} só como referência.`)
            : null,
          h('div', { class: 'row', style: { flexWrap: 'wrap' } },
            h('button', {
              type: 'button',
              class: 'btn primary',
              onclick: () => desktopOpenPath({ targetPath: exportResult.outputPath, reveal: true }).catch(e => toast(e.message, true)),
              html: `${desktopIcon('folder', 14)} Mostrar na pasta`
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
      put(footerEl, 
        h('span', {}),
        h('button', { type: 'button', class: 'btn', onclick: modal.close }, 'Fechar')
      );
      return;
    }

    const estFull = estimate?.estimates?.full;
    const estLight = estimate?.estimates?.lightweight;
    const activeEst = mode === 'lightweight' ? estLight : estFull;
    const counts = estimate?.counts || {};

    put(contentEl, 
      h('div', { class: 'pkg-mode-grid' },
        h('button', {
          type: 'button',
          class: `pkg-mode-card${mode === 'full' ? ' on' : ''}`,
          disabled: exporting,
          onclick: () => { if (mode !== 'full') { mode = 'full'; loadEstimate('full'); } }
        },
        h('div', { class: 'pkg-mode-head' },
          h('strong', {}, 'Completo'),
          h('span', { class: 'ds-badge ok' }, estFull ? fmtBytes(estFull.estimatedZipBytes) : (loadingEst ? 'Calculando…' : '—'))
        ),
        h('span', { class: 'muted' }, 'Com as mídias. Abre em qualquer computador.')),
        h('button', {
          type: 'button',
          class: `pkg-mode-card${mode === 'lightweight' ? ' on' : ''}`,
          disabled: exporting,
          onclick: () => { if (mode !== 'lightweight') { mode = 'lightweight'; loadEstimate('lightweight'); } }
        },
        h('div', { class: 'pkg-mode-head' },
          h('strong', {}, 'Leve'),
          h('span', { class: 'ds-badge info' }, estLight ? fmtBytes(estLight.estimatedZipBytes) : (loadingEst ? 'Calculando…' : '—'))
        ),
        h('span', { class: 'muted' }, 'Sem as mídias. Rápido de enviar.'))
      ),
      activeEst ? h('div', { class: 'pm-counts' },
        [pl(counts.clipCount ?? 0, 'clipe'), pl(counts.mediaFiles ?? 0, 'mídia'), counts.compositions ? pl(counts.compositions, 'composição', 'composições') : null].filter(Boolean).join(' · ')) : null,
      estimate?.missingMediaCount > 0
        ? h('div', { class: 'pm-alert warn' }, `${pl(estimate.missingMediaCount, 'mídia ausente vai', 'mídias ausentes vão')} só como referência.`)
        : null,
      h('div', { class: 'stack', style: { gap: '6px' } },
        h('label', { class: 'pm-field-label' }, 'Salvar em'),
        h('div', { class: 'ds-path-row' },
          h('input', {
            type: 'text',
            class: 'field',
            value: outputPath,
            disabled: exporting,
            placeholder: `Pasta de exportações · ${estimate?.defaultFileName || `${projectId}.creative-studio.zip`}`,
            'aria-label': 'Onde salvar o pacote',
            oninput: e => { outputPath = e.target.value; }
          }),
          h('button', { type: 'button', class: 'btn sm', disabled: exporting, onclick: pickOutput }, 'Escolher…'),
          outputPath ? h('button', { type: 'button', class: 'btn sm ghost', disabled: exporting, onclick: () => { outputPath = ''; render(); } }, 'Padrão') : null
        ),
        h('label', { class: 'pm-check-row' },
          h('input', {
            type: 'checkbox',
            checked: overwrite,
            disabled: exporting,
            onchange: e => { overwrite = e.target.checked; }
          }),
          h('span', {}, 'Substituir se já existir')
        ),
        h('label', { class: 'pm-check-row' },
          h('input', { type: 'checkbox', checked: includePrivateVoiceReferences, disabled: exporting, onchange: e => { includePrivateVoiceReferences = e.target.checked; } }),
          h('span', {}, 'Incluir as vozes clonadas'),
          hint('As amostras de voz usadas para clonar vão dentro do pacote. Só inclua se você pode compartilhar essas vozes.', 'Vozes clonadas')
        )
      ),
      errorMsg ? h('div', { class: 'pm-alert err' }, errorMsg) : null
    );

    put(footerEl, 
      h('span', {}),
      h('div', { class: 'row' },
        h('button', { type: 'button', class: 'btn', disabled: exporting, onclick: modal.close }, 'Cancelar'),
        h('button', {
          type: 'button',
          class: 'btn primary',
          disabled: exporting || loadingEst,
          onclick: runExport
        }, exporting ? 'Exportando…' : 'Exportar')
      )
    );
  };

  render();
  loadEstimate(mode);
  return modal;
}

export function openImportPackageModal({ onImported, openEditor, initialPath = '' } = {}) {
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
    title: 'Importar pacote',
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
      inspectError = cleanUiErrorMessage(err, 'Não foi possível ler o pacote.');
    } finally {
      inspecting = false;
      if (!closed) render();
    }
  };

  const pickZipFile = async () => {
    try {
      const picked = await desktopPickPath({
        mode: 'file',
        title: 'Escolher pacote do Creative Studio',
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
        title: 'Pasta com as mídias do projeto'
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
      toast(res.project?.title ? `“${res.project.title}” importado` : 'Projeto importado');
      await onImported?.(res);
    } catch (err) {
      inspectError = cleanUiErrorMessage(err, 'Não foi possível importar o pacote.');
      toast(inspectError, true);
    } finally {
      importing = false;
      if (!closed) render();
    }
  };

  const render = () => {
    if (importResult?.project) {
      const missingCount = importResult.integrityReport?.missingCount || 0;
      put(contentEl, 
        h('div', { class: 'pkg-done-card' },
          h('div', { class: 'ds-pills' },
            h('span', { class: 'ds-badge ok' }, 'Projeto importado'),
            h('span', { class: 'ds-badge tier' }, importResult.importedMode === 'lightweight' ? 'Leve' : 'Completo'),
            missingCount > 0
              ? h('span', { class: 'ds-badge warn' }, pl(missingCount, 'mídia ausente', 'mídias ausentes'))
              : h('span', { class: 'ds-badge ok' }, 'Mídias completas')
          ),
          h('strong', { style: { fontSize: '14px' } }, importResult.project.title),
          missingCount > 0
            ? h('div', { class: 'pm-alert warn' }, `${pl(missingCount, 'mídia não veio', 'mídias não vieram')} no pacote. Dá para reconectar agora.`)
            : null,
          h('div', { class: 'row', style: { flexWrap: 'wrap', marginTop: '4px' } },
            missingCount > 0 ? h('button', {
              type: 'button',
              class: 'btn',
              onclick: () => openRelinkModal(importResult.project.id, importResult.project.title, { onRelinked: onImported })
            }, 'Reconectar mídias…') : null,
            openEditor ? h('button', {
              type: 'button',
              class: 'btn primary',
              onclick: () => {
                const pid = importResult.project.id;
                modal.close();
                openEditor(pid);
              }
            }, 'Abrir') : null
          )
        )
      );
      put(footerEl, 
        h('span', {}),
        h('button', { type: 'button', class: 'btn', onclick: modal.close }, 'Fechar')
      );
      return;
    }

    const nodes = [
      h('div', { class: 'stack', style: { gap: '6px' } },
        h('div', { class: 'ds-path-row' },
          h('input', {
            type: 'text',
            class: 'field',
            value: packagePath,
            placeholder: 'Arquivo .zip do Creative Studio',
            'aria-label': 'Arquivo do pacote',
            disabled: inspecting || importing,
            oninput: e => { packagePath = e.target.value; }
          }),
          h('button', { type: 'button', class: 'btn sm', disabled: inspecting || importing, onclick: pickZipFile }, 'Escolher…'),
          packagePath && !inspecting ? h('button', { type: 'button', class: 'btn sm', disabled: importing, onclick: () => inspectZip(packagePath) }, 'Ler') : null
        )
      )
    ];

    if (inspecting) {
      nodes.push(h('div', { class: 'note' }, 'Lendo o pacote…'));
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
                mf.mode === 'lightweight' ? 'Leve' : 'Completo'),
              sec.passed
                ? h('span', { class: 'ds-badge ok' }, 'Íntegro')
                : h('span', { class: 'ds-badge err' }, 'Corrompido')
            )
          ),
          h('div', { class: 'pkg-manifest-grid' },
            h('div', {}, h('span', { class: 'muted' }, 'Formato'), h('strong', {}, `${ps.format || '16:9'} · ${ps.resolution || '1080p'} · ${ps.fps || 30} fps`)),
            h('div', {}, h('span', { class: 'muted' }, 'Timeline'), h('strong', {}, `${fmtDur(ps.durationSeconds || 0)} · ${pl(ps.clipCount ?? 0, 'clipe')}`)),
            h('div', {}, h('span', { class: 'muted' }, 'Mídias'), h('strong', {}, `${pl(ms.includedCount ?? 0, 'incluída')}${ms.externalCount ? ` · ${pl(ms.externalCount, 'de fora', 'de fora')}` : ''}`)),
            h('div', {}, h('span', { class: 'muted' }, 'Tamanho'), h('strong', {}, `${fmtBytes(inspection.packageBytes)} · ${pl(inspection.fileCount, 'arquivo')}`))
          )
        )
      );

      if (cf.hasConflict) {
        nodes.push(
          h('div', { class: 'pm-alert warn' },
            h('div', { class: 'stack', style: { gap: '6px' } },
              h('div', {}, h('strong', {}, `Você já tem “${cf.existingProjectTitle || cf.existingProjectId}”.`)),
              h('label', { class: 'pm-check-row' },
                h('input', {
                  type: 'radio',
                  name: 'pkg-conflict',
                  checked: conflictPolicy === 'new',
                  disabled: importing,
                  onchange: () => { conflictPolicy = 'new'; confirmReplace = false; render(); }
                }),
                h('span', {}, 'Importar como cópia')
              ),
              h('label', { class: 'pm-check-row' },
                h('input', {
                  type: 'radio',
                  name: 'pkg-conflict',
                  checked: conflictPolicy === 'replace',
                  disabled: importing,
                  onchange: () => { conflictPolicy = 'replace'; render(); }
                }),
                h('span', {}, 'Substituir o que já existe')
              ),
              conflictPolicy === 'replace' ? h('label', { class: 'pm-check-row', style: { paddingLeft: '18px' } },
                h('input', {
                  type: 'checkbox',
                  checked: confirmReplace,
                  disabled: importing,
                  onchange: e => { confirmReplace = e.target.checked; render(); }
                }),
                h('span', {}, 'Substituir mesmo (o atual fica guardado num ponto de restauração)')
              ) : null
            )
          )
        );
      }

      nodes.push(
        h('div', { class: 'stack', style: { gap: '6px' } },
          h('label', { class: 'pm-field-label' }, 'Nome'),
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
            h('label', { class: 'pm-field-label' }, 'Pasta das mídias (opcional)'),
            h('div', { class: 'ds-path-row' },
              h('input', {
                type: 'text',
                class: 'field',
                value: searchMediaDirectory,
                disabled: importing,
                placeholder: 'Para reconectar ao importar',
                oninput: e => { searchMediaDirectory = e.target.value; }
              }),
              h('button', { type: 'button', class: 'btn sm', disabled: importing, onclick: pickSearchFolder }, 'Escolher…')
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
          h('span', {}, 'Fixar no topo')
        )
      );
    }

    put(contentEl, ...nodes.filter(Boolean));
    const canImport = Boolean(inspection && !inspecting && !importing && (conflictPolicy !== 'replace' || confirmReplace));
    put(footerEl, 
      h('span', {}),
      h('div', { class: 'row' },
        h('button', { type: 'button', class: 'btn', disabled: importing, onclick: modal.close }, 'Cancelar'),
        h('button', {
          type: 'button',
          class: 'btn primary',
          disabled: !canImport,
          onclick: runImport
        }, importing ? 'Importando…' : 'Importar')
      )
    );
  };

  render();
  if (initialPath) inspectZip(initialPath);
  return modal;
}
