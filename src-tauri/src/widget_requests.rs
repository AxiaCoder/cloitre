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
use crate::pty::lock;

/// How long a command may run before it is stopped.
pub const TIME_LIMIT: Duration = Duration::from_secs(20);

/// How many bytes of each output stream are kept, the rest being read and dropped.
pub const OUTPUT_LIMIT: usize = 1024 * 1024;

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
fn is_batch_file(program: &Path) -> bool {
    program
        .extension()
        .and_then(OsStr::to_str)
        .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"))
}

/// Finds the program `name` on the `path` list (a `PATH` value), as `claude`
/// is found, without any fallback location.
///
/// # Errors
/// [`AppError::ProgramNotFound`]; [`AppError::BatchProgramRefused`] when it
/// resolves to a `.cmd` or `.bat` file, which Windows would run through `cmd`.
pub fn resolve_program(name: &str, path: Option<&OsStr>) -> Result<PathBuf, AppError> {
    let program =
        find_on_path(name, path).ok_or_else(|| AppError::ProgramNotFound(name.to_owned()))?;
    if is_batch_file(&program) {
        return Err(AppError::BatchProgramRefused(name.to_owned()));
    }
    Ok(program)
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
/// [`AppError::CommandTimedOut`] when it, or the reading of its outputs, takes
/// longer than `time_limit`: the process is then killed.
pub fn run(
    mut command: Command,
    time_limit: Duration,
    output_limit: usize,
) -> Result<RunOutput, AppError> {
    let deadline = Instant::now() + time_limit;
    let mut child = command
        .spawn()
        .map_err(|error| AppError::CommandFailed(error.to_string()))?;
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
                return Err(AppError::CommandFailed(error.to_string()));
            }
        }
    };
    let collect = |receiver: Option<mpsc::Receiver<Vec<u8>>>| -> Result<String, AppError> {
        let Some(receiver) = receiver else {
            return Ok(String::new());
        };
        receiver
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
            .map_err(|_| AppError::CommandTimedOut(time_limit))
    };
    Ok(RunOutput {
        exit_code: status.code().unwrap_or(-1),
        stdout: collect(stdout)?,
        stderr: collect(stderr)?,
    })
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
                Err(AppError::BatchProgramRefused(name.to_owned()))
            );
        }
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

    #[cfg(not(windows))]
    #[test]
    fn opening_is_refused_off_windows() {
        assert_eq!(
            open_address("https://example.com/"),
            Err(AppError::OpenNotSupported)
        );
    }
}
