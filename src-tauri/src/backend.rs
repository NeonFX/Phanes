use crate::deps::{log_desktop, DepsPreflight};
use crate::paths::{paths_equal_ci, utc_iso_now, AppPaths, RuntimeEndpoint};
use serde::Deserialize;
use serde_json::Value;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::os::windows::io::{AsRawHandle, RawHandle};
use std::os::windows::process::CommandExt;
use std::collections::VecDeque;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, HANDLE};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const PORT_MIN: u16 = 4177;
const PORT_MAX: u16 = 4190;
const MAX_BACKEND_LOG_BYTES: u64 = 10 * 1024 * 1024;
// Primeira abertura depois de instalar: o diagnóstico de ferramentas (FFmpeg, Python, GPU) ainda não tem cache e
// /api/status leva ~10 s numa máquina livre (medido) e passa de 20 s com o disco ocupado. 60 s dá margem; nas
// aberturas seguintes a resposta vem em ~3 s.
const STARTUP_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Debug)]
pub struct BackendHandle {
    pub port: u16,
    pub pid: u32,
    pub url: String,
    pub mcp_http_url: String,
    pub reused: bool,
    pub child: Option<Child>,
}

impl BackendHandle {
    pub fn snapshot(&self) -> BackendSnapshot {
        BackendSnapshot {
            port: self.port,
            pid: self.pid,
            url: self.url.clone(),
            mcp_http_url: self.mcp_http_url.clone(),
            reused: self.reused,
        }
    }
}

#[derive(Debug, Clone)]
pub struct BackendSnapshot {
    pub port: u16,
    pub pid: u32,
    pub url: String,
    pub mcp_http_url: String,
    pub reused: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveJobsInfo {
    #[serde(default)]
    pub has_active_jobs: bool,
    #[serde(default)]
    pub active_count: usize,
}

/// Job Object com KILL_ON_JOB_CLOSE: quando o processo dono fecha (ou é encerrado), a árvore vai junto.
/// Também usado pelo lançador `creative-studio-mcp.exe`, para o Node não ficar órfão.
pub struct JobObjectGuard {
    handle: HANDLE,
}

// Win32 Job Object handles can safely be shared and closed across threads.
unsafe impl Send for JobObjectGuard {}
unsafe impl Sync for JobObjectGuard {}

impl JobObjectGuard {
    pub fn new() -> Result<Self, String> {
        let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if handle.is_null() {
            let err = unsafe { GetLastError() };
            return Err(format!("CreateJobObjectW falhou (Win32 {err})"));
        }

        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

        let ok = unsafe {
            SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if ok == 0 {
            let err = unsafe { GetLastError() };
            unsafe { CloseHandle(handle) };
            return Err(format!("SetInformationJobObject falhou (Win32 {err})"));
        }

        Ok(Self { handle })
    }

    pub fn assign_process(&self, process_handle: RawHandle) -> Result<(), String> {
        let ok = unsafe { AssignProcessToJobObject(self.handle, process_handle as HANDLE) };
        if ok == 0 {
            let err = unsafe { GetLastError() };
            return Err(format!("AssignProcessToJobObject falhou (Win32 {err})"));
        }
        Ok(())
    }

    fn terminate(&self, exit_code: u32) -> bool {
        unsafe { TerminateJobObject(self.handle, exit_code) != 0 }
    }
}

impl Drop for JobObjectGuard {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe {
                CloseHandle(self.handle);
            }
            self.handle = std::ptr::null_mut();
        }
    }
}

struct SupervisorState {
    handle: Option<BackendHandle>,
    starting: bool,
    stopping: bool,
    job: Option<Arc<JobObjectGuard>>,
    /// Verificações seguidas sem ninguém escutando na porta de um backend reaproveitado (sem processo filho).
    unreachable_checks: u32,
}

/// Backend que parou sem o shell pedir (detectado pelo vigia).
#[derive(Debug, Clone)]
pub struct DeadBackend {
    pub port: u16,
    pub pid: u32,
    pub url: String,
    pub reason: String,
}

/// Reinícios automáticos: no máximo 3 tentativas em 60 s; depois disso fica o botão manual
/// ("Reiniciar o motor local"), que continua funcionando como antes.
pub const AUTO_RESTART_MAX: usize = 3;
pub const AUTO_RESTART_WINDOW: Duration = Duration::from_secs(60);
/// Espera antes de cada tentativa (1ª, 2ª, 3ª): a primeira é quase imediata; as outras dão tempo
/// para um problema passageiro (disco ocupado, porta presa) se resolver.
pub const AUTO_RESTART_BACKOFF: [Duration; AUTO_RESTART_MAX] = [
    Duration::from_millis(250),
    Duration::from_millis(1500),
    Duration::from_millis(4000),
];

pub struct BackendSupervisor {
    paths: AppPaths,
    inner: Mutex<SupervisorState>,
    cv: Condvar,
    cancel_start: AtomicBool,
    /// O aplicativo está fechando: o vigia não reinicia mais nada.
    exiting: AtomicBool,
    auto_restarts: Mutex<VecDeque<Instant>>,
}

impl BackendSupervisor {
    pub fn new(paths: AppPaths) -> Self {
        let job = match JobObjectGuard::new() {
            Ok(j) => {
                log_desktop(
                    &paths,
                    "INFO",
                    "backend.job",
                    "Windows Job Object criado (KILL_ON_JOB_CLOSE).",
                );
                Some(Arc::new(j))
            }
            Err(e) => {
                log_desktop(
                    &paths,
                    "WARN",
                    "backend.job",
                    &format!("Não foi possível criar Job Object inicial: {e}"),
                );
                None
            }
        };

        Self {
            paths,
            inner: Mutex::new(SupervisorState {
                handle: None,
                starting: false,
                stopping: false,
                job,
                unreachable_checks: 0,
            }),
            cv: Condvar::new(),
            cancel_start: AtomicBool::new(false),
            exiting: AtomicBool::new(false),
            auto_restarts: Mutex::new(VecDeque::new()),
        }
    }

    /// Marca o encerramento do aplicativo: a partir daqui o vigia não reinicia o backend.
    pub fn mark_exiting(&self) {
        self.exiting.store(true, Ordering::SeqCst);
    }

    pub fn is_exiting(&self) -> bool {
        self.exiting.load(Ordering::SeqCst)
    }

    /// Vigia: o backend que o shell iniciou (ou reaproveitou) parou sem ninguém pedir?
    /// Se parou, o registro dele sai do estado (o próximo `ensure_running` sobe outro) e volta a descrição.
    /// Um processo filho é julgado só pela saída do processo (um backend ocupado demorando a responder nunca é
    /// derrubado); um backend reaproveitado, sem filho, por 3 verificações seguidas sem nada escutando na porta.
    pub fn take_if_dead(&self) -> Option<DeadBackend> {
        if self.is_exiting() {
            return None;
        }
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let st: &mut SupervisorState = &mut guard;
        if st.starting || st.stopping {
            return None;
        }
        let (port, pid, url, reason) = {
            let handle = st.handle.as_mut()?;
            let reason = match handle.child.as_mut() {
                Some(child) => match child.try_wait() {
                    Ok(Some(status)) => format!("processo encerrou ({status})"),
                    _ => return None,
                },
                None => {
                    if can_connect(handle.port) {
                        st.unreachable_checks = 0;
                        return None;
                    }
                    st.unreachable_checks += 1;
                    if st.unreachable_checks < 3 {
                        return None;
                    }
                    "backend reaproveitado não responde na porta".to_string()
                }
            };
            (handle.port, handle.pid, handle.url.clone(), reason)
        };
        st.unreachable_checks = 0;
        if let Some(mut dead) = st.handle.take() {
            if let Some(mut child) = dead.child.take() {
                // processos filhos que ficaram (FFmpeg, workers) saem junto
                kill_child_process_tree(&mut child);
            }
        }
        Some(DeadBackend { port, pid, url, reason })
    }

    /// Registra uma tentativa de reinício automático. `false` quando já houve 3 nos últimos 60 s.
    pub fn allow_auto_restart(&self) -> (bool, usize) {
        let mut log = self.auto_restarts.lock().unwrap_or_else(|p| p.into_inner());
        let now = Instant::now();
        while log.front().is_some_and(|t| now.duration_since(*t) > AUTO_RESTART_WINDOW) {
            log.pop_front();
        }
        if log.len() >= AUTO_RESTART_MAX {
            return (false, log.len());
        }
        log.push_back(now);
        (true, log.len())
    }

    /// Esquece as tentativas automáticas (o usuário reiniciou pelo botão: o orçamento recomeça).
    pub fn reset_auto_restarts(&self) {
        self.auto_restarts.lock().unwrap_or_else(|p| p.into_inner()).clear();
    }

    pub fn snapshot(&self) -> Option<BackendSnapshot> {
        self.inner
            .lock()
            .ok()
            .and_then(|g| g.handle.as_ref().map(BackendHandle::snapshot))
    }

    pub fn port(&self) -> Option<u16> {
        self.inner
            .lock()
            .ok()
            .and_then(|g| g.handle.as_ref().map(|h| h.port))
    }

    pub fn start_if_needed(
        &self,
        deps: &DepsPreflight,
        allow_reuse: bool,
    ) -> Result<BackendSnapshot, String> {
        self.ensure_running(deps, allow_reuse)
    }

    pub fn ensure_running(
        &self,
        deps: &DepsPreflight,
        allow_reuse: bool,
    ) -> Result<BackendSnapshot, String> {
        self.ensure_running_on(deps, allow_reuse, None)
    }

    /// Como `ensure_running`, preferindo `preferred_port` quando ele está livre: depois de uma queda, o backend
    /// volta na mesma porta e a página aberta (servida dela) se reconecta sozinha, sem recarregar.
    pub fn ensure_running_on(
        &self,
        deps: &DepsPreflight,
        allow_reuse: bool,
        preferred_port: Option<u16>,
    ) -> Result<BackendSnapshot, String> {
        let job_for_spawn = {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            while guard.starting || guard.stopping {
                guard = self.cv.wait(guard).unwrap_or_else(|p| p.into_inner());
            }
            // o aplicativo já está fechando: não sobe um backend novo depois do desligamento
            if self.is_exiting() {
                return Err("O aplicativo está fechando; o backend não será iniciado.".to_string());
            }

            if let Some(ref mut existing) = guard.handle {
                let child_alive = existing
                    .child
                    .as_mut()
                    .map(|c| matches!(c.try_wait(), Ok(None)))
                    .unwrap_or(true);
                if child_alive && check_healthy_status(existing.port).is_some() {
                    return Ok(existing.snapshot());
                }

                // Clear stale or dead handle before starting a fresh backend
                if let Some(mut dead) = guard.handle.take() {
                    if let Some(mut c) = dead.child.take() {
                        kill_child_process_tree(&mut c);
                    }
                }
            }

            self.cancel_start.store(false, Ordering::SeqCst);
            guard.starting = true;

            if guard.job.is_none() {
                match JobObjectGuard::new() {
                    Ok(j) => guard.job = Some(Arc::new(j)),
                    Err(e) => {
                        log_desktop(
                            &self.paths,
                            "WARN",
                            "backend.job",
                            &format!("Falha ao recriar Job Object: {e}"),
                        );
                    }
                }
            }
            guard.job.clone()
        };

        let result = start_backend_with_job(
            &self.paths,
            deps,
            allow_reuse,
            job_for_spawn.as_deref(),
            &self.cancel_start,
            preferred_port,
        );

        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.starting = false;

        match result {
            Ok(mut handle) => {
                if self.cancel_start.load(Ordering::SeqCst) {
                    if let Some(mut child) = handle.child.take() {
                        kill_child_process_tree(&mut child);
                    }
                    if let Some(ref j) = job_for_spawn {
                        j.terminate(1);
                    }
                    self.cv.notify_all();
                    return Err("Inicialização do backend cancelada durante o encerramento.".to_string());
                }
                let snap = handle.snapshot();
                guard.handle = Some(handle);
                self.cv.notify_all();
                Ok(snap)
            }
            Err(err) => {
                self.cv.notify_all();
                Err(err)
            }
        }
    }

    pub fn stop(&self) {
        self.stop_inner(true);
    }

    pub fn shutdown(&self) {
        self.mark_exiting();
        self.stop_inner(false);
    }

    fn stop_inner(&self, recreate_job: bool) {
        self.cancel_start.store(true, Ordering::SeqCst);

        let (handle_opt, job_opt) = {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            while guard.starting || guard.stopping {
                guard = self.cv.wait(guard).unwrap_or_else(|p| p.into_inner());
            }
            guard.stopping = true;
            (guard.handle.take(), guard.job.take())
        };

        if let Some(mut handle) = handle_opt {
            shutdown_backend(&mut handle, &self.paths);
        }

        if let Some(job) = job_opt {
            let _ = job.terminate(0);
            drop(job);
        }

        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if recreate_job && guard.job.is_none() {
            if let Ok(new_job) = JobObjectGuard::new() {
                guard.job = Some(Arc::new(new_job));
            }
        }
        guard.stopping = false;
        self.cancel_start.store(false, Ordering::SeqCst);
        self.cv.notify_all();
    }
}

impl Drop for BackendSupervisor {
    fn drop(&mut self) {
        self.mark_exiting();
        self.stop_inner(false);
    }
}

fn can_connect(port: u16) -> bool {
    can_connect_within(port, Duration::from_millis(120))
}

/// No Windows, conectar a uma porta local fechada não falha na hora: a conexão espera o limite inteiro. Para ver se uma
/// porta está livre na abertura, um limite curto basta (uma porta com alguém escutando aceita em menos de 1 ms).
const LOOPBACK_PROBE: Duration = Duration::from_millis(50);

fn can_connect_within(port: u16, timeout: Duration) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, timeout).is_ok()
}

fn find_free_port() -> Option<u16> {
    for port in PORT_MIN..=PORT_MAX {
        if can_connect_within(port, LOOPBACK_PROBE) {
            continue;
        }
        if let Ok(listener) = TcpListener::bind(("127.0.0.1", port)) {
            drop(listener);
            return Some(port);
        }
    }
    None
}

fn decode_chunked_body(raw: &[u8]) -> String {
    let mut out = Vec::with_capacity(raw.len());
    let mut idx = 0usize;
    while idx < raw.len() {
        let rest = &raw[idx..];
        let Some(crlf) = rest.windows(2).position(|w| w == b"\r\n") else {
            break;
        };
        let size_str = std::str::from_utf8(&rest[..crlf])
            .unwrap_or("")
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
        let Ok(chunk_len) = usize::from_str_radix(size_str, 16) else {
            return String::from_utf8_lossy(raw).into_owned();
        };
        idx += crlf + 2;
        if chunk_len == 0 {
            break;
        }
        let end = (idx + chunk_len).min(raw.len());
        out.extend_from_slice(&raw[idx..end]);
        idx = (end + 2).min(raw.len());
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn http_request(
    port: u16,
    method: &str,
    path: &str,
    body: Option<&str>,
    timeout: Duration,
) -> Result<(u16, String), String> {
    http_request_ex(port, method, path, body, timeout, timeout)
}

/// Como `http_request`, com um limite próprio para a conexão (ver `LOOPBACK_PROBE`).
fn http_request_ex(
    port: u16,
    method: &str,
    path: &str,
    body: Option<&str>,
    connect_timeout: Duration,
    timeout: Duration,
) -> Result<(u16, String), String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, connect_timeout)
        .map_err(|e| format!("Falha ao conectar em 127.0.0.1:{port}: {e}"))?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let req = if let Some(b) = body {
        format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{b}",
            b.len()
        )
    } else {
        format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
        )
    };

    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("Falha ao enviar requisição HTTP: {e}"))?;

    let mut response_buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 4096];
    let deadline = Instant::now() + timeout;
    loop {
        if Instant::now() > deadline {
            break;
        }
        match stream.read(&mut tmp) {
            Ok(0) => break,
            Ok(n) => {
                response_buf.extend_from_slice(&tmp[..n]);
                if response_buf.len() > 2 * 1024 * 1024 {
                    break;
                }
            }
            Err(err)
                if err.kind() == std::io::ErrorKind::WouldBlock
                    || err.kind() == std::io::ErrorKind::TimedOut =>
            {
                break;
            }
            Err(_) => break,
        }
    }

    let header_end = response_buf
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "Resposta HTTP incompleta".to_string())?;
    let headers_raw = String::from_utf8_lossy(&response_buf[..header_end]);
    let status_line = headers_raw.lines().next().unwrap_or("");
    let status_code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or_else(|| format!("Status HTTP inválido: {status_line}"))?;

    let body_bytes = &response_buf[header_end + 4..];
    let is_chunked = headers_raw
        .lines()
        .any(|l| l.to_ascii_lowercase().contains("transfer-encoding: chunked"));
    let body_text = if is_chunked {
        decode_chunked_body(body_bytes)
    } else {
        String::from_utf8_lossy(body_bytes).into_owned()
    };

    Ok((status_code, body_text))
}

fn check_healthy_status(port: u16) -> Option<Value> {
    check_healthy_status_with(port, Duration::from_millis(750))
}

/// Para a abertura: o endpoint da execução anterior (quase sempre de um processo que já saiu) e a espera pelo Node
/// recém-criado. Uma falha aqui só faz tentar de novo ou subir um backend próprio; com o limite longo, cada porta
/// fechada custava 750 ms. Para o backend já em execução, `check_healthy_status` (uma falha lá o derruba).
fn check_healthy_status_fast(port: u16) -> Option<Value> {
    check_healthy_status_with(port, LOOPBACK_PROBE)
}

fn check_healthy_status_with(port: u16, connect_timeout: Duration) -> Option<Value> {
    let (status, body) =
        http_request_ex(port, "GET", "/api/health", None, connect_timeout, Duration::from_millis(750)).ok()?;
    if status != 200 {
        return None;
    }
    let json: Value = serde_json::from_str(&body).ok()?;
    if json.get("mcp").is_some() && json.get("storage").is_some() {
        Some(json)
    } else {
        None
    }
}

fn read_tail(path: &Path, max_bytes: usize) -> String {
    let Ok(bytes) = fs::read(path) else {
        return String::new();
    };
    let start = bytes.len().saturating_sub(max_bytes);
    String::from_utf8_lossy(&bytes[start..]).trim().to_string()
}

pub fn start_backend(
    paths: &AppPaths,
    deps: &DepsPreflight,
    allow_reuse: bool,
) -> Result<BackendHandle, String> {
    let cancel = AtomicBool::new(false);
    start_backend_with_job(paths, deps, allow_reuse, None, &cancel, None)
}

fn port_is_free(port: u16) -> bool {
    !can_connect_within(port, LOOPBACK_PROBE) && TcpListener::bind(("127.0.0.1", port)).is_ok()
}

fn start_backend_with_job(
    paths: &AppPaths,
    deps: &DepsPreflight,
    allow_reuse: bool,
    job: Option<&JobObjectGuard>,
    cancel_flag: &AtomicBool,
    preferred_port: Option<u16>,
) -> Result<BackendHandle, String> {
    let storage_root = paths.resolve_storage_root();

    // Optional safe reuse of an already-healthy Phanes backend sharing the same storage root
    if allow_reuse {
        if let Some(ep) = paths.read_runtime_endpoint() {
            if (PORT_MIN..=PORT_MAX).contains(&ep.port) {
                if let Some(status_json) = check_healthy_status_fast(ep.port) {
                    let live_storage = status_json
                        .get("storage")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if !live_storage.is_empty()
                        && paths_equal_ci(Path::new(live_storage), &storage_root)
                    {
                        log_desktop(
                            paths,
                            "INFO",
                            "backend.reuse",
                            &format!(
                                "Reutilizando backend saudável em {} (PID {})",
                                ep.url, ep.pid
                            ),
                        );
                        return Ok(BackendHandle {
                            port: ep.port,
                            pid: ep.pid,
                            url: format!("http://127.0.0.1:{}", ep.port),
                            mcp_http_url: format!("http://127.0.0.1:{}/mcp", ep.port),
                            reused: true,
                            child: None,
                        });
                    }
                }
            }
        }
    }

    let node_path = deps
        .node
        .resolved_path
        .as_deref()
        .ok_or_else(|| "node.exe não localizado para iniciar o backend.".to_string())?;
    if !paths.server_js.is_file() {
        return Err(format!(
            "server.js não encontrado em '{}'",
            paths.server_js.display()
        ));
    }

    let port = match preferred_port.filter(|p| port_is_free(*p)) {
        Some(p) => p,
        None => find_free_port().ok_or_else(|| {
            format!("Nenhuma porta livre encontrada na faixa {PORT_MIN}..={PORT_MAX}")
        })?,
    };

    let backend_log_path = paths.logs_dir.join("backend.log");
    if let Ok(meta) = fs::metadata(&backend_log_path) {
        if meta.len() > MAX_BACKEND_LOG_BYTES {
            let rotated = paths.logs_dir.join("backend.log.1");
            let _ = fs::remove_file(&rotated);
            let _ = fs::rename(&backend_log_path, &rotated);
        }
    }

    let log_out = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&backend_log_path)
        .map_err(|e| format!("Falha ao abrir '{}': {e}", backend_log_path.display()))?;
    let log_err = log_out
        .try_clone()
        .map_err(|e| format!("Falha ao duplicar descritor de log: {e}"))?;

    let mcp_launcher = deps
        .mcp_launcher
        .resolved_path
        .clone()
        .unwrap_or_else(|| {
            paths
                .install_dir
                .join("creative-studio-mcp.exe")
                .to_string_lossy()
                .into_owned()
        });

    let mut cmd = Command::new(node_path);
    cmd.arg(&paths.server_js)
        .current_dir(&paths.backend_dir)
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log_out))
        .stderr(Stdio::from(log_err))
        .env("PORT", port.to_string())
        .env("HOST", "127.0.0.1")
        .env("CREATIVE_STUDIO_DESKTOP", "1")
        .env("CREATIVE_STUDIO_INSTALL_DIR", &paths.install_dir)
        .env("CREATIVE_STUDIO_APPDATA_DIR", &paths.app_data_dir)
        .env("CREATIVE_STUDIO_STORAGE", &storage_root)
        .env("CREATIVE_STUDIO_WHISPER_MODELS_DIR", &paths.models_dir)
        .env("CREATIVE_STUDIO_MCP_LAUNCHER", &mcp_launcher);

    if let Some(ref rt_dir) = paths.runtime_dir {
        cmd.env("CREATIVE_STUDIO_RUNTIME_DIR", rt_dir);
    }

    log_desktop(
        paths,
        "INFO",
        "backend.spawn",
        &format!(
            "Iniciando '{}' '{}' na porta {} (storage='{}')",
            node_path,
            paths.server_js.display(),
            port,
            storage_root.display()
        ),
    );

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Falha ao iniciar processo Node.js ({node_path}): {e}"))?;
    let pid = child.id();

    if let Some(job_guard) = job {
        match job_guard.assign_process(child.as_raw_handle()) {
            Ok(()) => {
                log_desktop(
                    paths,
                    "INFO",
                    "backend.job",
                    &format!("Processo Node.js PID {pid} atribuído ao Job Object."),
                );
            }
            Err(e) => {
                log_desktop(
                    paths,
                    "WARN",
                    "backend.job",
                    &format!("Falha ao atribuir PID {pid} ao Job Object: {e}"),
                );
            }
        }
    }

    let deadline = Instant::now() + STARTUP_TIMEOUT;
    loop {
        if cancel_flag.load(Ordering::SeqCst) {
            kill_child_process_tree(&mut child);
            return Err("Inicialização interrompida pelo encerramento do aplicativo.".to_string());
        }

        if let Ok(Some(exit_status)) = child.try_wait() {
            let tail = read_tail(&backend_log_path, 1200);
            let msg = format!(
                "O servidor backend encerrou prematuramente ({exit_status}). Log:\n{tail}"
            );
            log_desktop(paths, "ERROR", "backend.spawn", &msg);
            return Err(msg);
        }

        if check_healthy_status_fast(port).is_some() {
            break;
        }

        if Instant::now() >= deadline {
            kill_child_process_tree(&mut child);
            let tail = read_tail(&backend_log_path, 1200);
            let msg = format!(
                "Tempo limite ({}s) aguardando /api/status em 127.0.0.1:{port}. Log:\n{tail}",
                STARTUP_TIMEOUT.as_secs()
            );
            log_desktop(paths, "ERROR", "backend.spawn", &msg);
            return Err(msg);
        }

        // cada volta custa só uma conexão recusada na hora; esperar menos mostra a página assim que o Node responde
        thread::sleep(Duration::from_millis(40));
    }

    let url = format!("http://127.0.0.1:{port}");
    let mcp_http_url = format!("{url}/mcp");

    let endpoint = RuntimeEndpoint {
        host: "127.0.0.1".to_string(),
        port,
        pid,
        url: url.clone(),
        mcp_http_url: mcp_http_url.clone(),
        mcp_stdio_launcher: mcp_launcher,
        storage_root: storage_root.to_string_lossy().into_owned(),
        app_data_dir: paths.app_data_dir.to_string_lossy().into_owned(),
        started_at: utc_iso_now(),
        version: env!("CARGO_PKG_VERSION").to_string(),
    };
    let _ = paths.write_runtime_endpoint(&endpoint);

    log_desktop(
        paths,
        "INFO",
        "backend.ready",
        &format!("Backend pronto em {url} (PID {pid})"),
    );

    Ok(BackendHandle {
        port,
        pid,
        url,
        mcp_http_url,
        reused: false,
        child: Some(child),
    })
}

pub fn query_active_jobs(port: u16) -> ActiveJobsInfo {
    match http_request(
        port,
        "GET",
        "/api/desktop/active-jobs",
        None,
        Duration::from_millis(900),
    ) {
        Ok((200, body)) => serde_json::from_str::<ActiveJobsInfo>(&body).unwrap_or_default(),
        _ => ActiveJobsInfo::default(),
    }
}

fn kill_child_process_tree(child: &mut Child) {
    let pid = child.id();
    let _ = Command::new("taskkill.exe")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    let _ = child.kill();
    let _ = child.wait();
}

pub fn shutdown_backend(handle: &mut BackendHandle, paths: &AppPaths) {
    let Some(mut child) = handle.child.take() else {
        return;
    };

    log_desktop(
        paths,
        "INFO",
        "backend.shutdown",
        &format!(
            "Encerrando backend na porta {} (PID {})",
            handle.port, handle.pid
        ),
    );

    let _ = http_request(
        handle.port,
        "POST",
        "/api/desktop/shutdown",
        Some("{\"source\":\"tauri-supervisor\"}"),
        Duration::from_millis(1200),
    );

    let wait_deadline = Instant::now() + Duration::from_millis(2500);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => {
                log_desktop(paths, "INFO", "backend.shutdown", "Backend encerrado graciosamente.");
                return;
            }
            Ok(None) => {
                if Instant::now() >= wait_deadline {
                    break;
                }
                thread::sleep(Duration::from_millis(50));
            }
            Err(_) => break,
        }
    }

    kill_child_process_tree(&mut child);
    log_desktop(
        paths,
        "WARN",
        "backend.shutdown",
        "Backend encerrado via taskkill /T /F após timeout de shutdown.",
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn job_object_kills_assigned_process_tree_on_close() {
        let job = JobObjectGuard::new().expect("CreateJobObjectW + SetInformationJobObject should succeed");
        let mut child = Command::new("cmd.exe")
            .args(["/C", "ping -n 30 127.0.0.1 >nul"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn dummy cmd child");

        job.assign_process(child.as_raw_handle())
            .expect("AssignProcessToJobObject should succeed");

        // Ensure process is initially alive
        assert!(matches!(child.try_wait(), Ok(None)));

        // Closing the Job Object handle must kill the assigned child via KILL_ON_JOB_CLOSE
        drop(job);

        let deadline = Instant::now() + Duration::from_secs(3);
        let mut exited = false;
        while Instant::now() < deadline {
            if let Ok(Some(_)) = child.try_wait() {
                exited = true;
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }

        if !exited {
            let _ = child.kill();
            let _ = child.wait();
        }
        assert!(exited, "child process should have been killed when JobObjectGuard dropped");
    }
}
