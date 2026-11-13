use crate::paths::{normalize_win_path, utc_iso_now, AppPaths};
use serde::Serialize;
use serde_json::json;
use std::env;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use windows_sys::Win32::Foundation::ERROR_SUCCESS;
use windows_sys::Win32::System::Registry::{
    RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE,
    KEY_READ, REG_SZ,
};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DepResolution {
    pub id: String,
    pub available: bool,
    pub resolved_path: Option<String>,
    pub source_tier: String,
    pub details: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebView2Status {
    pub available: bool,
    pub version: Option<String>,
    pub location: Option<String>,
    pub registry_hive: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DepsPreflight {
    pub node: DepResolution,
    pub ffmpeg: DepResolution,
    pub ffprobe: DepResolution,
    pub python: DepResolution,
    pub mcp_launcher: DepResolution,
    pub webview2: WebView2Status,
}

const MAX_DESKTOP_LOG_BYTES: u64 = 5 * 1024 * 1024;
const WEBVIEW2_CLIENT_GUID: &str = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";

pub fn log_desktop(paths: &AppPaths, level: &str, component: &str, message: &str) {
    let _ = fs::create_dir_all(&paths.logs_dir);
    let log_path = paths.logs_dir.join("desktop.log");

    if let Ok(meta) = fs::metadata(&log_path) {
        if meta.len() > MAX_DESKTOP_LOG_BYTES {
            let rotated = paths.logs_dir.join("desktop.log.1");
            let _ = fs::remove_file(&rotated);
            let _ = fs::rename(&log_path, &rotated);
        }
    }

    let line = json!({
        "ts": utc_iso_now(),
        "level": level,
        "component": component,
        "pid": std::process::id(),
        "message": message
    });

    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&log_path) {
        let _ = writeln!(f, "{}", line);
    }
}

fn search_on_path(binary_name: &str, skip_windows_apps: bool) -> Option<PathBuf> {
    let path_var = env::var_os("PATH")?;
    for dir in env::split_paths(&path_var) {
        if skip_windows_apps
            && dir
                .to_string_lossy()
                .to_ascii_lowercase()
                .contains("windowsapps")
        {
            continue;
        }
        let candidate = dir.join(binary_name);
        if candidate.is_file() {
            return Some(normalize_win_path(candidate));
        }
    }
    None
}

fn read_configured_tool_path(paths: &AppPaths, key: &str) -> Option<PathBuf> {
    let settings = paths.read_desktop_settings();
    let val = settings
        .get("externalToolPaths")
        .and_then(|v| v.get(key))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let p = normalize_win_path(PathBuf::from(val));
    if p.is_file() {
        Some(p)
    } else {
        None
    }
}

pub fn resolve_node_binary(paths: &AppPaths) -> DepResolution {
    // Tier 1: Bundled runtime
    if let Some(ref rt) = paths.runtime_dir {
        let bundled = rt.join("node").join("node.exe");
        if bundled.is_file() {
            return DepResolution {
                id: "node".into(),
                available: true,
                resolved_path: Some(bundled.to_string_lossy().into_owned()),
                source_tier: "bundled".into(),
                details: "Node.js empacotado com o aplicativo".into(),
            };
        }
    }

    // Tier 2: Managed tools directory
    let managed = paths.tools_dir.join("node").join("node.exe");
    if managed.is_file() {
        return DepResolution {
            id: "node".into(),
            available: true,
            resolved_path: Some(managed.to_string_lossy().into_owned()),
            source_tier: "managed".into(),
            details: "Node.js gerenciado em AppData".into(),
        };
    }

    // Tier 3: Configured / env override
    if let Ok(env_node) = env::var("CREATIVE_STUDIO_NODE_PATH") {
        let p = normalize_win_path(PathBuf::from(env_node.trim()));
        if p.is_file() {
            return DepResolution {
                id: "node".into(),
                available: true,
                resolved_path: Some(p.to_string_lossy().into_owned()),
                source_tier: "external_configured".into(),
                details: "Definido via CREATIVE_STUDIO_NODE_PATH".into(),
            };
        }
    }
    if let Some(cfg) = read_configured_tool_path(paths, "node") {
        return DepResolution {
            id: "node".into(),
            available: true,
            resolved_path: Some(cfg.to_string_lossy().into_owned()),
            source_tier: "external_configured".into(),
            details: "Configurado em desktop-settings.json".into(),
        };
    }

    // Tier 4: System discovery (for dev mode)
    let mut sys_candidates = vec![
        PathBuf::from(r"C:\Program Files\nodejs\node.exe"),
        PathBuf::from(r"C:\Program Files (x86)\nodejs\node.exe"),
    ];
    if let Ok(local_app_data) = env::var("LOCALAPPDATA") {
        sys_candidates.push(
            PathBuf::from(local_app_data)
                .join("Programs")
                .join("nodejs")
                .join("node.exe"),
        );
    }
    for cand in sys_candidates {
        if cand.is_file() {
            return DepResolution {
                id: "node".into(),
                available: true,
                resolved_path: Some(cand.to_string_lossy().into_owned()),
                source_tier: "system_discovered".into(),
                details: "Node.js instalado no sistema".into(),
            };
        }
    }
    if let Some(on_path) = search_on_path("node.exe", true) {
        return DepResolution {
            id: "node".into(),
            available: true,
            resolved_path: Some(on_path.to_string_lossy().into_owned()),
            source_tier: "system_discovered".into(),
            details: "Node.js descoberto no PATH".into(),
        };
    }

    DepResolution {
        id: "node".into(),
        available: false,
        resolved_path: None,
        source_tier: "missing".into(),
        details: "node.exe não encontrado no runtime empacotado nem no sistema".into(),
    }
}

fn resolve_ffmpeg_pair(paths: &AppPaths) -> (DepResolution, DepResolution) {
    let mut ffmpeg = DepResolution {
        id: "ffmpeg".into(),
        available: false,
        resolved_path: None,
        source_tier: "missing".into(),
        details: "ffmpeg.exe não localizado".into(),
    };
    let mut ffprobe = DepResolution {
        id: "ffprobe".into(),
        available: false,
        resolved_path: None,
        source_tier: "missing".into(),
        details: "ffprobe.exe não localizado".into(),
    };

    // Tier 1: Bundled
    if let Some(ref rt) = paths.runtime_dir {
        let f_bundled = rt.join("ffmpeg").join("ffmpeg.exe");
        let p_bundled = rt.join("ffmpeg").join("ffprobe.exe");
        if f_bundled.is_file() {
            ffmpeg = DepResolution {
                id: "ffmpeg".into(),
                available: true,
                resolved_path: Some(f_bundled.to_string_lossy().into_owned()),
                source_tier: "bundled".into(),
                details: "FFmpeg empacotado".into(),
            };
        }
        if p_bundled.is_file() {
            ffprobe = DepResolution {
                id: "ffprobe".into(),
                available: true,
                resolved_path: Some(p_bundled.to_string_lossy().into_owned()),
                source_tier: "bundled".into(),
                details: "FFprobe empacotado".into(),
            };
        }
    }

    // Tier 2: Managed
    if !ffmpeg.available {
        for cand in [
            paths.tools_dir.join("ffmpeg").join("ffmpeg.exe"),
            paths.tools_dir.join("ffmpeg").join("bin").join("ffmpeg.exe"),
        ] {
            if cand.is_file() {
                ffmpeg = DepResolution {
                    id: "ffmpeg".into(),
                    available: true,
                    resolved_path: Some(cand.to_string_lossy().into_owned()),
                    source_tier: "managed".into(),
                    details: "FFmpeg gerenciado em AppData".into(),
                };
                break;
            }
        }
    }
    if !ffprobe.available {
        for cand in [
            paths.tools_dir.join("ffmpeg").join("ffprobe.exe"),
            paths
                .tools_dir
                .join("ffmpeg")
                .join("bin")
                .join("ffprobe.exe"),
        ] {
            if cand.is_file() {
                ffprobe = DepResolution {
                    id: "ffprobe".into(),
                    available: true,
                    resolved_path: Some(cand.to_string_lossy().into_owned()),
                    source_tier: "managed".into(),
                    details: "FFprobe gerenciado em AppData".into(),
                };
                break;
            }
        }
    }

    // Tier 3: Configured / env
    if !ffmpeg.available {
        if let Ok(env_ff) = env::var("CREATIVE_STUDIO_FFMPEG_PATH") {
            let p = normalize_win_path(PathBuf::from(env_ff.trim()));
            if p.is_file() {
                ffmpeg = DepResolution {
                    id: "ffmpeg".into(),
                    available: true,
                    resolved_path: Some(p.to_string_lossy().into_owned()),
                    source_tier: "external_configured".into(),
                    details: "Definido via CREATIVE_STUDIO_FFMPEG_PATH".into(),
                };
            }
        } else if let Some(cfg) = read_configured_tool_path(paths, "ffmpeg") {
            ffmpeg = DepResolution {
                id: "ffmpeg".into(),
                available: true,
                resolved_path: Some(cfg.to_string_lossy().into_owned()),
                source_tier: "external_configured".into(),
                details: "Configurado em desktop-settings.json".into(),
            };
        }
    }

    // Sibling ffprobe check
    if !ffprobe.available {
        if let Some(ref f_path) = ffmpeg.resolved_path {
            if let Some(parent) = Path::new(f_path).parent() {
                let sibling = parent.join("ffprobe.exe");
                if sibling.is_file() {
                    ffprobe = DepResolution {
                        id: "ffprobe".into(),
                        available: true,
                        resolved_path: Some(sibling.to_string_lossy().into_owned()),
                        source_tier: ffmpeg.source_tier.clone(),
                        details: "FFprobe ao lado do FFmpeg".into(),
                    };
                }
            }
        }
    }

    // Tier 4: PATH / WinGet fallback (dev mode or unbundled fallback)
    if !ffmpeg.available {
        if let Some(on_path) = search_on_path("ffmpeg.exe", true) {
            ffmpeg = DepResolution {
                id: "ffmpeg".into(),
                available: true,
                resolved_path: Some(on_path.to_string_lossy().into_owned()),
                source_tier: "system_discovered".into(),
                details: "FFmpeg descoberto no PATH".into(),
            };
        }
    }
    if !ffprobe.available {
        if let Some(on_path) = search_on_path("ffprobe.exe", true) {
            ffprobe = DepResolution {
                id: "ffprobe".into(),
                available: true,
                resolved_path: Some(on_path.to_string_lossy().into_owned()),
                source_tier: "system_discovered".into(),
                details: "FFprobe descoberto no PATH".into(),
            };
        }
    }

    (ffmpeg, ffprobe)
}

fn resolve_python_binary(paths: &AppPaths) -> DepResolution {
    if let Some(ref rt) = paths.runtime_dir {
        let bundled = rt.join("python").join("python.exe");
        if bundled.is_file() {
            return DepResolution {
                id: "python".into(),
                available: true,
                resolved_path: Some(bundled.to_string_lossy().into_owned()),
                source_tier: "bundled".into(),
                details: "Python relocável empacotado".into(),
            };
        }
    }

    let managed = paths.tools_dir.join("python").join("python.exe");
    if managed.is_file() {
        return DepResolution {
            id: "python".into(),
            available: true,
            resolved_path: Some(managed.to_string_lossy().into_owned()),
            source_tier: "managed".into(),
            details: "Python gerenciado em AppData".into(),
        };
    }

    if !paths.bundled_mode {
        let dev_venv = paths
            .backend_dir
            .join(".venv")
            .join("Scripts")
            .join("python.exe");
        if dev_venv.is_file() {
            return DepResolution {
                id: "python".into(),
                available: true,
                resolved_path: Some(dev_venv.to_string_lossy().into_owned()),
                source_tier: "external_configured".into(),
                details: "Ambiente virtual .venv do workspace".into(),
            };
        }
    }

    if let Ok(env_py) = env::var("CREATIVE_STUDIO_PYTHON") {
        let p = normalize_win_path(PathBuf::from(env_py.trim()));
        if p.is_file() {
            return DepResolution {
                id: "python".into(),
                available: true,
                resolved_path: Some(p.to_string_lossy().into_owned()),
                source_tier: "external_configured".into(),
                details: "Definido via CREATIVE_STUDIO_PYTHON".into(),
            };
        }
    }

    if let Some(cfg) = read_configured_tool_path(paths, "python") {
        return DepResolution {
            id: "python".into(),
            available: true,
            resolved_path: Some(cfg.to_string_lossy().into_owned()),
            source_tier: "external_configured".into(),
            details: "Configurado em desktop-settings.json".into(),
        };
    }

    if let Some(on_path) = search_on_path("python.exe", true) {
        return DepResolution {
            id: "python".into(),
            available: true,
            resolved_path: Some(on_path.to_string_lossy().into_owned()),
            source_tier: "system_discovered".into(),
            details: "Python descoberto no PATH".into(),
        };
    }

    DepResolution {
        id: "python".into(),
        available: false,
        resolved_path: None,
        source_tier: "missing".into(),
        details: "Python não localizado (transcrição local indisponível)".into(),
    }
}

pub fn resolve_mcp_launcher(paths: &AppPaths) -> DepResolution {
    let sibling = paths.install_dir.join("creative-studio-mcp.exe");
    if sibling.is_file() {
        return DepResolution {
            id: "mcpLauncher".into(),
            available: true,
            resolved_path: Some(sibling.to_string_lossy().into_owned()),
            source_tier: if paths.bundled_mode {
                "bundled".into()
            } else {
                "workspace_target".into()
            },
            details: "Launcher nativo MCP stdio".into(),
        };
    }

    if let Ok(env_mcp) = env::var("CREATIVE_STUDIO_MCP_LAUNCHER") {
        let p = normalize_win_path(PathBuf::from(env_mcp.trim()));
        if p.is_file() {
            return DepResolution {
                id: "mcpLauncher".into(),
                available: true,
                resolved_path: Some(p.to_string_lossy().into_owned()),
                source_tier: "external_configured".into(),
                details: "Definido via CREATIVE_STUDIO_MCP_LAUNCHER".into(),
            };
        }
    }

    DepResolution {
        id: "mcpLauncher".into(),
        available: false,
        resolved_path: None,
        source_tier: "missing".into(),
        details: "creative-studio-mcp.exe não localizado ao lado do executável".into(),
    }
}

fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn read_reg_sz(root: HKEY, subkey: &str, value_name: &str) -> Option<String> {
    let subkey_w = to_wide_null(subkey);
    let val_w = to_wide_null(value_name);
    let mut hkey: HKEY = std::ptr::null_mut();

    let status = unsafe { RegOpenKeyExW(root, subkey_w.as_ptr(), 0, KEY_READ, &mut hkey) };
    if status != ERROR_SUCCESS {
        return None;
    }

    let mut reg_type: u32 = 0;
    let mut buf_bytes: u32 = 0;
    let query_len = unsafe {
        RegQueryValueExW(
            hkey,
            val_w.as_ptr(),
            std::ptr::null_mut(),
            &mut reg_type,
            std::ptr::null_mut(),
            &mut buf_bytes,
        )
    };
    if query_len != ERROR_SUCCESS || reg_type != REG_SZ || buf_bytes < 2 {
        unsafe { RegCloseKey(hkey) };
        return None;
    }

    let mut buf: Vec<u16> = vec![0u16; (buf_bytes as usize + 1) / 2];
    let mut actual_bytes = (buf.len() * 2) as u32;
    let query_val = unsafe {
        RegQueryValueExW(
            hkey,
            val_w.as_ptr(),
            std::ptr::null_mut(),
            &mut reg_type,
            buf.as_mut_ptr() as *mut u8,
            &mut actual_bytes,
        )
    };
    unsafe { RegCloseKey(hkey) };

    if query_val != ERROR_SUCCESS {
        return None;
    }

    let len_u16 = (actual_bytes as usize) / 2;
    let slice = &buf[..len_u16.min(buf.len())];
    let end = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
    let s = String::from_utf16_lossy(&slice[..end]).trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

pub fn detect_webview2() -> WebView2Status {
    let candidates = [
        (
            HKEY_LOCAL_MACHINE,
            "HKLM\\WOW6432Node",
            format!(r"SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{WEBVIEW2_CLIENT_GUID}"),
        ),
        (
            HKEY_LOCAL_MACHINE,
            "HKLM",
            format!(r"SOFTWARE\Microsoft\EdgeUpdate\Clients\{WEBVIEW2_CLIENT_GUID}"),
        ),
        (
            HKEY_CURRENT_USER,
            "HKCU",
            format!(r"Software\Microsoft\EdgeUpdate\Clients\{WEBVIEW2_CLIENT_GUID}"),
        ),
    ];

    for (hive, hive_name, subkey) in candidates {
        if let Some(pv) = read_reg_sz(hive, &subkey, "pv") {
            if pv != "0.0.0.0" {
                let location = read_reg_sz(hive, &subkey, "location");
                return WebView2Status {
                    available: true,
                    version: Some(pv),
                    location,
                    registry_hive: Some(hive_name.to_string()),
                };
            }
        }
    }

    WebView2Status {
        available: false,
        version: None,
        location: None,
        registry_hive: None,
    }
}

pub fn run_preflight(paths: &AppPaths) -> DepsPreflight {
    let node = resolve_node_binary(paths);
    let (ffmpeg, ffprobe) = resolve_ffmpeg_pair(paths);
    let python = resolve_python_binary(paths);
    let mcp_launcher = resolve_mcp_launcher(paths);
    let webview2 = detect_webview2();

    let preflight = DepsPreflight {
        node,
        ffmpeg,
        ffprobe,
        python,
        mcp_launcher,
        webview2,
    };

    log_desktop(
        paths,
        "INFO",
        "deps.preflight",
        &format!(
            "bundled={} node={}({}) ffmpeg={}({}) ffprobe={}({}) python={}({}) webview2={}",
            paths.bundled_mode,
            preflight.node.available,
            preflight.node.source_tier,
            preflight.ffmpeg.available,
            preflight.ffmpeg.source_tier,
            preflight.ffprobe.available,
            preflight.ffprobe.source_tier,
            preflight.python.available,
            preflight.python.source_tier,
            preflight
                .webview2
                .version
                .as_deref()
                .unwrap_or("missing")
        ),
    );

    preflight
}
