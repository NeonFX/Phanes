//! Resource supervisor for the fixed Node composition worker. User code ONLY runs
//! inside Chromium's sandboxed renderer, never in this process or the Node VM.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
use std::{env, mem::{size_of, zeroed}, path::PathBuf, ptr};
use windows_sys::Win32::{Foundation::{CloseHandle, WAIT_TIMEOUT}, System::{Console::*, JobObjects::*, Threading::*}};

fn wide(s: &str) -> Vec<u16> { s.encode_utf16().chain(Some(0)).collect() }
fn quote(s: &str) -> String { format!("\"{}\"", s.replace('"', "")) }
fn main() {
    if let Err(e) = run() { eprintln!("composition sandbox: {e}"); std::process::exit(1); }
}
fn run() -> Result<(), String> {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.len() != 3 { return Err("expected node, fixed worker, request file".into()); }
    let node = PathBuf::from(&args[0]).canonicalize().map_err(|e| e.to_string())?;
    let worker = PathBuf::from(&args[1]).canonicalize().map_err(|e| e.to_string())?;
    if node.file_name().and_then(|s| s.to_str()) != Some("node.exe") || worker.file_name().and_then(|s| s.to_str()) != Some("creative-render-worker.js") {
        return Err("invalid worker executable".into());
    }
    unsafe {
        let job = CreateJobObjectW(ptr::null(), ptr::null());
        if job.is_null() { return Err("CreateJobObject failed".into()); }
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_JOB_MEMORY | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
        limits.BasicLimitInformation.ActiveProcessLimit = 20;
        limits.JobMemoryLimit = 1536 * 1024 * 1024;
        if SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits as *const _ as _, size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32) == 0 {
            CloseHandle(job); return Err("memory/process limits unavailable".into());
        }
        let mut cpu: JOBOBJECT_CPU_RATE_CONTROL_INFORMATION = zeroed();
        cpu.ControlFlags = JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP;
        cpu.Anonymous.CpuRate = 5000; // 50% hard limit, all descendants combined.
        if SetInformationJobObject(job, JobObjectCpuRateControlInformation, &cpu as *const _ as _, size_of::<JOBOBJECT_CPU_RATE_CONTROL_INFORMATION>() as u32) == 0 {
            CloseHandle(job); return Err("CPU limit unavailable".into());
        }
        // Node's CJS resolver does not accept the extended-length prefix returned
        // by Rust canonicalize on Windows drive paths.
        let node_text = node.to_string_lossy().trim_start_matches("\\\\?\\").to_string();
        let worker_text = worker.to_string_lossy().trim_start_matches("\\\\?\\").to_string();
        let command = format!("{} --max-old-space-size=256 {} {}", quote(&node_text), quote(&worker_text), quote(&args[2]));
        let mut cmd = wide(&command);
        let mut startup: STARTUPINFOW = zeroed(); startup.cb = size_of::<STARTUPINFOW>() as u32;
        startup.dwFlags = STARTF_USESTDHANDLES;
        startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
        startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
        startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
        let mut proc: PROCESS_INFORMATION = zeroed();
        if CreateProcessW(ptr::null(), cmd.as_mut_ptr(), ptr::null(), ptr::null(), 1, CREATE_SUSPENDED | CREATE_NO_WINDOW, ptr::null(), ptr::null(), &startup, &mut proc) == 0 {
            CloseHandle(job); return Err(format!("CreateProcess: {}", std::io::Error::last_os_error()));
        }
        if AssignProcessToJobObject(job, proc.hProcess) == 0 {
            TerminateProcess(proc.hProcess, 1); CloseHandle(proc.hThread); CloseHandle(proc.hProcess); CloseHandle(job);
            return Err("job assignment refused; execution blocked".into());
        }
        ResumeThread(proc.hThread); CloseHandle(proc.hThread);
        let wait = WaitForSingleObject(proc.hProcess, 600_000);
        if wait == WAIT_TIMEOUT { TerminateJobObject(job, 1); }
        let mut code = 1; GetExitCodeProcess(proc.hProcess, &mut code);
        CloseHandle(proc.hProcess); CloseHandle(job);
        if wait == WAIT_TIMEOUT { return Err("600 second deadline exceeded".into()); }
        if code != 0 { return Err(format!("worker exited {code}")); }
    }
    Ok(())
}
