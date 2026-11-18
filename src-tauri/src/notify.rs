//! Aviso do Windows para quando o app está em segundo plano (ex.: um vídeo agendado entrou no ar, um agente propôs
//! uma publicação). Usa o balão da área de notificação (Shell_NotifyIconW), que o Windows 10/11 mostra como uma
//! notificação comum, com o nome e o ícone do app — sem registrar AppUserModelID nem depender de outra biblioteca.
//! O ícone na bandeja só existe enquanto o aviso está na tela; clicar no aviso (ou no ícone) traz a janela de volta.

use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::Duration;
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::UI::Shell::{
    DefSubclassProc, SetWindowSubclass, Shell_NotifyIconW, NIF_ICON, NIF_INFO, NIF_MESSAGE, NIF_TIP, NIIF_LARGE_ICON,
    NIIF_USER, NIM_ADD, NIM_DELETE, NIM_MODIFY, NOTIFYICONDATAW,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    IsIconic, LoadIconW, SendMessageW, SetForegroundWindow, ShowWindow, HICON, ICON_BIG, ICON_SMALL, IDI_APPLICATION,
    SW_RESTORE, WM_APP, WM_GETICON, WM_LBUTTONUP,
};

const ICON_ID: u32 = 0xC5A1;
const CALLBACK_MSG: u32 = WM_APP + 0x3C5A; // longe das mensagens que a janela do Tauri usa
const SUBCLASS_ID: usize = 0xC5A1;
const NIN_BALLOONUSERCLICK: u32 = 0x0405; // WM_USER + 5
const NIN_BALLOONTIMEOUT: u32 = 0x0404; // WM_USER + 4
const KEEP_FOR: Duration = Duration::from_secs(14);

static ICON_HWND: AtomicUsize = AtomicUsize::new(0);
static ICON_ADDED: AtomicBool = AtomicBool::new(false);
static GENERATION: AtomicU64 = AtomicU64::new(0);
static SUBCLASSED: AtomicBool = AtomicBool::new(false);

fn copy_wide(dst: &mut [u16], text: &str) {
    // corta no limite do campo (com o terminador), sem partir um par substituto ao meio
    let mut units: Vec<u16> = text.encode_utf16().collect();
    let max = dst.len().saturating_sub(1);
    if units.len() > max {
        units.truncate(max.saturating_sub(1));
        if matches!(units.last(), Some(u) if (0xD800..0xDC00).contains(u)) { units.pop(); }
        units.push(0x2026); // …
    }
    dst[..units.len()].copy_from_slice(&units);
    dst[units.len()] = 0;
}

fn app_icon(hwnd: HWND) -> HICON {
    unsafe {
        for kind in [ICON_BIG, ICON_SMALL] {
            let icon = SendMessageW(hwnd, WM_GETICON, kind as WPARAM, 0) as HICON;
            if !icon.is_null() { return icon; }
        }
        LoadIconW(std::ptr::null_mut(), IDI_APPLICATION)
    }
}

fn base(hwnd: HWND) -> NOTIFYICONDATAW {
    let mut nid: NOTIFYICONDATAW = unsafe { std::mem::zeroed() };
    nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
    nid.hWnd = hwnd;
    nid.uID = ICON_ID;
    nid
}

fn remove_icon() {
    let raw = ICON_HWND.load(Ordering::SeqCst);
    if raw == 0 || !ICON_ADDED.swap(false, Ordering::SeqCst) { return; }
    let nid = base(raw as HWND);
    unsafe { Shell_NotifyIconW(NIM_DELETE, &nid); }
}

fn bring_back(hwnd: HWND) {
    unsafe {
        if IsIconic(hwnd) != 0 { ShowWindow(hwnd, SW_RESTORE); }
        SetForegroundWindow(hwnd);
    }
}

unsafe extern "system" fn on_message(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM, _id: usize, _data: usize) -> LRESULT {
    if msg == CALLBACK_MSG {
        // versão antiga do protocolo da bandeja: lParam é o próprio evento
        match (lparam as usize & 0xFFFF) as u32 {
            NIN_BALLOONUSERCLICK | WM_LBUTTONUP => { bring_back(hwnd); remove_icon(); return 0; }
            NIN_BALLOONTIMEOUT => { remove_icon(); return 0; }
            _ => return 0,
        }
    }
    DefSubclassProc(hwnd, msg, wparam, lparam)
}

/// Mostra o aviso. `title` até 63 caracteres e `body` até 255 (o resto é cortado com reticências).
pub fn show(hwnd_raw: usize, title: &str, body: &str) -> Result<(), String> {
    if hwnd_raw == 0 { return Err("janela indisponível".into()); }
    let hwnd = hwnd_raw as HWND;
    if !SUBCLASSED.swap(true, Ordering::SeqCst) {
        unsafe { SetWindowSubclass(hwnd, Some(on_message), SUBCLASS_ID, 0); }
    }
    let icon = app_icon(hwnd);
    let mut nid = base(hwnd);
    nid.uFlags = NIF_ICON | NIF_TIP | NIF_MESSAGE;
    nid.uCallbackMessage = CALLBACK_MSG;
    nid.hIcon = icon;
    copy_wide(&mut nid.szTip, "Creative Studio");
    if !ICON_ADDED.load(Ordering::SeqCst) || ICON_HWND.load(Ordering::SeqCst) != hwnd_raw {
        remove_icon();
        if unsafe { Shell_NotifyIconW(NIM_ADD, &nid) } == 0 { return Err("o Windows não aceitou o aviso".into()); }
        ICON_HWND.store(hwnd_raw, Ordering::SeqCst);
        ICON_ADDED.store(true, Ordering::SeqCst);
    }
    nid.uFlags = NIF_INFO;
    copy_wide(&mut nid.szInfoTitle, title.trim());
    copy_wide(&mut nid.szInfo, body.trim());
    nid.dwInfoFlags = NIIF_USER | NIIF_LARGE_ICON;
    nid.hBalloonIcon = icon;
    if unsafe { Shell_NotifyIconW(NIM_MODIFY, &nid) } == 0 { return Err("o Windows não mostrou o aviso".into()); }
    // o ícone sai da bandeja logo depois que o aviso some (o Windows guarda a notificação na central)
    let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    std::thread::spawn(move || {
        std::thread::sleep(KEEP_FOR);
        if GENERATION.load(Ordering::SeqCst) == generation { remove_icon(); }
    });
    Ok(())
}

/// Ao fechar o app: não deixa um ícone fantasma na bandeja.
pub fn cleanup() { remove_icon(); }
