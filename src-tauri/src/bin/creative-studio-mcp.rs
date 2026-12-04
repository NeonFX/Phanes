use creative_studio_lib::backend::JobObjectGuard;
use creative_studio_lib::deps::resolve_node_binary;
use creative_studio_lib::paths::{resolve_paths, utc_iso_now, AppPaths};
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::process::{Command, Stdio};
use std::thread;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const MAX_MCP_LOG_BYTES: u64 = 5 * 1024 * 1024;

fn log_mcp(paths: &AppPaths, message: &str) {
    let _ = fs::create_dir_all(&paths.logs_dir);
    let log_path = paths.logs_dir.join("mcp.log");
    if let Ok(meta) = fs::metadata(&log_path) {
        if meta.len() > MAX_MCP_LOG_BYTES {
            let rotated = paths.logs_dir.join("mcp.log.1");
            let _ = fs::remove_file(&rotated);
            let _ = fs::rename(&log_path, &rotated);
        }
    }
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&log_path) {
        let _ = writeln!(f, "[{}] {}", utc_iso_now(), message);
    }
}

fn main() {
    // IMPORTANT: Never write anything to stdout! stdout is strictly reserved for MCP JSON-RPC frames.
    let paths = match resolve_paths() {
        Ok(p) => p,
        Err(e) => {
            eprintln!("[creative-studio-mcp] Erro ao resolver caminhos: {e}");
            std::process::exit(1);
        }
    };

    let node_res = resolve_node_binary(&paths);
    let Some(node_path) = node_res.resolved_path else {
        let msg = "node.exe não encontrado para executar o servidor MCP stdio";
        log_mcp(&paths, &format!("ERROR: {msg}"));
        eprintln!("[creative-studio-mcp] {msg}");
        std::process::exit(1);
    };

    if !paths.mcp_stdio_js.is_file() {
        let msg = format!(
            "Script MCP stdio não encontrado em '{}'",
            paths.mcp_stdio_js.display()
        );
        log_mcp(&paths, &format!("ERROR: {msg}"));
        eprintln!("[creative-studio-mcp] {msg}");
        std::process::exit(1);
    }

    let storage_root = paths.resolve_storage_root();
    log_mcp(
        &paths,
        &format!(
            "INFO: launching stdio MCP bundled={} node='{}' ({}) script='{}' storage='{}' appData='{}'",
            paths.bundled_mode,
            node_path,
            node_res.source_tier,
            paths.mcp_stdio_js.display(),
            storage_root.display(),
            paths.app_data_dir.display()
        ),
    );

    let mut cmd = Command::new(&node_path);
    cmd.arg(&paths.mcp_stdio_js)
        .current_dir(&paths.backend_dir)
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::piped())
        .env("CREATIVE_STUDIO_DESKTOP", "1")
        .env("CREATIVE_STUDIO_INSTALL_DIR", &paths.install_dir)
        .env("CREATIVE_STUDIO_APPDATA_DIR", &paths.app_data_dir)
        .env("CREATIVE_STUDIO_STORAGE", &storage_root)
        .env("CREATIVE_STUDIO_WHISPER_MODELS_DIR", &paths.models_dir);

    if let Some(ref rt) = paths.runtime_dir {
        cmd.env("CREATIVE_STUDIO_RUNTIME_DIR", rt);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let msg = format!("Falha ao iniciar '{}': {e}", node_path);
            log_mcp(&paths, &format!("ERROR: {msg}"));
            eprintln!("[creative-studio-mcp] {msg}");
            std::process::exit(1);
        }
    };

    // Clientes MCP encerram o lançador com TerminateProcess (só este processo, não a árvore). No Job Object o
    // Node morre junto; sem ele ficava órfão segurando o stdio do cliente. O handle fecha quando este processo sai.
    let _job = match JobObjectGuard::new() {
        Ok(job) => match job.assign_process(child.as_raw_handle()) {
            Ok(()) => Some(job),
            Err(e) => {
                log_mcp(&paths, &format!("WARN: {e}; o Node segue sem Job Object"));
                None
            }
        },
        Err(e) => {
            log_mcp(&paths, &format!("WARN: {e}; o Node segue sem Job Object"));
            None
        }
    };

    let stderr_handle = child.stderr.take().map(|mut child_err| {
        let log_path = paths.logs_dir.join("mcp.log");
        thread::spawn(move || {
            let mut buf = [0u8; 4096];
            let mut log_file = OpenOptions::new().create(true).append(true).open(&log_path).ok();
            let mut parent_stderr = io::stderr();
            loop {
                match child_err.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let chunk = &buf[..n];
                        let _ = parent_stderr.write_all(chunk);
                        let _ = parent_stderr.flush();
                        if let Some(ref mut f) = log_file {
                            let _ = f.write_all(chunk);
                            let _ = f.flush();
                        }
                    }
                }
            }
        })
    });

    let status = child.wait();
    if let Some(h) = stderr_handle {
        let _ = h.join();
    }

    match status {
        Ok(s) => {
            let code = s.code().unwrap_or(1);
            log_mcp(&paths, &format!("INFO: child exited with status {code}"));
            std::process::exit(code);
        }
        Err(e) => {
            log_mcp(&paths, &format!("ERROR: wait failed: {e}"));
            std::process::exit(1);
        }
    }
}
