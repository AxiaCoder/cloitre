use std::io;
use std::mem;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};

use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next,
};
use windows_sys::Win32::System::Threading::{
    CREATE_NO_WINDOW, CREATE_SUSPENDED, OpenThread, ResumeThread, THREAD_SUSPEND_RESUME,
};

use crate::pty::windows_job::Job;

/// Returns `path` with the trailing dots and spaces of its last component
/// removed, as Win32 reads a file name; `path` itself when nothing is left.
pub fn win32_name(path: &Path) -> PathBuf {
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return path.to_path_buf();
    };
    let trimmed = name.trim_end_matches(['.', ' ']);
    if trimmed.is_empty() || trimmed == name {
        path.to_path_buf()
    } else {
        path.with_file_name(trimmed)
    }
}

/// Tells whether the last component of the program name `name` holds a `:`,
/// which names a file stream (`tool.exe::$DATA`) or a drive-relative path.
pub fn names_a_stream(name: &str) -> bool {
    name.rsplit(['/', '\\'])
        .next()
        .is_some_and(|last| last.contains(':'))
}

/// Tells whether `program` names an `.exe` file: its last component ends with
/// `.exe`, case ignored, and holds no `:`.
pub fn is_exe(program: &Path) -> bool {
    program
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            !name.contains(':')
                && name.len() > ".exe".len()
                && name.to_ascii_lowercase().ends_with(".exe")
        })
}

/// Makes `command` start without a console window, so none flashes on screen.
pub fn hide_console(command: &mut Command) {
    command.creation_flags(CREATE_NO_WINDOW);
}

/// Makes `command` start suspended and without a console window, so that
/// [`contain`] can put it in a job before it runs. Replaces its creation flags.
pub fn start_suspended(command: &mut Command) {
    command.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
}

/// Puts `child`, started by [`start_suspended`], in a new job that stops it and
/// every process it starts when the job is dropped, then lets it run.
///
/// # Errors
/// The system error of the call that failed; the caller must then kill `child`.
pub fn contain(child: &Child) -> io::Result<Job> {
    let job = Job::assign(child.id())?;
    resume_threads(child.id())?;
    Ok(job)
}

/// Resumes every thread of process `pid`.
///
/// # Errors
/// The threads cannot be listed, a thread cannot be resumed, or `pid` has none.
fn resume_threads(pid: u32) -> io::Result<()> {
    // SAFETY: a thread snapshot takes no process id and no pointer.
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
    if snapshot == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let mut entry = THREADENTRY32 {
        dwSize: mem::size_of::<THREADENTRY32>() as u32,
        // SAFETY: THREADENTRY32 is plain data, valid when zeroed.
        ..unsafe { mem::zeroed() }
    };
    let mut resumed = 0;
    let mut outcome = Ok(());
    // SAFETY: `snapshot` is open and `entry` is a sized THREADENTRY32.
    let mut found = unsafe { Thread32First(snapshot, &mut entry) } != 0;
    while found {
        if entry.th32OwnerProcessID == pid {
            // SAFETY: OpenThread takes a plain thread id; the handle is closed below.
            let thread = unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID) };
            if thread.is_null() {
                outcome = Err(io::Error::last_os_error());
                break;
            }
            // SAFETY: `thread` is open with THREAD_SUSPEND_RESUME, and closed once.
            let previous = unsafe { ResumeThread(thread) };
            let error = io::Error::last_os_error();
            unsafe { CloseHandle(thread) };
            if previous == u32::MAX {
                outcome = Err(error);
                break;
            }
            resumed += 1;
        }
        // SAFETY: as for Thread32First.
        found = unsafe { Thread32Next(snapshot, &mut entry) } != 0;
    }
    // SAFETY: `snapshot` is open and closed once.
    unsafe { CloseHandle(snapshot) };
    outcome?;
    if resumed == 0 {
        return Err(io::Error::new(io::ErrorKind::NotFound, "the process has no thread"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_name_ending_in_exe_without_a_colon_is_an_exe() {
        for name in [r"C:\bin\tool.exe", r"C:\bin\TOOL.EXE", "tool.Exe"] {
            assert!(is_exe(Path::new(name)), "{name}");
        }
        for name in [
            r"C:\bin\tool.cmd",
            r"C:\bin\tool.bat",
            r"C:\bin\tool.com",
            r"C:\bin\tool.ps1",
            r"C:\bin\tool",
            r"C:\bin\.exe",
            r"C:\bin\tool.exe::$DATA",
            r"C:\bin\tool.cmd::$DATA",
            r"C:\bin\tool.exe.cmd",
        ] {
            assert!(!is_exe(Path::new(name)), "{name}");
        }
    }

    #[test]
    fn a_colon_in_the_last_component_names_a_stream() {
        for name in ["tool.exe::$DATA", "tool.cmd::$DATA", r"C:\bin\tool.exe:x", "C:tool.exe"] {
            assert!(names_a_stream(name), "{name}");
        }
        for name in ["tool", "tool.exe", r"C:\bin\tool.exe", "C:/bin/tool.exe"] {
            assert!(!names_a_stream(name), "{name}");
        }
    }

    #[test]
    fn the_win32_name_drops_trailing_dots_and_spaces_of_the_last_component() {
        for (raw, read) in [
            (r"C:\bin\tool.cmd.", r"C:\bin\tool.cmd"),
            (r"C:\bin\tool.cmd ", r"C:\bin\tool.cmd"),
            (r"C:\bin\tool.cmd. .", r"C:\bin\tool.cmd"),
            (r"C:\bin.\tool.exe", r"C:\bin.\tool.exe"),
            (r"C:\bin\tool", r"C:\bin\tool"),
        ] {
            assert_eq!(win32_name(Path::new(raw)), PathBuf::from(read), "{raw}");
        }
    }

    #[test]
    fn hiding_the_console_keeps_the_program() {
        let mut command = Command::new("tool");
        hide_console(&mut command);
        assert_eq!(command.get_program(), "tool");
    }

    #[test]
    fn a_widget_command_starts_without_a_console_window() {
        let dir = tempfile::tempdir().unwrap();
        let path = std::env::var_os("PATH");
        let powershell = crate::launch::find_on_path("powershell", path.as_deref()).unwrap();
        let script = "$k = Add-Type -Name K -Namespace C -PassThru -MemberDefinition \
                      '[DllImport(\"kernel32.dll\")] public static extern IntPtr GetConsoleWindow(); \
                      [DllImport(\"kernel32.dll\")] public static extern uint GetConsoleProcessList(uint[] l, uint n);'; \
                      [Console]::Out.Write(\"$($k::GetConsoleWindow()) $($k::GetConsoleProcessList((New-Object uint32[] 16), 16))\")";
        let args = ["-NoProfile", "-NonInteractive", "-Command", script].map(str::to_owned);
        let output = crate::widget_requests::run(
            crate::widget_requests::command_for(&powershell, &args, dir.path()),
            std::time::Duration::from_secs(60),
            1024,
        )
        .unwrap();
        assert_eq!(output.stdout.trim(), "0 1", "{}", output.stderr);
    }
}
