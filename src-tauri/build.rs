// Os comandos do app precisam constar no manifesto ACL: a interface é servida pelo
// backend local (http://127.0.0.1:<porta>), que o Tauri trata como origem remota e
// bloqueia qualquer comando não declarado ("not allowed by ACL").
const APP_COMMANDS: &[&str] = &[
    "get_startup_status",
    "retry_startup",
    "get_desktop_info",
    "reveal_in_explorer",
    "open_logs_folder",
    "open_external_url",
    "pick_folder_dialog",
    "pick_file_dialog",
    "save_file_dialog",
    "open_file_default",
    "copy_file_to_path",
    "restart_backend",
    "close_flush_done",
    "notify_user",
    "screen_sources",
    "screen_session",
];

fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(APP_COMMANDS)),
    )
    .expect("falha ao executar tauri-build");
}
