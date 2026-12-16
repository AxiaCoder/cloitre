//! Carries out the widget requests that [`crate::widgets::check_request`]
//! allowed: runs a declared command in a project folder, opens an address.

#[cfg(windows)]
mod windows;

use std::collections::HashSet;
use std::env;
use std::ffi::OsStr;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::error::AppError;
use crate::launch::find_on_path;
use crate::projects::ProjectStore;
use crate::pty::lock;
use crate::widgets::{Approved, Manifest, RequestKind, check_request};

/// How long a command may run before it is stopped.
pub const TIME_LIMIT: Duration = Duration::from_secs(20);

/// How many bytes of each output stream are kept, the rest being read and dropped.
pub const OUTPUT_LIMIT: usize = 1024 * 1024;

/// How long the outputs of an ended command may take to be read to their end,
/// counted from its end, when less than that is left of the time limit.
pub const READ_MARGIN: Duration = Duration::from_millis(500);

/// How often a running command is checked for its end.
const POLL_INTERVAL: Duration = Duration::from_millis(10);

/// The outcome of a command, as the widget receives it in its `result` message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunOutput {
    /// The process exit code; -1 when it has none.
    pub exit_code: i32,
    /// The standard output, cut at [`OUTPUT_LIMIT`] bytes, invalid UTF-8 replaced.
    pub stdout: String,
    /// The standard error, cut at [`OUTPUT_LIMIT`] bytes, invalid UTF-8 replaced.
    pub stderr: String,
}

/// The ids of the widgets that wait for the result of a command.
#[derive(Debug, Default)]
pub struct RunningWidgets(Mutex<HashSet<String>>);

/// The right of a widget to run its one command; released when dropped.
#[derive(Debug)]
pub struct RunClaim<'a> {
    widgets: &'a RunningWidgets,
    widget_id: String,
}

impl RunningWidgets {
    /// Marks widget `widget_id` as running a command until the returned claim is dropped.
    ///
    /// # Errors
    /// [`AppError::CommandAlreadyRunning`] while a claim of the same widget is held.
    pub fn claim(&self, widget_id: &str) -> Result<RunClaim<'_>, AppError> {
        if lock(&self.0).insert(widget_id.to_owned()) {
            Ok(RunClaim {
                widgets: self,
                widget_id: widget_id.to_owned(),
            })
        } else {
            Err(AppError::CommandAlreadyRunning(widget_id.to_owned()))
        }
    }
}

impl Drop for RunClaim<'_> {
    /// Lets the widget run a command again.
    fn drop(&mut self) {
        lock(&self.widgets.0).remove(&self.widget_id);
    }
}

/// Tells whether `program` is a `.cmd` or `.bat` file, extension case ignored.
#[cfg(not(windows))]
fn is_batch_file(program: &Path) -> bool {
    program
        .extension()
        .and_then(OsStr::to_str)
        .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"))
}

/// Finds the program `name` on the `path` list (a `PATH` value), as `claude`
/// is found, without any fallback location, and returns the path to run: on
/// Windows the found path with the trailing dots and spaces of its last
/// component removed, the name Win32 opens.
///
/// # Errors
/// [`AppError::ProgramNotFound`]. On Windows, [`AppError::ProgramNotExe`] when
/// the last component of `name` holds a `:` (a file stream), checked before the
/// lookup, or when the path to run does not name an `.exe` file, however the
/// manifest writes it (trailing dots or spaces included). Elsewhere,
/// [`AppError::BatchProgramRefused`] for a `.cmd` or `.bat` file.
pub fn resolve_program(name: &str, path: Option<&OsStr>) -> Result<PathBuf, AppError> {
    #[cfg(windows)]
    if windows::names_a_stream(name) {
        return Err(AppError::ProgramNotExe(name.to_owned()));
    }
    let found =
        find_on_path(name, path).ok_or_else(|| AppError::ProgramNotFound(name.to_owned()))?;
    #[cfg(windows)]
    {
        let program = windows::win32_name(&found);
        if windows::is_exe(&program) {
            Ok(program)
        } else {
            Err(AppError::ProgramNotExe(name.to_owned()))
        }
    }
    #[cfg(not(windows))]
    {
        if is_batch_file(&found) {
            return Err(AppError::BatchProgramRefused(name.to_owned()));
        }
        Ok(found)
    }
}

/// Builds the command that runs `program` with exactly `args` in `folder`,
/// without a shell, stdin closed, stdout and stderr piped, and on Windows
/// without a console window.
pub fn command_for(program: &Path, args: &[String], folder: &Path) -> Command {
    let mut command = Command::new(program);
    command
        .args(args)
        .current_dir(folder)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    windows::hide_console(&mut command);
    command
}

/// Reads `source` to its end and returns its first `limit` bytes; the rest is
/// read and dropped, so the writer never blocks on a full pipe.
fn read_capped(mut source: impl Read, limit: usize) -> Vec<u8> {
    let mut kept = Vec::new();
    let mut buffer = [0u8; 8192];
    loop {
        match source.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => {
                let room = limit.saturating_sub(kept.len()).min(read);
                kept.extend_from_slice(&buffer[..room]);
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
            Err(_) => break,
        }
    }
    kept
}

/// Starts a thread that reads `source` with [`read_capped`] and sends what it kept on the returned channel.
fn capture(source: impl Read + Send + 'static, limit: usize) -> mpsc::Receiver<Vec<u8>> {
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let _ = sender.send(read_capped(source, limit));
    });
    receiver
}

/// Runs `command`, which must pipe stdout and stderr, and returns its exit code
/// and its outputs, each cut at `output_limit` bytes. Blocks the calling thread.
///
/// # Errors
/// [`AppError::CommandFailed`] when it cannot start or be waited for;
/// [`AppError::CommandTimedOut`] when it runs longer than `time_limit`, and the
/// process is then killed; or when its outputs are still open at
/// [`reads_end`] of the deadline and of its end, for instance because a child
/// process holds them. On Windows the
/// process runs in a job, closed when this returns, so every process it started
/// and that still runs is ended with it, on success too.
pub fn run(
    mut command: Command,
    time_limit: Duration,
    output_limit: usize,
) -> Result<RunOutput, AppError> {
    let deadline = Instant::now() + time_limit;
    #[cfg(windows)]
    windows::start_suspended(&mut command);
    let mut child = command
        .spawn()
        .map_err(|error| AppError::CommandFailed(error.to_string()))?;
    #[cfg(windows)]
    let _job = match windows::contain(&child) {
        Ok(job) => job,
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(AppError::CommandFailed(error.to_string()));
        }
    };
    let stdout = child.stdout.take().map(|pipe| capture(pipe, output_limit));
    let stderr = child.stderr.take().map(|pipe| capture(pipe, output_limit));
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(AppError::CommandTimedOut(time_limit));
            }
            Ok(None) => thread::sleep(POLL_INTERVAL),
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(AppError::CommandFailed(error.to_string()));
            }
        }
    };
    let reads_end = reads_end(deadline, Instant::now());
    Ok(RunOutput {
        exit_code: status.code().unwrap_or(-1),
        stdout: collect(stdout, reads_end, time_limit)?,
        stderr: collect(stderr, reads_end, time_limit)?,
    })
}

/// Returns until when the outputs of a command that ended at `ended` are read:
/// the `deadline` of the command, or `ended` plus [`READ_MARGIN`] when that is later.
fn reads_end(deadline: Instant, ended: Instant) -> Instant {
    deadline.max(ended + READ_MARGIN)
}

/// Waits until `reads_end` for what a [`capture`] thread kept and returns it as
/// UTF-8, invalid bytes replaced; an empty string without `receiver`.
///
/// # Errors
/// [`AppError::CommandTimedOut`] with `time_limit` when nothing came by
/// `reads_end`, for instance because a child process still holds the output.
fn collect(
    receiver: Option<mpsc::Receiver<Vec<u8>>>,
    reads_end: Instant,
    time_limit: Duration,
) -> Result<String, AppError> {
    let Some(receiver) = receiver else {
        return Ok(String::new());
    };
    receiver
        .recv_timeout(reads_end.saturating_duration_since(Instant::now()))
        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
        .map_err(|_| AppError::CommandTimedOut(time_limit))
}

/// Runs the manifest command line `line` (program, then arguments) in `folder`,
/// the program found on the app's `PATH`, within [`TIME_LIMIT`] and
/// [`OUTPUT_LIMIT`]. `folder` must already be validated. Blocks the calling thread.
///
/// # Errors
/// The errors of [`resolve_program`] and [`run`]; [`AppError::CommandFailed`]
/// for an empty line.
pub fn run_declared(line: &[String], folder: &Path) -> Result<RunOutput, AppError> {
    let (name, args) = line
        .split_first()
        .ok_or_else(|| AppError::CommandFailed("the command line is empty".to_owned()))?;
    let program = resolve_program(name, env::var_os("PATH").as_deref())?;
    run(
        command_for(&program, args, folder),
        TIME_LIMIT,
        OUTPUT_LIMIT,
    )
}

/// A widget request as the webview sends it.
#[derive(Debug, Clone)]
pub struct WidgetRequest {
    /// The id of the asking widget.
    pub widget_id: String,
    /// Run a command or open an address.
    pub kind: RequestKind,
    /// The command id for `run`, the link id for `open`.
    pub id: String,
    /// The address to open; ignored for `run`.
    pub url: Option<String>,
    /// The folder of the project the widget is shown for; ignored for `open`.
    pub project_path: Option<String>,
}

/// Checks `request` against `widgets` and carries it out: `run` runs the
/// declared command line in the registered project folder of `projects` named
/// by `project_path` and returns its outcome; `open` opens the parsed address
/// and returns `None`. The widget's claim in `running` is taken only once the
/// request and its folder are valid, and released before returning. Blocks the
/// calling thread while the command runs.
///
/// # Errors
/// The refusals of [`check_request`]; [`AppError::NoProjectToRun`] when
/// `project_path` is missing or empty; the errors of
/// [`ProjectStore::project_folder`]; [`AppError::CommandAlreadyRunning`]; the
/// errors of [`run_declared`] and [`open_address`].
pub fn carry_out(
    projects: &ProjectStore,
    running: &RunningWidgets,
    widgets: &[Manifest],
    request: &WidgetRequest,
) -> Result<Option<RunOutput>, AppError> {
    let approved = check_request(
        widgets,
        &request.widget_id,
        request.kind,
        &request.id,
        request.url.as_deref(),
    )?;
    match approved {
        Approved::Run(line) => {
            let raw = request
                .project_path
                .as_deref()
                .filter(|path| !path.is_empty())
                .ok_or(AppError::NoProjectToRun)?;
            let folder = projects.project_folder(raw)?;
            let _claim = running.claim(&request.widget_id)?;
            run_declared(&line, &folder).map(Some)
        }
        Approved::Open(address) => open_address(&address).map(|()| None),
    }
}

/// Opens `address` in the default browser, without waiting for it. The caller
/// must pass the serialized form of a parsed, allowed URL.
///
/// # Errors
/// [`AppError::OpenFailed`] when the opener cannot be started.
#[cfg(windows)]
pub fn open_address(address: &str) -> Result<(), AppError> {
    crate::browser::open_detached(address).map_err(|error| AppError::OpenFailed(error.to_string()))
}

/// Opens nothing: opening an address exists on Windows only.
///
/// # Errors
/// Always [`AppError::OpenNotSupported`].
#[cfg(not(windows))]
pub fn open_address(_address: &str) -> Result<(), AppError> {
    Err(AppError::OpenNotSupported)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Returns a command line that prints `text` on stdout, for the platform.
    fn print_line(text: &str) -> (PathBuf, Vec<String>) {
        let path = env::var_os("PATH");
        if cfg!(windows) {
            let args = ["/c", "echo", text].map(str::to_owned).to_vec();
            (resolve_program("cmd", path.as_deref()).unwrap(), args)
        } else {
            let args = ["-c", &format!("echo {text}")].map(str::to_owned).to_vec();
            (resolve_program("sh", path.as_deref()).unwrap(), args)
        }
    }

    /// Returns a command line that runs for about 30 seconds, for the platform.
    fn long_wait() -> (PathBuf, Vec<String>) {
        let path = env::var_os("PATH");
        if cfg!(windows) {
            let args = ["-n", "30", "127.0.0.1"].map(str::to_owned).to_vec();
            (resolve_program("ping", path.as_deref()).unwrap(), args)
        } else {
            (
                resolve_program("sleep", path.as_deref()).unwrap(),
                vec!["30".to_owned()],
            )
        }
    }

    /// Creates an empty file `name` in `dir` and returns its path.
    #[cfg(windows)]
    fn touch(dir: &Path, name: &str) -> PathBuf {
        let file = dir.join(name);
        std::fs::write(&file, "").unwrap();
        file
    }

    #[test]
    fn the_command_is_exactly_the_program_and_its_arguments_in_the_folder() {
        let dir = tempfile::tempdir().unwrap();
        let args = ["build", "--flag", "a b"].map(str::to_owned);
        let command = command_for(Path::new("tool"), &args, dir.path());
        assert_eq!(command.get_program(), "tool");
        assert_eq!(
            command.get_args().collect::<Vec<_>>(),
            ["build", "--flag", "a b"]
        );
        assert_eq!(command.get_current_dir(), Some(dir.path()));
    }

    #[test]
    fn a_command_runs_in_the_folder_and_returns_its_code_and_outputs() {
        let dir = tempfile::tempdir().unwrap();
        let (program, args) = print_line("hello");
        let output = run(
            command_for(&program, &args, dir.path()),
            TIME_LIMIT,
            OUTPUT_LIMIT,
        )
        .unwrap();
        assert_eq!(output.exit_code, 0);
        assert_eq!(output.stdout.trim_end(), "hello");
        assert_eq!(output.stderr, "");
    }

    #[test]
    fn a_failing_command_returns_its_exit_code() {
        let dir = tempfile::tempdir().unwrap();
        let path = env::var_os("PATH");
        let (program, args) = if cfg!(windows) {
            let args = ["/c", "exit", "3"].map(str::to_owned).to_vec();
            (resolve_program("cmd", path.as_deref()).unwrap(), args)
        } else {
            let args = ["-c", "exit 3"].map(str::to_owned).to_vec();
            (resolve_program("sh", path.as_deref()).unwrap(), args)
        };
        let output = run(
            command_for(&program, &args, dir.path()),
            TIME_LIMIT,
            OUTPUT_LIMIT,
        )
        .unwrap();
        assert_eq!(output.exit_code, 3);
    }

    #[test]
    fn each_output_is_cut_at_the_limit() {
        let dir = tempfile::tempdir().unwrap();
        let (program, args) = print_line("helloworld");
        let output = run(command_for(&program, &args, dir.path()), TIME_LIMIT, 4).unwrap();
        assert_eq!(output.stdout, "hell");
    }

    #[test]
    fn reading_keeps_the_first_bytes_and_drains_the_rest() {
        let source = vec![b'a'; 3 * 8192 + 5];
        let mut cursor = std::io::Cursor::new(source);
        assert_eq!(read_capped(&mut cursor, 10_000), vec![b'a'; 10_000]);
        assert_eq!(cursor.position(), 3 * 8192 + 5);
        assert_eq!(read_capped(std::io::Cursor::new(b"abc"), 10), b"abc");
    }

    #[test]
    fn invalid_utf8_is_replaced() {
        let lossy = String::from_utf8_lossy(&read_capped(std::io::Cursor::new([b'a', 0xff]), 10))
            .into_owned();
        assert_eq!(lossy, "a\u{fffd}");
    }

    #[test]
    fn a_command_past_the_time_limit_is_killed_and_refused() {
        let dir = tempfile::tempdir().unwrap();
        let (program, args) = long_wait();
        let limit = Duration::from_millis(300);
        let started = Instant::now();
        let refusal = run(
            command_for(&program, &args, dir.path()),
            limit,
            OUTPUT_LIMIT,
        )
        .unwrap_err();
        assert_eq!(refusal, AppError::CommandTimedOut(limit));
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn a_program_not_on_the_path_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            resolve_program("no-such-tool", Some(dir.path().as_os_str())),
            Err(AppError::ProgramNotFound("no-such-tool".to_owned()))
        );
        assert_eq!(
            resolve_program("tool", None),
            Err(AppError::ProgramNotFound("tool".to_owned()))
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_program_found_as_a_batch_file_is_refused_off_windows() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        for file in ["tool.cmd", "other.BAT"] {
            let path = dir.path().join(file);
            std::fs::write(&path, "").unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            let refusal = resolve_program(file, Some(dir.path().as_os_str())).unwrap_err();
            assert_eq!(refusal, AppError::BatchProgramRefused(file.to_owned()));
            assert_eq!(
                refusal.to_string(),
                format!("the program {file:?} is a .cmd or .bat file, which Cloître does not run")
            );
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn a_batch_file_is_never_run() {
        for name in ["a.cmd", "b.bat", "c.CMD", "d.Bat"] {
            assert!(is_batch_file(Path::new(name)), "{name}");
        }
        for name in ["a.exe", "b", "c.cmdx", "d.com"] {
            assert!(!is_batch_file(Path::new(name)), "{name}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_program_found_as_a_batch_file_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        touch(dir.path(), "tool.cmd");
        touch(dir.path(), "other.BAT");
        for name in ["tool", "other"] {
            assert_eq!(
                resolve_program(name, Some(dir.path().as_os_str())),
                Err(AppError::ProgramNotExe(name.to_owned()))
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn outputs_held_by_a_child_past_the_end_but_within_the_time_limit_are_read() {
        let dir = tempfile::tempdir().unwrap();
        let path = env::var_os("PATH");
        let program = resolve_program("cmd", path.as_deref()).unwrap();
        let args = ["/c", "start", "/b", "ping", "-n", "3", "127.0.0.1"].map(str::to_owned);
        let output = run(
            command_for(&program, &args, dir.path()),
            TIME_LIMIT,
            OUTPUT_LIMIT,
        )
        .unwrap();
        assert_eq!(output.exit_code, 0);
        assert!(output.stdout.contains("127.0.0.1"), "{:?}", output.stdout);
    }

    #[cfg(windows)]
    #[test]
    fn a_batch_file_named_with_a_trailing_dot_or_space_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        touch(dir.path(), "tool.cmd");
        touch(dir.path(), "other.bat");
        let let_through = [
            "tool.cmd.",
            "tool.cmd ",
            "tool.cmd. .",
            "other.bat.",
            "other.bat ",
        ]
        .into_iter()
        .map(|name| (name, resolve_program(name, Some(dir.path().as_os_str()))))
        .filter(|(name, found)| *found != Err(AppError::ProgramNotExe((*name).to_owned())))
        .collect::<Vec<_>>();
        assert_eq!(let_through, []);
    }

    #[cfg(windows)]
    #[test]
    fn a_program_found_as_an_executable_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let tool = touch(dir.path(), "tool.exe");
        assert_eq!(
            resolve_program("tool", Some(dir.path().as_os_str())),
            Ok(tool)
        );
    }

    #[test]
    fn a_widget_runs_one_command_at_a_time() {
        let running = RunningWidgets::default();
        let first = running.claim("probe-a").unwrap();
        assert_eq!(
            running.claim("probe-a").unwrap_err(),
            AppError::CommandAlreadyRunning("probe-a".to_owned())
        );
        let other = running.claim("probe-b").unwrap();
        drop(first);
        drop(other);
        assert!(running.claim("probe-a").is_ok());
    }

    #[test]
    fn a_command_is_stopped_after_20_seconds_and_keeps_1_mib_of_each_output() {
        assert_eq!(TIME_LIMIT, Duration::from_secs(20));
        assert_eq!(OUTPUT_LIMIT, 1_048_576);
    }

    #[test]
    fn stderr_is_cut_at_the_limit_on_its_own() {
        let dir = tempfile::tempdir().unwrap();
        let path = env::var_os("PATH");
        let (program, args) = if cfg!(windows) {
            let args = ["/c", "echo helloworld 1>&2 & echo ab"]
                .map(str::to_owned)
                .to_vec();
            (resolve_program("cmd", path.as_deref()).unwrap(), args)
        } else {
            let args = ["-c", "echo helloworld 1>&2; echo ab"]
                .map(str::to_owned)
                .to_vec();
            (resolve_program("sh", path.as_deref()).unwrap(), args)
        };
        let output = run(command_for(&program, &args, dir.path()), TIME_LIMIT, 4).unwrap();
        assert_eq!(output.stderr, "hell");
        assert_eq!(output.stdout.trim_end(), "ab");
    }

    #[test]
    fn a_command_whose_outputs_stay_open_past_the_time_limit_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let path = env::var_os("PATH");
        let (program, args) = if cfg!(windows) {
            let args = ["/c", "start", "/b", "ping", "-n", "5", "127.0.0.1"]
                .map(str::to_owned)
                .to_vec();
            (resolve_program("cmd", path.as_deref()).unwrap(), args)
        } else {
            let args = ["-c", "sleep 5 &"].map(str::to_owned).to_vec();
            (resolve_program("sh", path.as_deref()).unwrap(), args)
        };
        let limit = Duration::from_millis(500);
        let started = Instant::now();
        let refusal = run(
            command_for(&program, &args, dir.path()),
            limit,
            OUTPUT_LIMIT,
        )
        .unwrap_err();
        assert_eq!(refusal, AppError::CommandTimedOut(limit));
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    #[test]
    fn a_declared_line_runs_its_program_with_its_arguments_in_the_folder() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dunce::canonicalize(dir.path()).unwrap();
        let line = if cfg!(windows) {
            ["cmd", "/c", "cd"].map(str::to_owned).to_vec()
        } else {
            ["pwd"].map(str::to_owned).to_vec()
        };
        let output = run_declared(&line, &folder).unwrap();
        assert_eq!(output.exit_code, 0);
        assert_eq!(
            dunce::canonicalize(output.stdout.trim_end()).unwrap(),
            folder
        );
    }

    #[test]
    fn an_empty_declared_line_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            run_declared(&[], dir.path()),
            Err(AppError::CommandFailed(
                "the command line is empty".to_owned()
            ))
        );
    }

    #[test]
    fn a_declared_program_not_on_the_path_is_refused_before_running() {
        let dir = tempfile::tempdir().unwrap();
        let line = ["no-such-tool-cloitre", "x"].map(str::to_owned);
        assert_eq!(
            run_declared(&line, dir.path()),
            Err(AppError::ProgramNotFound("no-such-tool-cloitre".to_owned()))
        );
    }

    /// Counts the running `ping` processes whose command line holds `-w <marker>`,
    /// then stops them.
    #[cfg(windows)]
    fn count_and_stop_pings(marker: u32) -> usize {
        let path = env::var_os("PATH");
        let powershell = find_on_path("powershell", path.as_deref()).unwrap();
        let script = format!(
            "$p = @(Get-CimInstance Win32_Process -Filter \"Name='PING.EXE' AND CommandLine LIKE '%-w {marker} %'\"); \
             $p | ForEach-Object {{ Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }}; \
             [Console]::Out.Write($p.Count)"
        );
        let output = Command::new(powershell)
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .output()
            .unwrap();
        String::from_utf8_lossy(&output.stdout)
            .trim()
            .parse()
            .unwrap()
    }

    /// Runs `cmd /c <line>` past a short time limit and returns how many of its
    /// `ping -w <marker>` descendants still run after the refusal.
    #[cfg(windows)]
    fn pings_left_after_timeout(line: &[&str], marker: u32) -> usize {
        let dir = tempfile::tempdir().unwrap();
        let path = env::var_os("PATH");
        let program = resolve_program("cmd", path.as_deref()).unwrap();
        let mut args = vec!["/c".to_owned()];
        args.extend(line.iter().map(|arg| (*arg).to_owned()));
        args.extend(["-n", "30", "-w", &marker.to_string(), "127.0.0.1"].map(str::to_owned));
        let limit = Duration::from_millis(1500);
        let refusal = run(
            command_for(&program, &args, dir.path()),
            limit,
            OUTPUT_LIMIT,
        )
        .unwrap_err();
        assert_eq!(refusal, AppError::CommandTimedOut(limit));
        count_and_stop_pings(marker)
    }

    #[cfg(windows)]
    #[test]
    fn a_timed_out_command_ends_its_child_processes_too() {
        assert_eq!(pings_left_after_timeout(&["ping"], 4321), 0);
    }

    #[cfg(windows)]
    #[test]
    fn a_command_whose_outputs_are_held_by_a_child_ends_that_child() {
        assert_eq!(pings_left_after_timeout(&["start", "/b", "ping"], 4322), 0);
    }

    /// Returns a project widget `sample` whose command `build` runs a program
    /// that is on no `PATH`, so a request that gets past every check is
    /// refused as [`AppError::ProgramNotFound`] without running anything.
    fn sample_widget() -> Manifest {
        crate::widgets::parse_manifest(
            &serde_json::json!({
                "manifestVersion": 1,
                "id": "sample",
                "name": "Sample widget",
                "author": "Example author",
                "label": "Sample",
                "icon": "icon.svg",
                "scope": "project",
                "commands": { "build": ["no-such-tool-anywhere"] },
                "links": {}
            })
            .to_string(),
        )
        .unwrap()
    }

    /// Returns [`sample_widget`] with the `global` scope.
    fn global_sample_widget() -> Manifest {
        Manifest {
            scope: crate::widgets::WidgetScope::Global,
            ..sample_widget()
        }
    }

    /// Returns a `run` of command `build` of widget `sample` in folder `project_path`.
    fn build_in(project_path: Option<&str>) -> WidgetRequest {
        WidgetRequest {
            widget_id: "sample".to_owned(),
            kind: RequestKind::Run,
            id: "build".to_owned(),
            url: None,
            project_path: project_path.map(str::to_owned),
        }
    }

    /// Opens a project list in `dir` holding the project folder `alpha`, and returns both.
    fn store_with_project(dir: &Path) -> (ProjectStore, PathBuf) {
        let alpha = dir.join("alpha");
        std::fs::create_dir(&alpha).unwrap();
        let store = ProjectStore::open(dir.join("projects.json"));
        store.add(&alpha).unwrap();
        (store, alpha)
    }

    #[test]
    fn a_run_without_a_project_is_refused_before_running() {
        let dir = tempfile::tempdir().unwrap();
        let (store, _) = store_with_project(dir.path());
        let running = RunningWidgets::default();
        for project_path in [None, Some("")] {
            assert_eq!(
                carry_out(&store, &running, &[sample_widget()], &build_in(project_path)),
                Err(AppError::NoProjectToRun),
                "{project_path:?}"
            );
        }
    }

    #[test]
    fn a_run_in_an_unregistered_folder_is_refused_before_running() {
        let dir = tempfile::tempdir().unwrap();
        let (store, _) = store_with_project(dir.path());
        let other = dir.path().join("other");
        std::fs::create_dir(&other).unwrap();
        let running = RunningWidgets::default();
        assert_eq!(
            carry_out(
                &store,
                &running,
                &[sample_widget()],
                &build_in(other.to_str())
            ),
            Err(AppError::FolderNotRegistered)
        );
    }

    #[test]
    fn a_run_of_a_global_widget_needs_a_registered_project_folder_and_runs_in_it() {
        let dir = tempfile::tempdir().unwrap();
        let (store, alpha) = store_with_project(dir.path());
        let other = dir.path().join("other");
        std::fs::create_dir(&other).unwrap();
        let running = RunningWidgets::default();
        let widgets = [global_sample_widget()];
        for project_path in [None, Some("")] {
            assert_eq!(
                carry_out(&store, &running, &widgets, &build_in(project_path)),
                Err(AppError::NoProjectToRun),
                "{project_path:?}"
            );
        }
        assert_eq!(
            carry_out(&store, &running, &widgets, &build_in(other.to_str())),
            Err(AppError::FolderNotRegistered)
        );
        assert_eq!(
            carry_out(&store, &running, &widgets, &build_in(alpha.to_str())),
            Err(AppError::ProgramNotFound("no-such-tool-anywhere".to_owned()))
        );
    }

    #[test]
    fn a_run_of_a_widget_already_running_a_command_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let (store, alpha) = store_with_project(dir.path());
        let running = RunningWidgets::default();
        let _held = running.claim("sample").unwrap();
        assert_eq!(
            carry_out(
                &store,
                &running,
                &[sample_widget()],
                &build_in(alpha.to_str())
            ),
            Err(AppError::CommandAlreadyRunning("sample".to_owned()))
        );
    }

    #[test]
    fn a_refused_run_does_not_block_the_next_one() {
        let dir = tempfile::tempdir().unwrap();
        let (store, alpha) = store_with_project(dir.path());
        let running = RunningWidgets::default();
        let widgets = [sample_widget()];
        assert_eq!(
            carry_out(&store, &running, &widgets, &build_in(Some("relative"))),
            Err(AppError::FolderNotAbsolute)
        );
        for _ in 0..2 {
            assert_eq!(
                carry_out(&store, &running, &widgets, &build_in(alpha.to_str())),
                Err(AppError::ProgramNotFound("no-such-tool-anywhere".to_owned()))
            );
        }
        assert!(running.claim("sample").is_ok());
    }

    #[cfg(windows)]
    #[test]
    fn only_an_exe_file_is_run() {
        let dir = tempfile::tempdir().unwrap();
        for file in ["tool.com", "tool.ps1", "tool.exe"] {
            touch(dir.path(), file);
        }
        let search = Some(dir.path().as_os_str());
        for name in [
            "tool.com",
            "tool.ps1",
            "tool.cmd::$DATA",
            "tool.exe::$DATA",
            "tool.exe:x",
        ] {
            assert_eq!(
                resolve_program(name, search),
                Err(AppError::ProgramNotExe(name.to_owned())),
                "{name}"
            );
        }
        let tool = dir.path().join("tool.exe");
        for name in ["tool.exe", "TOOL.EXE", "tool.exe."] {
            let found = resolve_program(name, search).unwrap();
            assert!(
                found
                    .to_string_lossy()
                    .eq_ignore_ascii_case(&tool.to_string_lossy()),
                "{name}: {found:?}"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "needs winget installed; run by hand"]
    fn an_app_execution_alias_is_found() {
        let path = env::var_os("PATH");
        let winget = resolve_program("winget", path.as_deref());
        assert!(winget.is_ok(), "{winget:?}");
    }

    #[test]
    fn the_outputs_are_read_until_the_deadline_when_it_is_further() {
        let ended = Instant::now();
        let deadline = ended + Duration::from_secs(10);
        assert_eq!(reads_end(deadline, ended), deadline);
    }

    #[test]
    fn the_outputs_get_the_reading_margin_when_the_deadline_is_closer() {
        let ended = Instant::now();
        let deadline = ended + Duration::from_millis(10);
        assert_eq!(reads_end(deadline, ended), ended + READ_MARGIN);
    }

    #[test]
    fn the_outputs_of_an_ended_command_get_their_own_reading_margin() {
        let (sender, receiver) = mpsc::channel();
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(100));
            let _ = sender.send(b"done".to_vec());
        });
        let limit = Duration::from_secs(20);
        assert_eq!(
            collect(Some(receiver), Instant::now() + READ_MARGIN, limit),
            Ok("done".to_owned())
        );
    }

    #[test]
    fn outputs_still_held_past_the_deadline_and_the_reading_margin_are_refused() {
        let (sender, receiver) = mpsc::channel::<Vec<u8>>();
        let limit = Duration::from_secs(20);
        let ended = Instant::now() - READ_MARGIN;
        let deadline = Instant::now() - Duration::from_millis(1);
        assert_eq!(
            collect(Some(receiver), reads_end(deadline, ended), limit),
            Err(AppError::CommandTimedOut(limit))
        );
        drop(sender);
    }

    #[cfg(windows)]
    #[test]
    fn a_program_is_run_under_the_name_win32_opens() {
        let dir = tempfile::tempdir().unwrap();
        let tool = touch(dir.path(), "tool.exe");
        for name in ["tool.exe.", "tool.exe ", "tool.exe. ."] {
            assert_eq!(
                resolve_program(name, Some(dir.path().as_os_str())),
                Ok(tool.clone()),
                "{name:?}"
            );
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn opening_is_refused_off_windows() {
        assert_eq!(
            open_address("https://example.com/"),
            Err(AppError::OpenNotSupported)
        );
    }
}
