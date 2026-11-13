use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowBounds {
    pub width: f64,
    pub height: f64,
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default)]
    pub maximized: bool,
}

impl Default for WindowBounds {
    fn default() -> Self {
        Self {
            width: 1440.0,
            height: 900.0,
            x: None,
            y: None,
            maximized: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeEndpoint {
    pub host: String,
    pub port: u16,
    pub pid: u32,
    pub url: String,
    pub mcp_http_url: String,
    pub mcp_stdio_launcher: String,
    pub storage_root: String,
    pub app_data_dir: String,
    pub started_at: String,
    pub version: String,
}

#[derive(Debug, Clone)]
pub struct AppPaths {
    pub install_dir: PathBuf,
    pub runtime_dir: Option<PathBuf>,
    pub backend_dir: PathBuf,
    pub server_js: PathBuf,
    pub mcp_stdio_js: PathBuf,
    pub bundled_mode: bool,
    pub app_data_dir: PathBuf,
    pub config_dir: PathBuf,
    pub workspace_dir: PathBuf,
    pub models_dir: PathBuf,
    pub tools_dir: PathBuf,
    pub cache_dir: PathBuf,
    pub logs_dir: PathBuf,
    pub desktop_settings_path: PathBuf,
    pub runtime_endpoint_path: PathBuf,
}

/// Strip Windows verbatim `\\?\` prefix so paths pass cleanly to Node, Explorer, and JSON configs.
pub fn normalize_win_path(p: PathBuf) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(stripped) = s.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{}", stripped))
    } else if let Some(stripped) = s.strip_prefix(r"\\?\") {
        PathBuf::from(stripped)
    } else {
        p
    }
}

pub fn canonical_clean(p: &Path) -> PathBuf {
    fs::canonicalize(p)
        .map(normalize_win_path)
        .unwrap_or_else(|_| normalize_win_path(p.to_path_buf()))
}

pub fn paths_equal_ci(a: &Path, b: &Path) -> bool {
    let na = canonical_clean(a)
        .to_string_lossy()
        .trim_end_matches(['\\', '/'])
        .to_ascii_lowercase();
    let nb = canonical_clean(b)
        .to_string_lossy()
        .trim_end_matches(['\\', '/'])
        .to_ascii_lowercase();
    na == nb
}

pub fn utc_iso_now() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let days = (secs / 86_400) as i64;
    let sod = secs % 86_400;
    let hour = sod / 3_600;
    let min = (sod % 3_600) / 60;
    let sec = sod % 60;

    // Howard Hinnant's civil-from-days algorithm
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };

    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        year, m, d, hour, min, sec
    )
}

fn find_repo_root(start: &Path) -> Option<PathBuf> {
    for ancestor in start.ancestors() {
        let server_js = ancestor.join("server.js");
        let pkg_json = ancestor.join("package.json");
        let stdio_js = ancestor.join("src").join("mcp").join("stdio.js");
        if server_js.is_file() && pkg_json.is_file() && stdio_js.is_file() {
            return Some(normalize_win_path(ancestor.to_path_buf()));
        }
    }
    None
}

fn resolve_app_data_base() -> PathBuf {
    if let Ok(override_dir) = env::var("CREATIVE_STUDIO_APPDATA_DIR") {
        let trimmed = override_dir.trim();
        if !trimmed.is_empty() {
            return normalize_win_path(PathBuf::from(trimmed));
        }
    }

    if let Ok(local_app_data) = env::var("LOCALAPPDATA") {
        let trimmed = local_app_data.trim();
        if !trimmed.is_empty() {
            return normalize_win_path(PathBuf::from(trimmed).join("CreativeStudio"));
        }
    }

    if let Ok(profile) = env::var("USERPROFILE") {
        let trimmed = profile.trim();
        if !trimmed.is_empty() {
            return normalize_win_path(
                PathBuf::from(trimmed)
                    .join("AppData")
                    .join("Local")
                    .join("CreativeStudio"),
            );
        }
    }

    normalize_win_path(env::temp_dir().join("CreativeStudio"))
}

pub fn resolve_paths() -> Result<AppPaths, String> {
    let exe_path = env::current_exe()
        .map_err(|e| format!("Não foi possível determinar o caminho do executável: {e}"))?;
    let install_dir = exe_path
        .parent()
        .map(|p| normalize_win_path(p.to_path_buf()))
        .ok_or_else(|| "Diretório de instalação inválido".to_string())?;

    // Check explicit runtime override or bundled `<InstallDir>\runtime\`
    let mut runtime_dir: Option<PathBuf> = None;
    let mut bundled_mode = false;

    if let Ok(rt_env) = env::var("CREATIVE_STUDIO_RUNTIME_DIR") {
        let trimmed = rt_env.trim();
        if !trimmed.is_empty() {
            let candidate = normalize_win_path(PathBuf::from(trimmed));
            if candidate.join("node").join("node.exe").is_file()
                && candidate.join("backend").join("server.js").is_file()
            {
                runtime_dir = Some(candidate);
                bundled_mode = true;
            }
        }
    }

    if runtime_dir.is_none() {
        let candidate = install_dir.join("runtime");
        if candidate.join("node").join("node.exe").is_file()
            && candidate.join("backend").join("server.js").is_file()
        {
            runtime_dir = Some(candidate);
            bundled_mode = true;
        }
    }

    let backend_dir = if let Some(ref rt) = runtime_dir {
        rt.join("backend")
    } else if let Some(repo) = find_repo_root(&install_dir) {
        repo
    } else if let Ok(cwd) = env::current_dir() {
        find_repo_root(&cwd).unwrap_or_else(|| install_dir.clone())
    } else {
        install_dir.clone()
    };

    let server_js = backend_dir.join("server.js");
    let mcp_stdio_js = backend_dir.join("src").join("mcp").join("stdio.js");

    let app_data_dir = resolve_app_data_base();
    let config_dir = app_data_dir.join("config");
    let workspace_dir = app_data_dir.join("workspace");
    let models_dir = app_data_dir.join("models").join("whisper");
    let tools_dir = app_data_dir.join("tools");
    let cache_dir = app_data_dir.join("cache");
    let logs_dir = app_data_dir.join("logs");

    let paths = AppPaths {
        install_dir,
        runtime_dir,
        backend_dir,
        server_js,
        mcp_stdio_js,
        bundled_mode,
        desktop_settings_path: config_dir.join("desktop-settings.json"),
        runtime_endpoint_path: config_dir.join("runtime-endpoint.json"),
        app_data_dir,
        config_dir,
        workspace_dir,
        models_dir,
        tools_dir,
        cache_dir,
        logs_dir,
    };

    paths.ensure_directories()?;
    Ok(paths)
}

impl AppPaths {
    pub fn ensure_directories(&self) -> Result<(), String> {
        for dir in [
            &self.app_data_dir,
            &self.config_dir,
            &self.workspace_dir,
            &self.models_dir,
            &self.tools_dir,
            &self.cache_dir,
            &self.logs_dir,
        ] {
            fs::create_dir_all(dir)
                .map_err(|e| format!("Falha ao criar diretório '{}': {e}", dir.display()))?;
        }
        Ok(())
    }

    pub fn read_desktop_settings(&self) -> Value {
        match fs::read_to_string(&self.desktop_settings_path) {
            Ok(raw) => match serde_json::from_str::<Value>(&raw) {
                Ok(v) if v.is_object() => v,
                _ => json!({}),
            },
            Err(_) => json!({}),
        }
    }

    pub fn write_desktop_settings_patch<F>(&self, mutate: F) -> Result<Value, String>
    where
        F: FnOnce(&mut Map<String, Value>),
    {
        self.ensure_directories()?;
        let mut current = self.read_desktop_settings();
        if !current.is_object() {
            current = json!({});
        }
        if let Some(map) = current.as_object_mut() {
            mutate(map);
        }
        write_json_atomic(&self.desktop_settings_path, &current)?;
        Ok(current)
    }

    pub fn resolve_storage_root(&self) -> PathBuf {
        if let Ok(storage_env) = env::var("CREATIVE_STUDIO_STORAGE") {
            let trimmed = storage_env.trim();
            if !trimmed.is_empty() {
                let p = normalize_win_path(PathBuf::from(trimmed));
                let _ = fs::create_dir_all(&p);
                return p;
            }
        }

        let settings = self.read_desktop_settings();
        if let Some(root) = settings.get("storageRoot").and_then(|v| v.as_str()) {
            let trimmed = root.trim();
            if !trimmed.is_empty() {
                let p = normalize_win_path(PathBuf::from(trimmed));
                let _ = fs::create_dir_all(&p);
                return p;
            }
        }

        let _ = fs::create_dir_all(&self.workspace_dir);
        self.workspace_dir.clone()
    }

    pub fn load_window_bounds(&self) -> WindowBounds {
        let settings = self.read_desktop_settings();
        if let Some(wb) = settings.get("windowBounds") {
            if let Ok(parsed) = serde_json::from_value::<WindowBounds>(wb.clone()) {
                return parsed;
            }
        }
        WindowBounds::default()
    }

    pub fn save_window_bounds(&self, bounds: &WindowBounds) -> Result<(), String> {
        let val = serde_json::to_value(bounds)
            .map_err(|e| format!("Erro ao serializar windowBounds: {e}"))?;
        self.write_desktop_settings_patch(|map| {
            map.insert("windowBounds".to_string(), val);
        })?;
        Ok(())
    }

    pub fn read_runtime_endpoint(&self) -> Option<RuntimeEndpoint> {
        let raw = fs::read_to_string(&self.runtime_endpoint_path).ok()?;
        serde_json::from_str::<RuntimeEndpoint>(&raw).ok()
    }

    pub fn write_runtime_endpoint(&self, endpoint: &RuntimeEndpoint) -> Result<(), String> {
        self.ensure_directories()?;
        let val = serde_json::to_value(endpoint)
            .map_err(|e| format!("Erro ao serializar runtime-endpoint.json: {e}"))?;
        write_json_atomic(&self.runtime_endpoint_path, &val)
    }
}

fn write_json_atomic(path: &Path, value: &Value) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Falha ao criar pasta '{}': {e}", parent.display()))?;
    }
    let serialized = serde_json::to_string_pretty(value)
        .map_err(|e| format!("Falha ao serializar JSON: {e}"))?;
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("config.json");
    let tmp_path = path.with_file_name(format!(
        "{}.{}.{}.tmp",
        file_name,
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    ));

    fs::write(&tmp_path, serialized.as_bytes())
        .map_err(|e| format!("Falha ao gravar arquivo temporário '{}': {e}", tmp_path.display()))?;

    if let Err(rename_err) = fs::rename(&tmp_path, path) {
        // Fallback overwrite on Windows if destination is temporarily locked by another reader
        if let Err(write_err) = fs::write(path, serialized.as_bytes()) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!(
                "Falha ao atualizar '{}': rename ({rename_err}), write ({write_err})",
                path.display()
            ));
        }
        let _ = fs::remove_file(&tmp_path);
    }

    Ok(())
}
