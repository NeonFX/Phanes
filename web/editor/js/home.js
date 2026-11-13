// Tela inicial: projetos editáveis, modelos, Configurações do Sistema, Whisper, MCP e Onboarding.
import {
  state, h, toast, api, apiUrl, fmtDur, fmtBytes, copyText,
  cleanUiErrorMessage, navigateToStudio,
  isTauriDesktop, desktopIcon, desktopOpenPath, desktopPickPath, desktopRestartBackend,
  refreshDesktopSettings, saveDesktopSettings, refreshDesktopDependencies,
  refreshDesktopStorage, refreshWhisperModels, refreshMcpInfo,
  registerDesktopUi
} from './store.js';
import { icon } from './icons.js';
import { openModal } from './ui.js';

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

/* ---------- Modal de Configurações: Sistema, Whisper e MCP ---------- */

export function openDesktopSettings(initialTab = 'system', opts = {}) {
  closeActiveOverlay();

  let activeTab = ['system', 'whisper', 'mcp'].includes(initialTab) ? initialTab : 'system';
  let closed = false;
  let whisperPollTimer = null;
  let busyAction = null;
  let diagnosticsResult = null;
  let mcpTestResult = null;
  let mcpPreviewKey = 'claudeDesktop';
  let settingsDraft = { ...(state.desktop.settings || {}) };
  let settingsLoaded = false;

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

  const renderContent = () => {
    const fn = activeTab === 'whisper' ? renderWhisperTab : activeTab === 'mcp' ? renderMcpTab : renderSystemTab;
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
  root.replaceChildren(h('div', { class: 'home' }, h('div', { class: 'note' }, 'Carregando projetos…')));
  let data;
  try { data = await api('/editor/projects'); } catch (err) { root.replaceChildren(h('div', { class: 'home' }, h('div', { class: 'note' }, `Não foi possível carregar os projetos: ${err.message}`))); return; }
  const refresh = () => renderHome(root, openEditor);

  const create = async tpl => {
    const title = prompt('Nome do projeto', tpl.id.startsWith('blank') ? 'Novo vídeo' : tpl.name);
    if (title === null) return;
    try {
      const res = await api('/editor/projects', { json: { title: title.trim() || 'Novo vídeo', templateId: tpl.id } });
      openEditor(res.project.id);
    } catch (err) { toast(err.message, true); }
  };

  const shape = fmt => { const [a, b] = fmt.split(':').map(Number); const k = 30 / Math.max(a, b); return h('span', { class: 'shape', style: { width: `${a * k}px`, height: `${b * k}px` } }); };
  const allProjects = [...data.projects].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  let filterQuery = '';

  const countHeading = h('h2', {});
  const gridHost = h('div', {});
  const searchIn = h('input', {
    type: 'search',
    class: 'field home-search',
    placeholder: 'Buscar projeto por nome ou formato…',
    oninput: e => { filterQuery = e.target.value.trim().toLowerCase(); renderProjects(); }
  });

  const renderProjects = () => {
    const projects = filterQuery
      ? allProjects.filter(p => `${p.title} ${p.format} ${p.id}`.toLowerCase().includes(filterQuery))
      : allProjects;
    countHeading.textContent = filterQuery ? `Projetos (${projects.length} de ${allProjects.length})` : `Projetos (${allProjects.length})`;
    gridHost.replaceChildren(projects.length ? h('div', { class: 'proj-grid' }, projects.map(p => h('div', { class: 'proj', onclick: () => openEditor(p.id) },
      h('div', { class: 'poster', style: p.clipCount ? { backgroundImage: `url(${apiUrl(`/projects/${p.id}/frame?t=${Math.min(1, p.duration / 2).toFixed(2)}&w=480&r=${encodeURIComponent(p.revision || '')}`)})` } : null }, p.clipCount ? null : h('span', { html: icon('film', 28) })),
      h('div', { class: 'meta' }, h('b', {}, p.title), h('span', {}, `${p.format} · ${fmtDur(p.duration)} · ${p.clipCount} clipes${p.updatedAt ? ' · ' + new Date(p.updatedAt).toLocaleDateString() : ''}`)),
      h('div', { class: 'acts' },
        h('button', {
          class: 'ib',
          title: 'Renomear',
          html: icon('edit', 14),
          onclick: async ev => {
            ev.stopPropagation();
            const next = prompt('Novo nome do projeto', p.title);
            if (next === null) return;
            const title = next.trim();
            if (!title || title === p.title) return;
            try {
              await api(`/projects/${p.id}`, { method: 'PATCH', json: { title } });
              toast('Projeto renomeado');
              refresh();
            } catch (err) { toast(err.message, true); }
          }
        }),
        h('button', { class: 'ib', title: 'Duplicar', html: icon('copy', 14), onclick: async ev => { ev.stopPropagation(); try { await api(`/projects/${p.id}/duplicate`, { method: 'POST' }); refresh(); } catch (err) { toast(err.message, true); } } }),
        h('button', { class: 'ib', title: 'Excluir', html: icon('trash', 14), onclick: async ev => { ev.stopPropagation(); if (!confirm(`Excluir o projeto "${p.title}" e todas as suas mídias? Esta ação não pode ser desfeita.`)) return; try { await api(`/projects/${p.id}`, { method: 'DELETE' }); refresh(); } catch (err) { toast(err.message, true); } } })))))
      : h('div', { class: 'dropzone' }, filterQuery ? 'Nenhum projeto corresponde ao filtro.' : 'Nenhum projeto ainda. Crie o primeiro a partir de um modelo acima.'));
  };

  renderProjects();
  root.replaceChildren(h('div', { class: 'home' },
    h('div', { class: 'home-top' },
      h('button', { type: 'button', class: 'btn nav-back-btn', title: 'Voltar ao Creative Studio', onclick: () => navigateToStudio(), html: `${icon('back', 14)}<span>Voltar ao Studio</span>` }),
      h('h1', {}, 'Editor de Vídeo'), h('span', { class: 'sp' }),
      h('button', { class: 'btn', onclick: () => openDesktopSettings('system'), html: `${desktopIcon('settings', 14)} Configurações` }),
      h('button', { class: 'btn', onclick: () => openDesktopSettings('system', { runDiagnose: true }), html: `${icon('insight', 14)} Diagnóstico` }),
      h('button', { class: 'btn primary', onclick: () => create(data.templates[0]), html: `${icon('plus', 14)} Novo projeto` })),
    h('h2', {}, 'Começar de um modelo'),
    h('div', { class: 'tpl-row' }, data.templates.map(t => h('button', { class: 'tpl', onclick: () => create(t) }, shape(t.format), h('div', {}, h('b', {}, t.name), h('span', {}, t.description || t.format))))),
    h('div', { class: 'home-proj-head' }, countHeading, searchIn),
    gridHost));

  checkAutoOnboardingAndDeepLinks();
}
