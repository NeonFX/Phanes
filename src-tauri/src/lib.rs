pub mod backend;
pub mod deps;
pub mod notify;
pub mod paths;
mod screen_studio;

use backend::{query_active_jobs, BackendSupervisor, DeadBackend, AUTO_RESTART_BACKOFF, AUTO_RESTART_MAX};
use deps::{log_desktop, run_preflight, DepsPreflight};
use paths::{canonical_clean, normalize_win_path, paths_equal_ci, resolve_paths, AppPaths, WindowBounds};
use rfd::AsyncFileDialog;
use serde::Serialize;
use serde_json::{json, Value};
use std::env;
use std::ffi::c_void;
use std::fs::{self, OpenOptions};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, RunEvent, State, Url, WebviewWindow, WindowEvent};
use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE, HWND};
use windows_sys::Win32::System::Console::{AttachConsole, GetStdHandle, ATTACH_PARENT_PROCESS, STD_OUTPUT_HANDLE};
use windows_sys::Win32::System::Threading::CreateMutexW;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    FindWindowW, MessageBoxW, SetForegroundWindow, ShowWindow, IDYES, MB_DEFBUTTON2,
    MB_ICONWARNING, MB_SETFOREGROUND, MB_YESNO, SW_RESTORE,
};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartupStatus {
    pub status: String,
    pub message: String,
    pub url: Option<String>,
    pub port: Option<u16>,
    pub pid: Option<u32>,
    pub error: Option<String>,
    pub logs_dir: String,
}

pub struct AppState {
    pub paths: AppPaths,
    pub deps: Mutex<DepsPreflight>,
    pub backend: Arc<BackendSupervisor>,
    pub startup: Mutex<StartupStatus>,
    pub last_normal_bounds: Mutex<WindowBounds>,
    pub closing_confirmed: AtomicBool,
    pub close_prompt_open: AtomicBool,
    /// Resposta da página ao pedido de gravar as edições pendentes antes de fechar (ver `flush_page_before_close`).
    close_flush: Mutex<Option<mpsc::Sender<Value>>>,
    watchdog_started: AtomicBool,
    screen: Mutex<screen_studio::ScreenStudio>,
}

impl AppState {
    pub fn shutdown_if_running(&self) {
        if let Ok(mut screen) = self.screen.lock() {
            screen.shutdown();
        }
        self.backend.shutdown();
    }
}

struct SingleInstanceGuard {
    handle: HANDLE,
}

impl Drop for SingleInstanceGuard {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe {
                CloseHandle(self.handle);
            }
        }
    }
}

fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

fn acquire_single_instance(app_data_dir: &Path) -> Option<SingleInstanceGuard> {
    let norm = app_data_dir.to_string_lossy().to_ascii_lowercase();
    let hash = fnv1a_64(norm.as_bytes());
    let mutex_name = to_wide_null(&format!("Local\\CreativeStudioDesktop_{hash:016x}"));
    let handle = unsafe { CreateMutexW(std::ptr::null(), 1, mutex_name.as_ptr()) };
    if handle.is_null() {
        return Some(SingleInstanceGuard {
            handle: std::ptr::null_mut(),
        });
    }
    if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
        unsafe { CloseHandle(handle) };
        return None;
    }
    Some(SingleInstanceGuard { handle })
}

fn focus_existing_window() {
    let title = to_wide_null("Phanes");
    let hwnd = unsafe { FindWindowW(std::ptr::null(), title.as_ptr()) };
    if !hwnd.is_null() {
        unsafe {
            ShowWindow(hwnd, SW_RESTORE);
            SetForegroundWindow(hwnd);
        }
    }
}

fn ensure_cli_console() {
    let std_out = unsafe { GetStdHandle(STD_OUTPUT_HANDLE) };
    if std_out.is_null() || std_out == -1isize as HANDLE {
        unsafe {
            let _ = AttachConsole(ATTACH_PARENT_PROCESS);
        }
    }
}

fn confirm_close_with_active_jobs(parent_hwnd: Option<HWND>, active_count: usize) -> bool {
    let title = to_wide_null("Phanes — Tarefa em andamento");
    let body = if active_count > 1 {
        format!(
            "Há {active_count} renderizações ou processamentos ativos no momento.\n\nDeseja encerrar o Phanes mesmo assim? As tarefas em execução serão interrompidas."
        )
    } else {
        "Há uma renderização ou processamento ativo no momento.\n\nDeseja encerrar o Phanes mesmo assim? A tarefa em execução será interrompida."
            .to_string()
    };
    let text = to_wide_null(&body);
    let hwnd = parent_hwnd.unwrap_or(std::ptr::null_mut());
    let result = unsafe {
        MessageBoxW(
            hwnd,
            text.as_ptr(),
            title.as_ptr(),
            MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2 | MB_SETFOREGROUND,
        )
    };
    result == IDYES
}

fn restore_window_bounds(win: &WebviewWindow, bounds: &WindowBounds) {
    let width = bounds.width.clamp(1100.0, 7680.0);
    let height = bounds.height.clamp(700.0, 4320.0);
    let _ = win.set_size(tauri::LogicalSize::new(width, height));

    if let (Some(x), Some(y)) = (bounds.x, bounds.y) {
        if let Ok(monitors) = win.available_monitors() {
            let on_any_monitor = monitors.iter().any(|m| {
                let scale = m.scale_factor();
                let pos = m.position().to_logical::<f64>(scale);
                let size = m.size().to_logical::<f64>(scale);
                let right = pos.x + size.width;
                let bottom = pos.y + size.height;
                x < right - 80.0 && (x + width) > pos.x + 80.0 && y < bottom - 60.0 && (y + height) > pos.y + 60.0
            });
            if on_any_monitor {
                let _ = win.set_position(tauri::LogicalPosition::new(x, y));
            }
        }
    }

    if bounds.maximized {
        let _ = win.maximize();
    }
}

fn capture_and_save_bounds(win: &WebviewWindow, state: &AppState) {
    let maximized = win.is_maximized().unwrap_or(false);
    let mut bounds = state
        .last_normal_bounds
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    bounds.maximized = maximized;

    if !maximized {
        if let Ok(scale) = win.scale_factor() {
            if let Ok(size) = win.inner_size() {
                let ls = size.to_logical::<f64>(scale);
                if ls.width >= 800.0 && ls.height >= 500.0 {
                    bounds.width = ls.width;
                    bounds.height = ls.height;
                }
            }
            if let Ok(pos) = win.outer_position() {
                let lp = pos.to_logical::<f64>(scale);
                bounds.x = Some(lp.x);
                bounds.y = Some(lp.y);
            }
        }
    }

    let _ = state.paths.save_window_bounds(&bounds);
}

fn open_in_explorer(target_path: &Path, reveal: bool) -> Result<(), String> {
    let cleaned = normalize_win_path(target_path.to_path_buf());
    let text = cleaned.to_string_lossy().into_owned();
    if text.contains('"') || text.chars().any(|c| c.is_control()) {
        return Err("Caminho inválido para abrir no Explorador".to_string());
    }
    if !cleaned.exists() {
        return Err(format!("Caminho não encontrado: {text}"));
    }

    if reveal && cleaned.is_file() {
        Command::new("explorer.exe")
            .raw_arg(format!("/select,\"{text}\""))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("Falha ao abrir Explorador: {e}"))?;
    } else {
        let dir = if cleaned.is_dir() {
            text
        } else {
            cleaned
                .parent()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or(text)
        };
        Command::new("explorer.exe")
            .arg(&dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("Falha ao abrir pasta no Explorador: {e}"))?;
    }
    Ok(())
}

fn open_external_in_os_browser(url_str: &str) -> Result<(), String> {
    let parsed = Url::parse(url_str.trim())
        .map_err(|_| "URL externa inválida".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("Somente URLs http:// ou https:// são permitidas".to_string());
    }
    let clean = parsed.as_str();
    if clean.contains('"') || clean.chars().any(|c| c.is_control()) {
        return Err("URL contém caracteres inválidos".to_string());
    }
    Command::new("rundll32.exe")
        .args(["url.dll,FileProtocolHandler", clean])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Falha ao abrir navegador externo: {e}"))?;
    Ok(())
}

fn resolve_dialog_dir(initial_dir: Option<&str>) -> Option<PathBuf> {
    let raw = initial_dir?.trim();
    if raw.is_empty() {
        return None;
    }
    let cleaned = normalize_win_path(PathBuf::from(raw));
    if cleaned.is_dir() {
        return Some(cleaned);
    }
    if let Some(parent) = cleaned.parent() {
        if parent.is_dir() {
            return Some(parent.to_path_buf());
        }
    }
    None
}

fn sanitize_filter_exts(exts: &[String]) -> Vec<String> {
    exts.iter()
        .filter_map(|raw| {
            let trimmed = raw.trim();
            if trimmed == "*" || trimmed == "*.*" {
                Some("*".to_string())
            } else {
                let clean = trimmed.trim_start_matches('*').trim_start_matches('.');
                if clean.is_empty() {
                    None
                } else {
                    Some(clean.to_string())
                }
            }
        })
        .collect()
}

fn build_async_dialog(
    window: &WebviewWindow,
    title: Option<String>,
    initial_dir: Option<String>,
    default_name: Option<String>,
    filters: Option<Vec<(String, Vec<String>)>>,
) -> AsyncFileDialog {
    let mut dlg = AsyncFileDialog::new().set_parent(window);

    if let Some(t) = title {
        let trimmed = t.trim();
        if !trimmed.is_empty() {
            dlg = dlg.set_title(trimmed);
        }
    }

    if let Some(dir) = resolve_dialog_dir(initial_dir.as_deref()) {
        dlg = dlg.set_directory(dir);
    }

    if let Some(name) = default_name {
        let trimmed = name.trim();
        if !trimmed.is_empty() {
            dlg = dlg.set_file_name(trimmed);
        }
    }

    if let Some(filter_list) = filters {
        for (label, exts) in filter_list {
            let clean_exts = sanitize_filter_exts(&exts);
            if !clean_exts.is_empty() {
                let name = if label.trim().is_empty() {
                    "Arquivos".to_string()
                } else {
                    label.trim().to_string()
                };
                dlg = dlg.add_filter(name, &clean_exts);
            }
        }
    }

    dlg
}

fn check_dir_writable(dir: &Path) -> bool {
    if !dir.is_dir() {
        return false;
    }
    let pid = std::process::id();
    let primary = dir.join(format!(".cs-write-test-{pid}"));
    let candidate = if primary.exists() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        dir.join(format!(".cs-write-test-{pid}-{nanos}"))
    } else {
        primary
    };

    match OpenOptions::new().write(true).create_new(true).open(&candidate) {
        Ok(file) => {
            drop(file);
            let _ = fs::remove_file(&candidate);
            true
        }
        Err(_) => false,
    }
}

fn spawn_backend_startup_worker(app_handle: AppHandle, allow_reuse: bool, stop_first: bool) {
    std::thread::spawn(move || {
        let state = app_handle.state::<AppState>();
        if stop_first {
            state.backend.stop();
        }

        let deps = {
            let mut d = state.deps.lock().unwrap();
            *d = run_preflight(&state.paths);
            d.clone()
        };

        if let Ok(mut s) = state.startup.lock() {
            s.status = "starting".to_string();
            s.message = "Iniciando servidor Node.js e verificando /api/status...".to_string();
            s.error = None;
        }

        match state.backend.ensure_running(&deps, allow_reuse) {
            Ok(snap) => {
                let url = snap.url;
                let port = snap.port;
                let pid = snap.pid;

                if let Ok(mut s) = state.startup.lock() {
                    s.status = "ready".to_string();
                    s.message = format!("Conectado em {url}");
                    s.url = Some(url.clone());
                    s.port = Some(port);
                    s.pid = Some(pid);
                    s.error = None;
                }

                if let Some(win) = app_handle.get_webview_window("main") {
                    if let Ok(parsed) = Url::parse(&format!("{url}/")) {
                        let _ = win.navigate(parsed);
                    }
                }
                spawn_backend_watchdog(app_handle.clone());
            }
            Err(err_msg) => {
                log_desktop(&state.paths, "ERROR", "startup", &err_msg);
                if let Ok(mut s) = state.startup.lock() {
                    s.status = "error".to_string();
                    s.message = "Falha ao iniciar o servidor local".to_string();
                    s.error = Some(err_msg);
                }
            }
        }
    });
}

/* ---------- Fechar sem perder edições ----------
 * A página segura edições contínuas (sliders, texto) por 350–600 ms antes de enviá-las (store.js commitSoon). Ao
 * fechar a janela, o shell pede à página que as envie e espere a gravação (window.__phanesBeforeClose →
 * flushDebounced + whenIdle) e só então desliga o backend. A página responde pelo comando `close_flush_done`; sem
 * resposta em 1,5 s (página travada, tela de inicialização sem o editor) o fechamento segue mesmo assim.
 */
const CLOSE_FLUSH_TIMEOUT: Duration = Duration::from_millis(1500);
const CLOSE_FLUSH_SCRIPT: &str = r#"(function () {
  var t = window.__TAURI__ || {};
  var inv = (t.core && t.core.invoke) || t.invoke || (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke);
  if (!inv) return;
  var done = function (report) { try { Promise.resolve(inv('close_flush_done', { report: report || {} })).catch(function () {}); } catch (e) {} };
  var flush = window.__phanesBeforeClose;
  if (typeof flush !== 'function') { done({ handled: false }); return; }
  Promise.resolve().then(flush).then(done, function (e) { done({ handled: true, error: String((e && e.message) || e) }); });
})();"#;

fn flush_page_before_close(win: &WebviewWindow, state: &AppState) {
    let (tx, rx) = mpsc::channel::<Value>();
    if let Ok(mut slot) = state.close_flush.lock() {
        *slot = Some(tx);
    }
    let t0 = Instant::now();
    let outcome = match win.eval(CLOSE_FLUSH_SCRIPT) {
        Ok(()) => rx.recv_timeout(CLOSE_FLUSH_TIMEOUT).map_err(|_| "sem resposta da página".to_string()),
        Err(e) => Err(format!("eval falhou: {e}")),
    };
    if let Ok(mut slot) = state.close_flush.lock() {
        *slot = None;
    }
    let ms = t0.elapsed().as_millis();
    match outcome {
        Ok(report) => log_desktop(
            &state.paths,
            "INFO",
            "close.flush",
            &format!("Página gravou as edições pendentes em {ms} ms antes de desligar o backend: {report}"),
        ),
        Err(why) => log_desktop(
            &state.paths,
            "WARN",
            "close.flush",
            &format!("Fechando sem confirmação da página ({why}, {ms} ms)."),
        ),
    }
}

#[tauri::command]
fn close_flush_done(state: State<'_, AppState>, report: Option<Value>) -> Value {
    if let Ok(slot) = state.close_flush.lock() {
        if let Some(tx) = slot.as_ref() {
            let _ = tx.send(report.unwrap_or(Value::Null));
        }
    }
    json!({ "ok": true })
}

/* ---------- Vigia do backend ----------
 * Se o Node cair sem o shell pedir, ele volta sozinho na mesma porta (a página aberta se reconecta; com outra porta,
 * a janela navega para ela mantendo o caminho). No máximo 3 tentativas em 60 s; depois fica o botão manual
 * "Reiniciar o motor local". O aviso de desligamento não limpo (/api/system/recovery) continua: o backend novo
 * encontra a trava de sessão do que caiu.
 */
fn notify_page(app: &AppHandle, event: &str, detail: Value) {
    if let Some(win) = app.get_webview_window("main") {
        let script = format!(
            "window.dispatchEvent(new CustomEvent({}, {{ detail: {} }}));",
            json!(event),
            detail
        );
        let _ = win.eval(&script);
    }
}

fn point_window_at_backend(app: &AppHandle, old_port: u16, snap: &backend::BackendSnapshot) {
    let Some(win) = app.get_webview_window("main") else { return };
    let current = win.url().ok();
    let on_backend = current
        .as_ref()
        .is_some_and(|u| u.scheme() == "http" && u.port() == Some(old_port));
    if on_backend && snap.port == old_port {
        notify_page(app, "phanes:backend-restarted", json!({ "url": snap.url, "port": snap.port, "pid": snap.pid }));
        return;
    }
    // outra porta (ou a janela ainda na tela de inicialização): abre o mesmo lugar no backend novo
    let target = match current {
        Some(mut u) if on_backend => {
            let _ = u.set_port(Some(snap.port));
            u
        }
        _ => match Url::parse(&format!("{}/", snap.url)) {
            Ok(u) => u,
            Err(_) => return,
        },
    };
    let _ = win.navigate(target);
}

fn recover_backend(app: &AppHandle, dead: &DeadBackend) {
    let state = app.state::<AppState>();
    let deps = state.deps.lock().unwrap_or_else(|p| p.into_inner()).clone();
    let mut last_err = String::new();
    loop {
        if state.backend.is_exiting() {
            return;
        }
        let (allowed, attempt) = state.backend.allow_auto_restart();
        if !allowed {
            break;
        }
        std::thread::sleep(AUTO_RESTART_BACKOFF[(attempt - 1).min(AUTO_RESTART_MAX - 1)]);
        if state.backend.is_exiting() {
            return;
        }
        // o usuário pode ter reiniciado pelo botão enquanto esperávamos
        if let Some(snap) = state.backend.snapshot() {
            point_window_at_backend(app, dead.port, &snap);
            return;
        }
        if let Ok(mut s) = state.startup.lock() {
            s.status = "starting".to_string();
            s.message = format!("Reiniciando o motor local após uma falha (tentativa {attempt}/{AUTO_RESTART_MAX})...");
            s.error = None;
        }
        let t0 = Instant::now();
        match state.backend.ensure_running_on(&deps, false, Some(dead.port)) {
            Ok(snap) => {
                log_desktop(
                    &state.paths,
                    "INFO",
                    "backend.watchdog",
                    &format!(
                        "Backend reiniciado automaticamente em {} (PID {}, tentativa {attempt}/{AUTO_RESTART_MAX}, {} ms).",
                        snap.url,
                        snap.pid,
                        t0.elapsed().as_millis()
                    ),
                );
                if let Ok(mut s) = state.startup.lock() {
                    s.status = "ready".to_string();
                    s.message = format!("Conectado em {}", snap.url);
                    s.url = Some(snap.url.clone());
                    s.port = Some(snap.port);
                    s.pid = Some(snap.pid);
                    s.error = None;
                }
                point_window_at_backend(app, dead.port, &snap);
                return;
            }
            Err(e) => {
                log_desktop(
                    &state.paths,
                    "ERROR",
                    "backend.watchdog",
                    &format!("Tentativa {attempt}/{AUTO_RESTART_MAX} de reiniciar o backend falhou: {e}"),
                );
                last_err = e;
            }
        }
    }
    log_desktop(
        &state.paths,
        "ERROR",
        "backend.watchdog",
        "Reinício automático esgotado (3 tentativas em 60 s); fica o botão \"Reiniciar o motor local\".",
    );
    if let Ok(mut s) = state.startup.lock() {
        s.status = "error".to_string();
        s.message = "O motor local parou e não voltou sozinho".to_string();
        s.error = Some(last_err.clone());
    }
    notify_page(app, "phanes:backend-down", json!({ "attempts": AUTO_RESTART_MAX, "error": last_err }));
}

fn spawn_backend_watchdog(app_handle: AppHandle) {
    if app_handle.state::<AppState>().watchdog_started.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(500));
        let state = app_handle.state::<AppState>();
        if state.backend.is_exiting() {
            break;
        }
        let Some(dead) = state.backend.take_if_dead() else { continue };
        log_desktop(
            &state.paths,
            "WARN",
            "backend.watchdog",
            &format!("Backend parou sem pedido do shell: {} (porta {}, PID {}).", dead.reason, dead.port, dead.pid),
        );
        recover_backend(&app_handle, &dead);
    });
}

#[tauri::command]
fn get_startup_status(state: State<'_, AppState>) -> StartupStatus {
    state.startup.lock().unwrap().clone()
}

#[tauri::command]
fn retry_startup(app: AppHandle, state: State<'_, AppState>) -> Result<Value, String> {
    if let Ok(mut s) = state.startup.lock() {
        s.status = "starting".to_string();
        s.message = "Reiniciando servidor local...".to_string();
        s.error = None;
    }
    spawn_backend_startup_worker(app, false, true);
    Ok(json!({ "ok": true }))
}

#[tauri::command]
fn get_desktop_info(state: State<'_, AppState>) -> Value {
    let deps = state.deps.lock().unwrap().clone();
    let (port, pid, url, mcp_http_url, reused) = if let Some(b) = state.backend.snapshot() {
        (
            Some(b.port),
            Some(b.pid),
            Some(b.url),
            Some(b.mcp_http_url),
            b.reused,
        )
    } else {
        (None, None, None, None, false)
    };

    json!({
        "ok": true,
        "desktop": true,
        "version": env!("CARGO_PKG_VERSION"),
        "bundledMode": state.paths.bundled_mode,
        "installDir": state.paths.install_dir,
        "runtimeDir": state.paths.runtime_dir,
        "appDataDir": state.paths.app_data_dir,
        "storageRoot": state.paths.resolve_storage_root(),
        "logsDir": state.paths.logs_dir,
        "desktopSettingsPath": state.paths.desktop_settings_path,
        "runtimeEndpointPath": state.paths.runtime_endpoint_path,
        "backendUrl": url,
        "backendPort": port,
        "backendPid": pid,
        "backendReused": reused,
        "mcpHttpUrl": mcp_http_url,
        "mcpStdioLauncher": deps.mcp_launcher.resolved_path,
        "deps": deps
    })
}

#[tauri::command]
fn reveal_in_explorer(
    target_path: Option<String>,
    path: Option<String>,
    reveal: Option<bool>,
) -> Result<Value, String> {
    let raw = target_path.or(path).unwrap_or_default();
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Caminho vazio".to_string());
    }
    open_in_explorer(Path::new(trimmed), reveal.unwrap_or(true))?;
    Ok(json!({ "ok": true }))
}

#[tauri::command]
fn open_logs_folder(state: State<'_, AppState>) -> Result<Value, String> {
    let _ = state.paths.ensure_directories();
    open_in_explorer(&state.paths.logs_dir, false)?;
    Ok(json!({ "ok": true, "path": state.paths.logs_dir }))
}

#[tauri::command]
fn open_external_url(url: String) -> Result<Value, String> {
    open_external_in_os_browser(&url)?;
    Ok(json!({ "ok": true }))
}

/// Aviso do Windows (a interface só chama quando a janela está em segundo plano e o usuário deixou os avisos ligados).
/// Síncrono de propósito: roda na thread da janela, que é a dona do HWND.
#[tauri::command]
fn notify_user(window: WebviewWindow, title: String, body: String) -> Result<Value, String> {
    let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as usize;
    notify::show(hwnd, &title, &body)?;
    Ok(json!({ "ok": true }))
}

#[tauri::command]
async fn pick_folder_dialog(
    window: WebviewWindow,
    title: Option<String>,
    initial_dir: Option<String>,
) -> Result<Value, String> {
    let dlg = build_async_dialog(&window, title, initial_dir, None, None);
    let picked = dlg.pick_folder().await;
    let Some(handle) = picked else {
        return Ok(json!({ "cancelled": true, "path": null }));
    };

    let chosen = normalize_win_path(handle.path().to_path_buf());
    let chosen_str = chosen.to_string_lossy().into_owned();
    let is_writable = check_dir_writable(&chosen);

    Ok(json!({
        "cancelled": false,
        "path": chosen_str,
        "writable": is_writable
    }))
}

#[tauri::command]
async fn pick_file_dialog(
    window: WebviewWindow,
    title: Option<String>,
    initial_dir: Option<String>,
    filters: Option<Vec<(String, Vec<String>)>>,
) -> Result<Value, String> {
    let dlg = build_async_dialog(&window, title, initial_dir, None, filters);
    let picked = dlg.pick_file().await;
    let Some(handle) = picked else {
        return Ok(json!({ "cancelled": true, "path": null }));
    };

    let chosen = normalize_win_path(handle.path().to_path_buf());
    Ok(json!({
        "cancelled": false,
        "path": chosen.to_string_lossy().into_owned()
    }))
}

#[tauri::command]
async fn save_file_dialog(
    window: WebviewWindow,
    title: Option<String>,
    initial_dir: Option<String>,
    default_name: Option<String>,
    filters: Option<Vec<(String, Vec<String>)>>,
) -> Result<Value, String> {
    let dlg = build_async_dialog(&window, title, initial_dir, default_name, filters);
    let picked = dlg.save_file().await;
    let Some(handle) = picked else {
        return Ok(json!({ "cancelled": true, "path": null }));
    };

    let chosen = normalize_win_path(handle.path().to_path_buf());
    Ok(json!({
        "cancelled": false,
        "path": chosen.to_string_lossy().into_owned()
    }))
}

#[tauri::command]
fn open_file_default(
    path: Option<String>,
    target_path: Option<String>,
) -> Result<Value, String> {
    let raw = [path, target_path]
        .into_iter()
        .flatten()
        .map(|s| s.trim().to_string())
        .find(|s| !s.is_empty())
        .ok_or_else(|| "Caminho do arquivo não informado".to_string())?;

    let cleaned = normalize_win_path(PathBuf::from(&raw));
    if !cleaned.exists() {
        return Err(format!("Arquivo não encontrado: {}", cleaned.display()));
    }
    if !cleaned.is_file() {
        return Err(format!("O caminho não é um arquivo: {}", cleaned.display()));
    }

    let resolved = canonical_clean(&cleaned);
    let text = resolved.to_string_lossy().into_owned();
    if text.contains('"') || text.chars().any(|c| c.is_control()) {
        return Err("Caminho inválido para abrir no aplicativo padrão".to_string());
    }

    Command::new("cmd.exe")
        .raw_arg(format!("/C start \"\" \"{text}\""))
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Falha ao abrir arquivo no aplicativo padrão: {e}"))?;

    Ok(json!({ "ok": true, "path": text }))
}

#[tauri::command]
fn copy_file_to_path(
    source_path: String,
    dest_path: String,
    overwrite: Option<bool>,
) -> Result<Value, String> {
    let src_trim = source_path.trim();
    let dst_trim = dest_path.trim();
    if src_trim.is_empty() {
        return Err("Caminho de origem não informado".to_string());
    }
    if dst_trim.is_empty() {
        return Err("Caminho de destino não informado".to_string());
    }

    let src = normalize_win_path(PathBuf::from(src_trim));
    if !src.exists() || !src.is_file() {
        return Err(format!("Arquivo de origem não encontrado: {}", src.display()));
    }

    let dest = normalize_win_path(PathBuf::from(dst_trim));
    let dest_str = dest.to_string_lossy().into_owned();
    if dest.exists() && !overwrite.unwrap_or(false) {
        return Err(format!("FILE_EXISTS:{dest_str}"));
    }

    if paths_equal_ci(&src, &dest) {
        let size = fs::metadata(&src).map(|m| m.len()).unwrap_or(0);
        return Ok(json!({
            "ok": true,
            "path": dest_str,
            "bytes": size
        }));
    }

    if let Some(parent) = dest.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| {
                format!(
                    "Falha ao criar diretório de destino '{}': {e}",
                    parent.display()
                )
            })?;
        }
    }

    let bytes = fs::copy(&src, &dest)
        .map_err(|e| format!("Falha ao copiar arquivo para '{}': {e}", dest.display()))?;

    Ok(json!({
        "ok": true,
        "path": dest_str,
        "bytes": bytes
    }))
}

#[tauri::command]
async fn restart_backend(app: AppHandle) -> Result<Value, String> {
    let app_for_task = app.clone();
    let snap = tauri::async_runtime::spawn_blocking(move || -> Result<backend::BackendSnapshot, String> {
        let state = app_for_task.state::<AppState>();
        log_desktop(&state.paths, "INFO", "command", "Reiniciando backend sob demanda.");
        // reinício pelo botão: o orçamento do reinício automático recomeça
        state.backend.reset_auto_restarts();
        state.backend.stop();

        let deps = {
            let mut d = state.deps.lock().unwrap();
            *d = run_preflight(&state.paths);
            d.clone()
        };

        let snap = state.backend.ensure_running(&deps, false)?;
        if let Ok(mut s) = state.startup.lock() {
            s.status = "ready".to_string();
            s.url = Some(snap.url.clone());
            s.port = Some(snap.port);
            s.pid = Some(snap.pid);
            s.error = None;
        }
        Ok(snap)
    })
    .await
    .map_err(|e| format!("Falha ao aguardar reinício do backend: {e}"))??;

    spawn_backend_watchdog(app.clone());
    // a página que pediu continua onde estava: mesma porta → só reconecta (evento); outra porta → mesmo caminho e
    // hash na porta nova. Antes a janela ia sempre para a raiz e o projeto aberto se perdia.
    let page_port = app
        .get_webview_window("main")
        .and_then(|w| w.url().ok())
        .filter(|u| u.scheme() == "http")
        .and_then(|u| u.port());
    match page_port {
        Some(port) => point_window_at_backend(&app, port, &snap),
        None => {
            if let Some(win) = app.get_webview_window("main") {
                if let Ok(parsed) = Url::parse(&format!("{}/", snap.url)) {
                    let _ = win.navigate(parsed);
                }
            }
        }
    }

    Ok(json!({
        "ok": true,
        "port": snap.port,
        "pid": snap.pid,
        "url": snap.url
    }))
}

fn run_smoke_test() -> i32 {
    ensure_cli_console();
    let paths = match resolve_paths() {
        Ok(p) => p,
        Err(e) => {
            println!("{}", json!({ "ok": false, "error": e }));
            return 1;
        }
    };

    let deps = run_preflight(&paths);
    let supervisor = BackendSupervisor::new(paths.clone());
    let snap = match supervisor.ensure_running(&deps, false) {
        Ok(h) => h,
        Err(e) => {
            println!(
                "{}",
                json!({
                    "ok": false,
                    "error": e,
                    "appDataDir": paths.app_data_dir,
                    "logsDir": paths.logs_dir
                })
            );
            return 1;
        }
    };

    let summary = json!({
        "ok": true,
        "port": snap.port,
        "pid": snap.pid,
        "url": snap.url,
        "runtimeEndpointPath": paths.runtime_endpoint_path,
        "appDataDir": paths.app_data_dir,
        "storageRoot": paths.resolve_storage_root(),
        "bundledMode": paths.bundled_mode,
        "nodePath": deps.node.resolved_path,
        "ffmpegPath": deps.ffmpeg.resolved_path,
        "pythonPath": deps.python.resolved_path,
        "mcpLauncherPath": deps.mcp_launcher.resolved_path,
        "webview2Version": deps.webview2.version
    });

    supervisor.shutdown();
    println!("{}", summary);
    0
}

pub fn run() {
    let args: Vec<String> = env::args().collect();

    if args.iter().any(|a| a == "--version" || a == "-V") {
        ensure_cli_console();
        println!("phanes {}", env!("CARGO_PKG_VERSION"));
        return;
    }

    let is_smoke_test = args.iter().any(|a| a == "--smoke-test")
        || env::var("CREATIVE_STUDIO_SMOKE_TEST").ok().as_deref() == Some("1");
    if is_smoke_test {
        let code = run_smoke_test();
        std::process::exit(code);
    }

    let paths = match resolve_paths() {
        Ok(p) => p,
        Err(e) => {
            let msg = to_wide_null(&format!("Falha ao inicializar diretórios do Phanes:\n\n{e}"));
            let title = to_wide_null("Phanes — Erro de Inicialização");
            unsafe {
                MessageBoxW(std::ptr::null_mut(), msg.as_ptr(), title.as_ptr(), MB_SETFOREGROUND);
            }
            std::process::exit(1);
        }
    };

    let _instance_guard = match acquire_single_instance(&paths.app_data_dir) {
        Some(g) => g,
        None => {
            log_desktop(
                &paths,
                "INFO",
                "single-instance",
                "Instância existente detectada; trazendo janela para o primeiro plano.",
            );
            focus_existing_window();
            return;
        }
    };

    let initial_deps = run_preflight(&paths);
    let initial_bounds = paths.load_window_bounds();
    let logs_dir_str = paths.logs_dir.to_string_lossy().into_owned();
    let supervisor = Arc::new(BackendSupervisor::new(paths.clone()));

    // O Node começa a subir já aqui, em paralelo com a janela e o WebView2 (que levam ~1 s para ficar prontos). O worker
    // do setup chama ensure_running de novo: espera esta partida terminar e encontra o backend pronto (se ela falhar,
    // tenta outra vez, como em "Tentar novamente").
    {
        let early = Arc::clone(&supervisor);
        let early_deps = initial_deps.clone();
        std::thread::spawn(move || {
            let _ = early.ensure_running(&early_deps, true);
        });
    }

    let app_state = AppState {
        startup: Mutex::new(StartupStatus {
            status: "starting".to_string(),
            message: "Inicializando motor audiovisual local...".to_string(),
            url: None,
            port: None,
            pid: None,
            error: None,
            logs_dir: logs_dir_str,
        }),
        paths,
        deps: Mutex::new(initial_deps),
        backend: supervisor,
        last_normal_bounds: Mutex::new(initial_bounds.clone()),
        closing_confirmed: AtomicBool::new(false),
        close_prompt_open: AtomicBool::new(false),
        close_flush: Mutex::new(None),
        watchdog_started: AtomicBool::new(false),
        screen: Mutex::new(screen_studio::ScreenStudio::default()),
    };

    let app = tauri::Builder::default()
        .manage(app_state)
        .invoke_handler(tauri::generate_handler![
            get_startup_status,
            retry_startup,
            get_desktop_info,
            reveal_in_explorer,
            open_logs_folder,
            open_external_url,
            pick_folder_dialog,
            pick_file_dialog,
            save_file_dialog,
            open_file_default,
            copy_file_to_path,
            restart_backend,
            close_flush_done,
            notify_user,
            screen_studio::screen_sources,
            screen_studio::screen_session
        ])
        .setup(move |app| {
            let app_handle = app.handle().clone();
            let state = app.state::<AppState>();

            if let Some(win) = app.get_webview_window("main") {
                restore_window_bounds(&win, &initial_bounds);

                let win_for_events = win.clone();
                let handle_for_events = app_handle.clone();
                win.on_window_event(move |event| {
                    let st = handle_for_events.state::<AppState>();
                    match event {
                        WindowEvent::Resized(_) | WindowEvent::Moved(_) => {
                            if !win_for_events.is_maximized().unwrap_or(false)
                                && !win_for_events.is_minimized().unwrap_or(false)
                            {
                                if let Ok(scale) = win_for_events.scale_factor() {
                                    if let Ok(mut b) = st.last_normal_bounds.lock() {
                                        if let Ok(size) = win_for_events.inner_size() {
                                            let ls = size.to_logical::<f64>(scale);
                                            if ls.width >= 800.0 && ls.height >= 500.0 {
                                                b.width = ls.width;
                                                b.height = ls.height;
                                            }
                                        }
                                        if let Ok(pos) = win_for_events.outer_position() {
                                            let lp = pos.to_logical::<f64>(scale);
                                            b.x = Some(lp.x);
                                            b.y = Some(lp.y);
                                        }
                                        b.maximized = false;
                                    }
                                }
                            }
                        }
                        WindowEvent::CloseRequested { api, .. } => {
                            if st.closing_confirmed.load(Ordering::SeqCst) {
                                return;
                            }
                            api.prevent_close();

                            if st
                                .close_prompt_open
                                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                                .is_err()
                            {
                                return;
                            }

                            let win_clone = win_for_events.clone();
                            let app_clone = handle_for_events.clone();
                            let hwnd_raw: Option<usize> = win_clone.hwnd().ok().map(|h| h.0 as usize);

                            std::thread::spawn(move || {
                                let state = app_clone.state::<AppState>();
                                let port_opt = state.backend.port();

                                let capturing = state.screen.lock().map(|screen| screen.busy()).unwrap_or(false);
                                let mut jobs_count = if capturing { 1 } else { 0 };
                                if let Some(port) = port_opt {
                                    let jobs = query_active_jobs(port);
                                    if jobs.has_active_jobs {
                                        jobs_count += jobs.active_count;
                                    }
                                }
                                let should_close = jobs_count == 0 || confirm_close_with_active_jobs(
                                    hwnd_raw.map(|v| v as *mut c_void as HWND), jobs_count);

                                if should_close {
                                    capture_and_save_bounds(&win_clone, &state);
                                    // fechando: o vigia não reinicia mais o backend; antes de desligá-lo, a página
                                    // envia as edições que ainda segurava
                                    state.backend.mark_exiting();
                                    flush_page_before_close(&win_clone, &state);
                                    state.shutdown_if_running();
                                    state.closing_confirmed.store(true, Ordering::SeqCst);
                                    state.close_prompt_open.store(false, Ordering::SeqCst);
                                    app_clone.exit(0);
                                } else {
                                    state.close_prompt_open.store(false, Ordering::SeqCst);
                                }
                            });
                        }
                        _ => {}
                    }
                });
            }

            log_desktop(
                &state.paths,
                "INFO",
                "app.setup",
                "Janela principal pronta; iniciando worker do backend.",
            );
            spawn_backend_startup_worker(app_handle, true, false);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Falha ao inicializar aplicação Tauri");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            notify::cleanup();
            let state = app_handle.state::<AppState>();
            state.shutdown_if_running();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_temp_test_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = env::temp_dir().join(format!(
            "cs-tauri-test-{tag}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp test dir");
        dir
    }

    #[test]
    fn dir_writable_probe_cleans_up_temp_file() {
        let dir = make_temp_test_dir("writable");
        assert!(check_dir_writable(&dir));
        let leftover = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .count();
        assert_eq!(leftover, 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn copy_file_to_path_respects_overwrite_and_creates_parents() {
        let dir = make_temp_test_dir("copy");
        let src = dir.join("source.mp4");
        let dest = dir.join("nested").join("output").join("copied.mp4");
        fs::write(&src, b"test-video-bytes").unwrap();

        let res1 = copy_file_to_path(
            src.to_string_lossy().into_owned(),
            dest.to_string_lossy().into_owned(),
            None,
        )
        .expect("initial copy should succeed");
        assert_eq!(res1["ok"], true);
        assert_eq!(res1["bytes"], 16);
        assert_eq!(fs::read(&dest).unwrap(), b"test-video-bytes");

        let err_exists = copy_file_to_path(
            src.to_string_lossy().into_owned(),
            dest.to_string_lossy().into_owned(),
            Some(false),
        )
        .expect_err("copy without overwrite must fail if dest exists");
        assert!(err_exists.starts_with("FILE_EXISTS:"), "got: {err_exists}");

        fs::write(&src, b"updated-bytes-12345").unwrap();
        let res2 = copy_file_to_path(
            src.to_string_lossy().into_owned(),
            dest.to_string_lossy().into_owned(),
            Some(true),
        )
        .expect("copy with overwrite=true should succeed");
        assert_eq!(res2["bytes"], 19);
        assert_eq!(fs::read(&dest).unwrap(), b"updated-bytes-12345");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn filter_and_dialog_dir_helpers_sanitize_inputs() {
        let exts = vec![
            ".mp4".to_string(),
            "*.mov".to_string(),
            " *.* ".to_string(),
            "".to_string(),
        ];
        assert_eq!(sanitize_filter_exts(&exts), vec!["mp4", "mov", "*"]);

        let dir = make_temp_test_dir("dlgdir");
        let file = dir.join("clip.mp4");
        fs::write(&file, b"abc").unwrap();

        assert_eq!(
            resolve_dialog_dir(Some(&dir.to_string_lossy())),
            Some(normalize_win_path(dir.clone()))
        );
        assert_eq!(
            resolve_dialog_dir(Some(&file.to_string_lossy())),
            Some(normalize_win_path(dir.clone()))
        );
        assert_eq!(resolve_dialog_dir(Some("   ")), None);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn open_file_default_validates_missing_path() {
        let err = open_file_default(
            Some(r"C:\nonexistent-cs-path-99999\missing.mp4".to_string()),
            None,
        )
        .expect_err("missing file must return error");
        assert!(err.contains("Arquivo não encontrado"));
    }
}
