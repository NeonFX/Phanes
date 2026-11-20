//! Windows Graphics Capture through the bundled FFmpeg. A session may start
//! only in the editor WebView after a local, parented Windows consent dialog.
use crate::{to_wide_null, AppState, CREATE_NO_WINDOW};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Write};
use std::os::windows::{io::AsRawHandle, process::CommandExt};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{Manager, WebviewWindow};
use windows_sys::Win32::Foundation::{
    CloseHandle, HANDLE, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM,
};
use windows_sys::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
};
use windows_sys::Win32::Graphics::Gdi::{
    EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_ACTIVE_PROCESS,
    JOB_OBJECT_LIMIT_JOB_MEMORY, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::System::Threading::GetCurrentThreadId;
use windows_sys::Win32::UI::HiDpi::{
    GetDpiForMonitor, GetDpiForWindow, SetThreadDpiAwarenessContext,
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, MDT_EFFECTIVE_DPI,
};
use windows_sys::Win32::UI::WindowsAndMessaging::*;

const MAX_SEGMENTS: usize = 32;
const MAX_DURATION: u64 = 3600;
const MAX_BYTES: u64 = 5 * 1024 * 1024 * 1024;

#[derive(Clone, Copy, Deserialize, Serialize)]
struct Bounds {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

impl Bounds {
    fn from_rect(rect: RECT) -> Self {
        Self {
            x: rect.left,
            y: rect.top,
            width: rect.right - rect.left,
            height: rect.bottom - rect.top,
        }
    }

    fn area(self, crop: Option<Bounds>) -> Result<Self, String> {
        let Some(crop) = crop else { return Ok(self) };
        if crop.x < 0
            || crop.y < 0
            || crop.width < 64
            || crop.height < 64
            || crop.x.saturating_add(crop.width) > self.width
            || crop.y.saturating_add(crop.height) > self.height
        {
            return Err("A área precisa caber na fonte e ter pelo menos 64×64 pixels.".into());
        }
        Ok(Self {
            x: self.x + crop.x,
            y: self.y + crop.y,
            width: crop.width,
            height: crop.height,
        })
    }
}

#[derive(Clone, Serialize)]
struct Source {
    id: String,
    kind: &'static str,
    title: String,
    bounds: Bounds,
    dpi: u32,
    #[serde(skip)]
    handle: usize,
    #[serde(skip)]
    pid: u32,
}

fn window_bounds(hwnd: HWND) -> Option<Bounds> {
    let mut rect: RECT = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<RECT>() as u32;
    let extended = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS as u32,
            &mut rect as *mut _ as _,
            size,
        )
    };
    if extended != 0 && unsafe { GetWindowRect(hwnd, &mut rect) } == 0 {
        return None;
    }
    let bounds = Bounds::from_rect(rect);
    (bounds.width >= 64 && bounds.height >= 64).then_some(bounds)
}

unsafe extern "system" fn monitor_item(
    monitor: HMONITOR,
    _: HDC,
    _: *mut RECT,
    parameter: LPARAM,
) -> i32 {
    let sources = &mut *(parameter as *mut Vec<Source>);
    let mut info: MONITORINFO = std::mem::zeroed();
    info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
    if GetMonitorInfoW(monitor, &mut info) == 0 {
        return 1;
    }
    let mut dpi = 96;
    let mut vertical_dpi = 96;
    let _ = GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dpi, &mut vertical_dpi);
    let bounds = Bounds::from_rect(info.rcMonitor);
    sources.push(Source {
        id: format!("m-{:x}", monitor as usize),
        kind: "monitor",
        title: format!(
            "Monitor {} · {}×{}",
            sources.len() + 1,
            bounds.width,
            bounds.height
        ),
        bounds,
        dpi,
        handle: monitor as usize,
        pid: 0,
    });
    1
}

unsafe extern "system" fn window_item(hwnd: HWND, parameter: LPARAM) -> i32 {
    let sources = &mut *(parameter as *mut Vec<Source>);
    if sources.len() >= 100 || IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 {
        return 1;
    }
    let mut cloaked: u32 = 0;
    let _ = DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED as u32, &mut cloaked as *mut _ as _, 4);
    if cloaked != 0 {
        return 1;
    }
    let mut title = [0u16; 256];
    let len = GetWindowTextW(hwnd, title.as_mut_ptr(), title.len() as i32) as usize;
    let Some(bounds) = window_bounds(hwnd) else {
        return 1;
    };
    if len == 0 {
        return 1;
    }
    let mut pid = 0;
    GetWindowThreadProcessId(hwnd, &mut pid);
    sources.push(Source {
        id: format!("w-{:x}", hwnd as usize),
        kind: "window",
        title: String::from_utf16_lossy(&title[..len]),
        bounds,
        dpi: GetDpiForWindow(hwnd).max(96),
        handle: hwnd as usize,
        pid,
    });
    1
}

fn sources() -> Vec<Source> {
    let mut result = Vec::new();
    unsafe {
        let previous = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        EnumDisplayMonitors(
            std::ptr::null_mut(),
            std::ptr::null(),
            Some(monitor_item),
            &mut result as *mut _ as _,
        );
        EnumWindows(Some(window_item), &mut result as *mut _ as _);
        if !previous.is_null() {
            SetThreadDpiAwarenessContext(previous);
        }
    }
    result
}

#[derive(Serialize)]
struct Device {
    name: String,
    kind: &'static str,
    id: String,
}

fn parse_devices(text: &str) -> Vec<Device> {
    let mut result = Vec::new();
    for line in text.lines() {
        let Some((_, entry)) = line.split_once("] ") else {
            continue;
        };
        let Some((name, details)) = entry
            .trim()
            .strip_prefix('"')
            .and_then(|v| v.split_once("\" "))
        else {
            continue;
        };
        let kind = if details == "(video)" {
            "video"
        } else if details == "(audio)" {
            "audio"
        } else {
            continue;
        };
        result.push(Device {
            name: name.into(),
            kind,
            id: name.into(),
        });
    }
    result
}

fn devices(exe: &Path) -> Vec<Device> {
    let output = Command::new(exe)
        .creation_flags(CREATE_NO_WINDOW)
        .args([
            "-hide_banner",
            "-list_devices",
            "true",
            "-f",
            "dshow",
            "-i",
            "dummy",
        ])
        .stdin(Stdio::null())
        .output();
    output
        .map(|r| parse_devices(&String::from_utf8_lossy(&r.stderr)))
        .unwrap_or_default()
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureOptions {
    project_id: String,
    source_id: String,
    fps: u32,
    height: u32,
    microphone: Option<String>,
    system_audio: Option<String>,
    webcam: Option<String>,
    area: Option<Bounds>,
    capture_cursor: bool,
    telemetry: bool,
    preview_only: bool,
    script_id: Option<String>,
    transcribe: Option<bool>,
    webcam_pip: Option<bool>,
    insert_at: Option<f64>,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
struct CursorEvent {
    t: f64,
    x: f64,
    y: f64,
    kind: &'static str,
    delta: i16,
    width: i32,
    height: i32,
    dpi: u32,
}

struct MouseState {
    start: Instant,
    source: Source,
    bounds: Bounds,
    last_move: f64,
    tx: mpsc::SyncSender<CursorEvent>,
}
thread_local! { static MOUSE: std::cell::RefCell<Option<MouseState>> = const { std::cell::RefCell::new(None) }; }

fn cursor(state: &mut MouseState, point: POINT, message: u32, wheel: u32) -> Option<CursorEvent> {
    let t = state.start.elapsed().as_secs_f64();
    let kind = match message {
        WM_MOUSEMOVE if t - state.last_move >= 1.0 / 30.0 => {
            state.last_move = t;
            "move"
        }
        WM_LBUTTONDOWN => "left",
        WM_RBUTTONDOWN => "right",
        WM_MOUSEWHEEL => "scroll",
        WM_MOUSEHWHEEL => "scroll-x",
        _ => return None,
    };
    let mut bounds = state.bounds;
    if state.source.kind == "window" {
        let hwnd = state.source.handle as HWND;
        if unsafe { GetAncestor(WindowFromPoint(point), GA_ROOT) } != hwnd {
            return None;
        }
        let moved = window_bounds(hwnd)?;
        if moved.width != state.source.bounds.width || moved.height != state.source.bounds.height {
            return None;
        }
        bounds.x += moved.x - state.source.bounds.x;
        bounds.y += moved.y - state.source.bounds.y;
    }
    let x = f64::from(point.x - bounds.x) / f64::from(bounds.width);
    let y = f64::from(point.y - bounds.y) / f64::from(bounds.height);
    if !(0.0..1.0).contains(&x) || !(0.0..1.0).contains(&y) {
        return None;
    }
    Some(CursorEvent {
        t,
        x,
        y,
        kind,
        delta: (wheel >> 16) as i16,
        width: bounds.width,
        height: bounds.height,
        dpi: state.source.dpi,
    })
}

unsafe extern "system" fn mouse_proc(code: i32, message: WPARAM, parameter: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 {
        let data = &*(parameter as *const MSLLHOOKSTRUCT);
        MOUSE.with(|slot| {
            if let Some(state) = slot.borrow_mut().as_mut() {
                if let Some(event) = cursor(state, data.pt, message as u32, data.mouseData) {
                    let _ = state.tx.try_send(event);
                }
            }
        });
    }
    CallNextHookEx(std::ptr::null_mut(), code, message, parameter)
}

struct MouseCapture {
    thread_id: u32,
    hook: thread::JoinHandle<()>,
    writer: thread::JoinHandle<()>,
}

impl MouseCapture {
    fn start(start: Instant, source: Source, bounds: Bounds, file: File) -> Result<Self, String> {
        let (events_tx, events_rx) = mpsc::sync_channel::<CursorEvent>(256);
        let (ready_tx, ready_rx) = mpsc::sync_channel(1);
        let hook = thread::spawn(move || unsafe {
            SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            let mut message = std::mem::zeroed();
            PeekMessageW(&mut message, std::ptr::null_mut(), 0, 0, PM_NOREMOVE);
            MOUSE.with(|slot| {
                *slot.borrow_mut() = Some(MouseState {
                    start,
                    source,
                    bounds,
                    last_move: -1.0,
                    tx: events_tx,
                })
            });
            let handle = SetWindowsHookExW(
                WH_MOUSE_LL,
                Some(mouse_proc),
                GetModuleHandleW(std::ptr::null()),
                0,
            );
            let _ = ready_tx.send(if handle.is_null() {
                0
            } else {
                GetCurrentThreadId()
            });
            if !handle.is_null() {
                while GetMessageW(&mut message, std::ptr::null_mut(), 0, 0) > 0 {
                    TranslateMessage(&message);
                    DispatchMessageW(&message);
                }
                UnhookWindowsHookEx(handle);
            }
            MOUSE.with(|slot| *slot.borrow_mut() = None);
        });
        let thread_id = ready_rx
            .recv()
            .map_err(|_| "Falha ao iniciar telemetria.")?;
        if thread_id == 0 {
            return Err("O Windows recusou a telemetria de cursor.".into());
        }
        let writer = thread::spawn(move || {
            let mut file = std::io::BufWriter::new(file);
            for event in events_rx.iter().take(120_000) {
                if serde_json::to_writer(&mut file, &event).is_err()
                    || file.write_all(b"\n").is_err()
                {
                    break;
                }
            }
            let _ = file.flush();
        });
        Ok(Self {
            thread_id,
            hook,
            writer,
        })
    }

    fn stop(self) {
        unsafe { PostThreadMessageW(self.thread_id, WM_QUIT, 0, 0) };
        let _ = self.hook.join();
        let _ = self.writer.join();
    }
}

struct CaptureJob(usize);
impl Drop for CaptureJob {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0 as HANDLE) };
    }
}

impl CaptureJob {
    fn attach(child: &Child) -> Result<Self, String> {
        unsafe {
            let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if handle.is_null() {
                return Err("O Windows não conseguiu isolar o processo de captura.".into());
            }
            let job = Self(handle as usize);
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                | JOB_OBJECT_LIMIT_JOB_MEMORY
                | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
            limits.BasicLimitInformation.ActiveProcessLimit = 2;
            limits.JobMemoryLimit = 1536 * 1024 * 1024;
            if SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                &limits as *const _ as _,
                std::mem::size_of_val(&limits) as u32,
            ) == 0
                || AssignProcessToJobObject(handle, child.as_raw_handle() as HANDLE) == 0
            {
                return Err(
                    "Não foi possível vincular a captura ao ciclo de vida do aplicativo.".into(),
                );
            }
            Ok(job)
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Segment {
    number: usize,
    elapsed_seconds: f64,
    bytes: u64,
    bounds: Bounds,
    dpi: u32,
    telemetry: bool,
}

#[derive(Default)]
struct Meter {
    pts: Option<f64>,
    peak_db: Option<f64>,
}

struct Recording {
    child: Child,
    _job: CaptureJob,
    mouse: Option<MouseCapture>,
    started: Instant,
    preview: PathBuf,
    log: PathBuf,
    media: PathBuf,
    bounds: Bounds,
    dpi: u32,
    number: usize,
    meter: Arc<Mutex<Meter>>,
}

impl Recording {
    fn stop(mut self, graceful: bool, preview_only: bool) -> (Segment, Option<String>) {
        let elapsed_seconds = self.started.elapsed().as_secs_f64();
        let telemetry = self.mouse.is_some();
        if let Some(mouse) = self.mouse.take() {
            mouse.stop();
        }
        if graceful {
            if let Some(mut stdin) = self.child.stdin.take() {
                let _ = stdin.write_all(b"q\n");
            }
        } else {
            let _ = self.child.kill();
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut success = false;
        while Instant::now() < deadline {
            match self.child.try_wait() {
                Ok(Some(status)) => {
                    success = status.success();
                    break;
                }
                Ok(None) => thread::sleep(Duration::from_millis(35)),
                Err(_) => break,
            }
        }
        if !success {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
        let bytes = self.media.metadata().map(|m| m.len()).unwrap_or(0);
        let valid = if preview_only {
            self.preview
                .metadata()
                .map(|meta| meta.len() > 0)
                .unwrap_or(false)
        } else {
            bytes > 1024
        };
        let error = (!valid || !success)
            .then(|| {
                let log = fs::read_to_string(&self.log).unwrap_or_default();
                log.lines()
                    .rev()
                    .take(4)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .filter(|s| !s.is_empty());
        let _ = fs::remove_file(self.preview);
        (
            Segment {
                number: self.number,
                elapsed_seconds,
                bytes,
                bounds: self.bounds,
                dpi: self.dpi,
                telemetry,
            },
            if valid && success {
                None
            } else if valid {
                error.or(Some(
                    "O FFmpeg foi interrompido. O segmento preservado precisa ser sondado.".into(),
                ))
            } else {
                error.or(Some("A captura encerrou antes de produzir vídeo.".into()))
            },
        )
    }
}

struct Session {
    id: String,
    dir: PathBuf,
    options: CaptureOptions,
    source: Source,
    exe: PathBuf,
    current: Option<Recording>,
    segments: Vec<Segment>,
}

impl Session {
    fn start_segment(&mut self) -> Result<(), String> {
        if self.segments.len() >= MAX_SEGMENTS {
            return Err("Limite de retomadas atingido.".into());
        }
        if self.segments.iter().map(|s| s.bytes).sum::<u64>() >= MAX_BYTES
            || self.segments.iter().map(|s| s.elapsed_seconds).sum::<f64>() >= MAX_DURATION as f64
        {
            return Err("O limite de tamanho ou duração da sessão foi atingido.".into());
        }
        let actual = sources()
            .into_iter()
            .find(|s| s.id == self.source.id && s.pid == self.source.pid)
            .ok_or("A fonte de captura já não está disponível.")?;
        let bounds = actual.bounds.area(self.options.area)?;
        let number = 1 + self.segments.len();
        let media = self.dir.join(format!("segment-{number}.mkv"));
        let preview = self.dir.join("preview.jpg");
        let log = self.dir.join("capture.log");
        let _ = fs::remove_file(&preview);
        let started = Instant::now();
        let epoch = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs_f64();
        let args = capture_arguments(&self.options, &actual, bounds, epoch, &media, &preview)?;
        let mut child = Command::new(&self.exe)
            .creation_flags(CREATE_NO_WINDOW)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(File::create(&log).map_err(|e| e.to_string())?)
            .spawn()
            .map_err(|e| e.to_string())?;
        let job = match CaptureJob::attach(&child) {
            Ok(job) => job,
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
        };
        let mouse = if self.options.telemetry && !self.options.preview_only {
            let file = File::create(self.dir.join(format!("segment-{number}.ndjson")))
                .map_err(|e| e.to_string())?;
            Some(MouseCapture::start(started, actual.clone(), bounds, file)?)
        } else {
            None
        };
        let meter = Arc::new(Mutex::new(Meter::default()));
        let shared = meter.clone();
        let progress = child
            .stdout
            .take()
            .ok_or("Telemetria do FFmpeg indisponível.")?;
        thread::spawn(move || {
            for line in BufReader::new(progress).lines().map_while(Result::ok) {
                if let Ok(mut data) = shared.lock() {
                    if let Some(v) = line
                        .strip_prefix("out_time_us=")
                        .and_then(|v| v.parse::<f64>().ok())
                    {
                        data.pts = Some(v / 1_000_000.0);
                    }
                    if let Some(v) = line
                        .strip_prefix("lavfi.astats.Overall.Peak_level=")
                        .and_then(|v| v.parse::<f64>().ok())
                    {
                        data.peak_db = Some(if v.is_finite() {
                            v.clamp(-80.0, 0.0)
                        } else {
                            -80.0
                        });
                    }
                }
            }
        });
        self.current = Some(Recording {
            child,
            _job: job,
            mouse,
            started,
            preview,
            log,
            media,
            bounds,
            dpi: actual.dpi,
            number,
            meter,
        });
        Ok(())
    }

    fn close_segment(&mut self, graceful: bool) -> Option<String> {
        let (segment, error) = self
            .current
            .take()?
            .stop(graceful, self.options.preview_only);
        if segment.bytes > 1024 && !self.options.preview_only {
            self.segments.push(segment);
        }
        error
    }

    fn finish(&mut self) -> Result<Value, String> {
        let error = self.close_segment(true);
        if self.segments.is_empty() && !self.options.preview_only {
            return Err(error.unwrap_or("Nenhum segmento foi concluído.".into()));
        }
        if self.options.preview_only {
            let _ = fs::remove_file(self.dir.join("capture.log"));
            let _ = fs::remove_dir(&self.dir);
            if let Some(error) = error {
                return Err(error);
            }
            return Ok(json!({ "state": "idle" }));
        }
        let manifest = json!({ "version": 1, "id": self.id, "projectId": self.options.project_id, "fps": self.options.fps,
            "sourceKind": self.source.kind, "captureCursor": self.options.capture_cursor, "hasWebcam": self.options.webcam.is_some(),
            "scriptId": self.options.script_id, "transcribe": self.options.transcribe, "webcamPip": self.options.webcam_pip, "insertAt": self.options.insert_at,
            "clock": "wallclock-inputs-and-monotonic-pointer", "segments": self.segments, "warning": error });
        let temporary = self.dir.join("capture.tmp");
        fs::write(
            &temporary,
            serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
        fs::rename(temporary, self.dir.join("capture.json")).map_err(|e| e.to_string())?;
        Ok(
            json!({ "state": "ready", "id": self.id, "projectId": self.options.project_id, "warning": error }),
        )
    }
}

fn capture_arguments(
    opt: &CaptureOptions,
    source: &Source,
    bounds: Bounds,
    epoch: f64,
    media: &Path,
    preview: &Path,
) -> Result<Vec<String>, String> {
    let input = if source.kind == "monitor" {
        "hmonitor"
    } else {
        "hwnd"
    };
    let mut graph = format!("gfxcapture={input}={}:max_framerate={}:capture_cursor={}:capture_border=0:display_border=1:resize_mode=crop",
        source.handle, opt.fps, u8::from(opt.capture_cursor));
    if let Some(area) = opt.area {
        graph.push_str(&format!(
            ":crop_left={}:crop_top={}:crop_right={}:crop_bottom={}",
            area.x,
            area.y,
            source.bounds.width - area.x - area.width,
            source.bounds.height - area.y - area.height
        ));
    }
    graph.push_str(",hwdownload,format=bgra");
    let mut args = [
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostats",
        "-y",
        "-progress",
        "pipe:1",
        "-stats_period",
        "0.5",
        "-filter_threads",
        "2",
        "-filter_complex_threads",
        "2",
        "-copyts",
    ]
    .map(str::to_owned)
    .to_vec();
    fn timed(args: &mut Vec<String>, epoch: f64, kind: &str, input: String, extra: &[&str]) {
        args.extend([
            "-thread_queue_size".into(),
            if kind == "lavfi" { "8" } else { "24" }.into(),
            "-use_wallclock_as_timestamps".into(),
            "1".into(),
            "-itsoffset".into(),
            format!("{:.6}", -epoch),
            "-f".into(),
            kind.into(),
        ]);
        if kind == "dshow" {
            args.extend(["-rtbufsize".into(), "96M".into()]);
        }
        args.extend(extra.iter().map(|s| s.to_string()));
        args.extend(["-i".into(), input]);
    }
    timed(&mut args, epoch, "lavfi", graph, &[]);
    let meter =
        "astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.Peak_level:file=-";
    // Emit the first available preview frame even when the window starts idle.
    let preview_filter = "select='isnan(prev_selected_t)+gte(t-prev_selected_t,0.33)',scale=384:-2";
    let preview_output = |args: &mut Vec<String>| -> Result<(), String> {
        args.extend(
            [
                "-an",
                "-c:v",
                "mjpeg",
                "-q:v",
                "5",
                "-fps_mode",
                "passthrough",
                "-f",
                "image2",
                "-atomic_writing",
                "1",
                "-update",
                "1",
            ]
            .map(str::to_owned),
        );
        args.push(preview.to_str().ok_or("Pasta de prévia inválida.")?.into());
        Ok(())
    };
    if opt.preview_only {
        if let Some(mic) = &opt.microphone {
            timed(
                &mut args,
                epoch,
                "dshow",
                format!("audio={mic}"),
                &["-audio_buffer_size", "60"],
            );
            args.extend([
                "-filter_complex".into(),
                format!("[0:v]{preview_filter}[thumb];[1:a]{meter}[level]"),
                "-map".into(),
                "[thumb]".into(),
                "-t".into(),
                "20".into(),
            ]);
            preview_output(&mut args)?;
            args.extend(["-map", "[level]", "-t", "20", "-f", "null", "NUL"].map(str::to_owned));
        } else {
            args.extend(["-t", "20", "-vf", preview_filter].map(str::to_owned));
            preview_output(&mut args)?;
        }
        return Ok(args);
    }
    let mut audio_inputs = Vec::new();
    for device in [&opt.microphone, &opt.system_audio].into_iter().flatten() {
        audio_inputs.push(audio_inputs.len() + 1);
        timed(
            &mut args,
            epoch,
            "dshow",
            format!("audio={device}"),
            &["-audio_buffer_size", "60"],
        );
    }
    let camera = opt.webcam.as_ref().map(|device| {
        let index = audio_inputs.len() + 1;
        timed(
            &mut args,
            epoch,
            "dshow",
            format!("video={device}"),
            &["-use_video_device_timestamps", "false"],
        );
        index
    });
    let scale = (f64::from(opt.height) / f64::from(bounds.height))
        .min(1920.0 / f64::from(bounds.width))
        .min(1.0);
    let w = ((f64::from(bounds.width) * scale / 2.0).floor() as u32 * 2).max(2);
    let h = ((f64::from(bounds.height) * scale / 2.0).floor() as u32 * 2).max(2);
    let mut filters = format!(
        "[0:v]split=2[main][p];[main]scale={w}:{h},format=yuv420p[v];[p]{preview_filter}[thumb]"
    );
    if let [first, second] = audio_inputs.as_slice() {
        filters.push_str(&format!(";[{first}:a]aresample=async=1000:first_pts=0[m];[{second}:a]aresample=async=1000:first_pts=0[s];[m][s]amix=inputs=2:duration=longest,{meter}[a]"));
    } else if let Some(index) = audio_inputs.first() {
        filters.push_str(&format!(
            ";[{index}:a]aresample=async=1000:first_pts=0,{meter}[a]"
        ));
    }
    if let Some(index) = camera {
        filters.push_str(&format!(";[{index}:v]scale=960:720:force_original_aspect_ratio=decrease:force_divisible_by=2,format=yuv420p[cam]"));
    }
    args.extend([
        "-filter_complex".into(),
        filters,
        "-map".into(),
        "[v]".into(),
    ]);
    if camera.is_some() {
        args.extend(["-map", "[cam]"].map(str::to_owned));
    }
    if !audio_inputs.is_empty() {
        args.extend(
            ["-map", "[a]", "-c:a", "aac", "-b:a", "160k", "-ar", "48000"].map(str::to_owned),
        );
    }
    args.extend(
        [
            "-c:v",
            "libx264",
            "-threads:v",
            "3",
            "-preset",
            "veryfast",
            "-tune",
            "zerolatency",
            "-crf",
            "20",
            "-fps_mode",
            "passthrough",
            "-avoid_negative_ts",
            "disabled",
            "-max_muxing_queue_size",
            "128",
        ]
        .map(str::to_owned),
    );
    args.extend([
        "-t".into(),
        MAX_DURATION.to_string(),
        "-fs".into(),
        MAX_BYTES.to_string(),
        media.to_str().ok_or("Pasta de gravação inválida.")?.into(),
        "-map".into(),
        "[thumb]".into(),
        "-t".into(),
        MAX_DURATION.to_string(),
    ]);
    preview_output(&mut args)?;
    Ok(args)
}

#[derive(Default)]
pub struct ScreenStudio {
    session: Option<Session>,
    last: Option<Value>,
}

impl ScreenStudio {
    pub fn busy(&self) -> bool {
        self.session.is_some()
    }

    pub fn shutdown(&mut self) {
        if let Some(mut session) = self.session.take() {
            let _ = session.finish();
        }
    }

    fn status(&mut self, preview: bool) -> Value {
        let Some(session) = self.session.as_mut() else {
            return self.last.clone().unwrap_or(json!({ "state": "idle" }));
        };
        if let Some(rec) = session.current.as_mut() {
            let budget = if session.options.preview_only {
                20.0
            } else {
                MAX_DURATION as f64
                    - session
                        .segments
                        .iter()
                        .map(|s| s.elapsed_seconds)
                        .sum::<f64>()
            };
            let size_budget =
                MAX_BYTES.saturating_sub(session.segments.iter().map(|s| s.bytes).sum::<u64>());
            let stopped = rec.child.try_wait().ok().flatten().is_some()
                || rec.started.elapsed().as_secs_f64() > budget
                || rec
                    .media
                    .metadata()
                    .map(|m| m.len() >= size_budget)
                    .unwrap_or(false);
            if stopped {
                let mut session = self.session.take().unwrap();
                let status = session
                    .finish()
                    .unwrap_or_else(|error| json!({ "state": "error", "error": error }));
                self.last = Some(status.clone());
                return status;
            }
        }
        let current = session.current.as_ref();
        let elapsed = session
            .segments
            .iter()
            .map(|s| s.elapsed_seconds)
            .sum::<f64>()
            + current
                .map(|r| r.started.elapsed().as_secs_f64())
                .unwrap_or(0.0);
        let peak = current.and_then(|r| r.meter.lock().ok().and_then(|m| m.peak_db));
        let jpg = if preview {
            current
                .and_then(|r| fs::read(&r.preview).ok())
                .filter(|b| b.len() <= 200_000)
        } else {
            None
        };
        json!({ "state": if session.options.preview_only { "preview" } else if current.is_some() { "recording" } else { "paused" },
            "id": session.id, "projectId": session.options.project_id, "elapsed": elapsed, "peakDb": peak, "preview": jpg })
    }
}

fn editor_only(win: &WebviewWindow, app: &AppState) -> Result<(), String> {
    let current = win.url().map_err(|e| e.to_string())?;
    let startup = app.startup.lock().map_err(|e| e.to_string())?;
    let trusted = startup
        .url
        .as_ref()
        .and_then(|u| tauri::Url::parse(u).ok())
        .ok_or("Backend local indisponível.")?;
    if win.label() != "main"
        || current.origin() != trusted.origin()
        || !current.path().starts_with("/editor/")
    {
        return Err("Abra o editor local no aplicativo para usar Screen Studio.".into());
    }
    Ok(())
}

fn ffmpeg(app: &AppState) -> Result<PathBuf, String> {
    app.deps
        .lock()
        .map_err(|e| e.to_string())?
        .ffmpeg
        .resolved_path
        .as_ref()
        .map(PathBuf::from)
        .ok_or("FFmpeg não encontrado.".into())
}

#[tauri::command]
pub async fn screen_sources(win: WebviewWindow) -> Result<Value, String> {
    let app = win.state::<AppState>();
    editor_only(&win, &app)?;
    let exe = ffmpeg(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let supported = Command::new(&exe)
            .creation_flags(CREATE_NO_WINDOW)
            .args(["-hide_banner", "-h", "filter=gfxcapture"])
            .stdin(Stdio::null())
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).contains("capture_cursor"))
            .unwrap_or(false);
        Ok(json!({ "available": supported, "sources": sources(), "devices": devices(&exe) }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn screen_session(
    win: WebviewWindow,
    action: String,
    options: Option<CaptureOptions>,
    preview: Option<bool>,
) -> Result<Value, String> {
    let handle = win.app_handle().clone();
    let parent = win.hwnd().ok().map(|h| h.0 as usize).unwrap_or(0);
    editor_only(&win, &handle.state::<AppState>())?;
    tauri::async_runtime::spawn_blocking(move || {
        let app = handle.state::<AppState>();
        if action == "start" {
            let opt = options.ok_or("Informe as opções de captura.")?;
            // The processor never receives arbitrary paths or a filter supplied by the WebView.
            if opt.project_id.is_empty() || opt.project_id.len() > 88 || !opt.project_id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
                || ![15, 24, 30, 60].contains(&opt.fps) || ![720, 1080].contains(&opt.height) {
                return Err("Opções de captura inválidas.".into());
            }
            if app.screen.lock().map_err(|e| e.to_string())?.busy() { return Err("Já existe uma captura aberta.".into()); }
            let exe = ffmpeg(&app)?;
            let source = sources().into_iter().find(|s| s.id == opt.source_id).ok_or("Selecione uma fonte do Windows.")?;
            source.bounds.area(opt.area)?;
            let listed = if opt.microphone.is_some() || opt.webcam.is_some() || opt.system_audio.is_some() { devices(&exe) } else { Vec::new() };
            for (device, kind) in [(&opt.microphone, "audio"), (&opt.system_audio, "audio"), (&opt.webcam, "video")] {
                if let Some(name) = device {
                    if name.contains([':', '\n', '\r']) || !listed.iter().any(|d| d.kind == kind && d.id == *name) {
                        return Err("O dispositivo selecionado não é compatível ou não está disponível.".into());
                    }
                }
            }
            if opt.microphone.is_some() && opt.microphone == opt.system_audio { return Err("Escolha entradas de áudio distintas.".into()); }
            let title = to_wide_null("Phanes — Autorizar captura");
            let verb = if opt.preview_only { "Pré-visualizar" } else { "Gravar" };
            let prompt = format!("{verb} \"{}\"?\n\nMicrofone: {}\nÁudio de loopback: {}\nWebcam: {}\nTelemetria de cursor: {}",
                source.title, opt.microphone.as_deref().unwrap_or("desligado"), opt.system_audio.as_deref().unwrap_or("desligado"),
                opt.webcam.as_deref().unwrap_or("desligada"), if opt.telemetry && !opt.preview_only { "ligada" } else { "desligada" });
            if unsafe { MessageBoxW(parent as HWND, to_wide_null(&prompt).as_ptr(), title.as_ptr(),
                MB_YESNO | MB_ICONQUESTION | MB_DEFBUTTON2 | MB_SETFOREGROUND) } != IDYES { return Ok(json!({ "state": "idle" })); }
            let mut studio = app.screen.lock().map_err(|e| e.to_string())?;
            if studio.busy() { return Err("Já existe uma captura aberta.".into()); }
            let elapsed = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
            let id = format!("{elapsed:032x}");
            let root = app.paths.app_data_dir.join("screen-studio");
            fs::create_dir_all(&root).map_err(|e| e.to_string())?;
            let dir = root.join(&id);
            fs::create_dir(&dir).map_err(|e| e.to_string())?;
            let mut session = Session { id, dir, options: opt, source, exe, current: None, segments: Vec::new() };
            session.start_segment()?;
            let session_id = session.id.clone();
            studio.last = None;
            studio.session = Some(session);
            let watchdog = handle.clone();
            thread::spawn(move || loop {
                thread::sleep(Duration::from_millis(500));
                let app = watchdog.state::<AppState>();
                let Ok(mut studio) = app.screen.lock() else { break };
                if !studio.session.as_ref().is_some_and(|s| s.id == session_id) { break; }
                studio.status(false);
            });
            return Ok(studio.status(false));
        }
        let mut studio = app.screen.lock().map_err(|e| e.to_string())?;
        match action.as_str() {
            "status" => return Ok(studio.status(preview.unwrap_or(false))),
            "stop" | "cancel" => {
                if let Some(mut session) = studio.session.take() {
                    let result = if action == "stop" { session.finish() } else {
                        session.close_segment(false);
                        for n in 1..=MAX_SEGMENTS {
                            let _ = fs::remove_file(session.dir.join(format!("segment-{n}.mkv")));
                            let _ = fs::remove_file(session.dir.join(format!("segment-{n}.ndjson")));
                        }
                        let _ = fs::remove_file(session.dir.join("capture.log"));
                        let _ = fs::remove_dir(session.dir);
                        Ok(json!({ "state": "idle" }))
                    };
                    let result = result.unwrap_or_else(|error| json!({ "state": "error", "error": error }));
                    studio.last = Some(result.clone());
                    return Ok(result);
                }
            }
            "pause" => {
                let session = studio.session.as_mut().ok_or("Nenhuma gravação em andamento.")?;
                if session.options.preview_only { return Err("Finalize a prévia para gravar.".into()); }
                if let Some(error) = session.close_segment(true) { return Err(error); }
            }
            "resume" => {
                let session = studio.session.as_mut().ok_or("Nenhuma gravação pausada.")?;
                if session.current.is_some() { return Err("A gravação já está em andamento.".into()); }
                session.start_segment()?;
            }
            _ => return Err("Ação do Screen Studio inválida.".into()),
        }
        Ok(studio.status(false))
    }).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crop_and_device_choices_are_bounded() {
        let bounds = Bounds {
            x: -1920,
            y: 0,
            width: 1920,
            height: 1080,
        };
        let region = Bounds {
            x: 100,
            y: 200,
            width: 800,
            height: 600,
        };
        assert_eq!(bounds.area(Some(region)).unwrap().x, -1820);
        assert!(bounds.area(Some(Bounds { x: 1500, ..region })).is_err());
        assert_eq!(parse_devices("[dshow @ 123] \"USB Camera\" (video)\n[dshow @ 123]   Alternative name \"test\"\n[dshow @ 123] \"Microphone\" (audio)").len(), 2);
    }

    #[test]
    fn pointer_events_are_normalized_to_the_selected_area() {
        let bounds = Bounds {
            x: -1920,
            y: 0,
            width: 1920,
            height: 1080,
        };
        let crop = bounds
            .area(Some(Bounds {
                x: 100,
                y: 100,
                width: 800,
                height: 600,
            }))
            .unwrap();
        let (tx, _) = mpsc::sync_channel(1);
        let source = Source {
            id: "m-1".into(),
            kind: "monitor",
            title: "Fixture".into(),
            bounds,
            dpi: 144,
            handle: 1,
            pid: 0,
        };
        let mut state = MouseState {
            start: Instant::now(),
            source,
            bounds: crop,
            last_move: -1.0,
            tx,
        };
        let center = POINT {
            x: crop.x + crop.width / 2,
            y: crop.y + crop.height / 2,
        };
        let scroll = cursor(&mut state, center, WM_MOUSEWHEEL, 120 << 16).unwrap();
        assert_eq!(
            (scroll.x, scroll.y, scroll.delta, scroll.dpi),
            (0.5, 0.5, 120, 144)
        );
        assert!(cursor(&mut state, POINT { x: bounds.x, y: 0 }, WM_LBUTTONDOWN, 0).is_none());
    }

    #[test]
    fn ffmpeg_arguments_use_wgc_and_separate_webcam_video() {
        let bounds = Bounds {
            x: -1920,
            y: 0,
            width: 1920,
            height: 1080,
        };
        let source = Source {
            id: "m-a".into(),
            kind: "monitor",
            title: "Fixture".into(),
            bounds,
            dpi: 144,
            handle: 10,
            pid: 0,
        };
        let mut options = CaptureOptions {
            project_id: "proj-test".into(),
            source_id: source.id.clone(),
            fps: 30,
            height: 1080,
            microphone: Some("Mic".into()),
            system_audio: None,
            webcam: Some("Camera".into()),
            area: None,
            capture_cursor: false,
            telemetry: true,
            preview_only: false,
            script_id: None,
            transcribe: None,
            webcam_pip: None,
            insert_at: None,
        };
        let argv = capture_arguments(
            &options,
            &source,
            bounds,
            123.0,
            Path::new("screen.mkv"),
            Path::new("preview.jpg"),
        )
        .unwrap();
        assert!(argv
            .iter()
            .any(|a| a.starts_with("gfxcapture=hmonitor=10") && a.contains("display_border=1")));
        assert!(argv.windows(2).any(|a| a == ["-map", "[cam]"]));
        assert!(argv.windows(2).any(|a| a == ["-stats_period", "0.5"]));
        assert_eq!(
            argv.iter()
                .filter(|a| *a == "-use_wallclock_as_timestamps")
                .count(),
            3
        );
        options.preview_only = true;
        let preview = capture_arguments(
            &options,
            &source,
            bounds,
            123.0,
            Path::new("screen.mkv"),
            Path::new("preview.jpg"),
        )
        .unwrap();
        assert!(!preview
            .iter()
            .any(|a| a == "screen.mkv" || a == "video=Camera"));
        assert!(preview.iter().any(|a| a == "audio=Mic"));
    }

    #[test]
    fn closing_capture_job_terminates_the_encoder_process() {
        let mut child = Command::new("powershell.exe")
            .creation_flags(CREATE_NO_WINDOW)
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Start-Sleep -Seconds 12",
            ])
            .spawn()
            .unwrap();
        let job = CaptureJob::attach(&child);
        if job.is_err() {
            let _ = child.kill();
            let _ = child.wait();
        }
        drop(job.unwrap());
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            if child.try_wait().unwrap().is_some() {
                return;
            }
            thread::sleep(Duration::from_millis(20));
        }
        let _ = child.kill();
        let _ = child.wait();
        panic!("Processo de captura continuou após o encerramento do Job Object");
    }
}
