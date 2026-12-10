#[cfg(windows)]
mod windows;

use std::env;
use std::ffi::OsStr;
use std::num::NonZeroU32;
use std::path::{Path, PathBuf};

use portable_pty::CommandBuilder;

use crate::browser::BROWSER_VAR;
use crate::error::AppError;
use crate::session::{LaunchMode, SessionId};

/// Environment variables set on every `claude` session, on top of the inherited ones.
pub const SESSION_ENV: [(&str, &str); 2] = [("TERM", "xterm-256color"), ("COLORTERM", "truecolor")];

/// Name of the variable that carries the id of the session's tab, in decimal.
pub const TAB_ID_VAR: &str = "CLOITRE_TAB_ID";

/// Checks a tab id received from the webview: tab ids start at 1.
///
/// # Errors
/// [`AppError::InvalidTabId`] for 0.
pub fn tab_id(value: u32) -> Result<NonZeroU32, AppError> {
    NonZeroU32::new(value).ok_or(AppError::InvalidTabId)
}

/// Finds the `claude` executable: first on the `path` list (a `PATH` value),
/// then at the first of `fallbacks` that is an existing file, in order.
///
/// On Windows the `PATH` lookup only accepts names with a `PATHEXT` extension
/// (`claude.exe`, `claude.cmd`…), never the extensionless shell script npm
/// installs next to them. `None` skips the `PATH` lookup.
///
/// # Errors
/// [`AppError::ClaudeNotFound`] with `fallbacks` when nothing is found.
pub fn find_claude(path: Option<&OsStr>, fallbacks: &[PathBuf]) -> Result<PathBuf, AppError> {
    find_on_path("claude", path)
        .or_else(|| {
            fallbacks
                .iter()
                .find(|candidate| candidate.is_file())
                .cloned()
        })
        .ok_or_else(|| AppError::ClaudeNotFound(fallbacks.to_vec()))
}

/// Finds the program `name` on the `path` list (a `PATH` value), as
/// [`find_claude`] does, without any fallback location. `None` finds nothing.
///
/// On Windows only names with a `PATHEXT` extension are accepted.
pub fn find_on_path(name: &str, path: Option<&OsStr>) -> Option<PathBuf> {
    path.and_then(|path| which::which_in_global(name, Some(path)).ok()?.next())
}

/// Lists where the official installers put `claude`, in the order they are tried
/// after the `PATH`.
///
/// On Windows: the native installer (`%USERPROFILE%\.local\bin\claude.exe`), then
/// a global npm install (`%APPDATA%\npm\claude.cmd`). Elsewhere:
/// `$HOME/.local/bin/claude`. A variable that is unset or not an absolute path
/// adds no location.
pub fn install_locations() -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        windows::install_locations(env::var_os("USERPROFILE"), env::var_os("APPDATA"))
    }
    #[cfg(not(windows))]
    {
        env::var_os("HOME")
            .map(PathBuf::from)
            .filter(|home| home.is_absolute())
            .map(|home| home.join(".local").join("bin").join("claude"))
            .into_iter()
            .collect()
    }
}

/// Finds the `claude` executable with the app's own `PATH`, then at
/// [`install_locations`], so an app started from the desktop, whose `PATH` may
/// lack the folder of `claude`, still finds it.
///
/// # Errors
/// [`AppError::ClaudeNotFound`] with every location tried after the `PATH`.
pub fn resolve_claude() -> Result<PathBuf, AppError> {
    find_claude(env::var_os("PATH").as_deref(), &install_locations())
}

/// Builds the command line of a `claude` session in `folder`, for tab `tab`.
///
/// The arguments are `--session-id <session>` for [`LaunchMode::New`] or
/// `--resume <session>` for [`LaunchMode::Resume`], then `--settings
/// <settings>` when `settings` is given, and nothing else. On top of the
/// inherited environment it sets [`SESSION_ENV`], [`TAB_ID_VAR`] to `tab`
/// in decimal, and [`BROWSER_VAR`] to `browser` when given, unless the
/// inherited environment already holds a non-empty [`BROWSER_VAR`]. The
/// caller must pass a folder already checked by
/// [`crate::folder::validate_folder`], and a settings path free of any
/// character a shell interprets.
pub fn claude_command(
    program: &Path,
    folder: &Path,
    tab: NonZeroU32,
    mode: LaunchMode,
    session: &SessionId,
    settings: Option<&Path>,
    browser: Option<&Path>,
) -> CommandBuilder {
    let mut command = CommandBuilder::new(program);
    let session_flag = match mode {
        LaunchMode::New => "--session-id",
        LaunchMode::Resume => "--resume",
    };
    command.args([session_flag, session.as_str()]);
    if let Some(settings) = settings {
        command.arg("--settings");
        command.arg(settings);
    }
    command.cwd(folder);
    for (key, value) in SESSION_ENV {
        command.env(key, value);
    }
    command.env(TAB_ID_VAR, tab.to_string());
    let inherited_browser = command
        .get_env(BROWSER_VAR)
        .is_some_and(|value| !value.is_empty());
    if let Some(browser) = browser.filter(|_| !inherited_browser) {
        command.env(BROWSER_VAR, browser);
    }
    command
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    /// File name of a fake `claude` the `PATH` lookup accepts on this system.
    const FAKE_NAME: &str = if cfg!(windows) {
        "claude.exe"
    } else {
        "claude"
    };

    /// Creates an empty file at `path` the `PATH` lookup takes for an executable.
    fn fake_executable(path: &Path) {
        fs::write(path, b"").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    #[test]
    fn path_wins_over_fallbacks() {
        let on_path = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let expected = on_path.path().join(FAKE_NAME);
        fake_executable(&expected);
        let fallback = other.path().join(FAKE_NAME);
        fake_executable(&fallback);
        let found = find_claude(Some(on_path.path().as_os_str()), &[fallback]).unwrap();
        assert_eq!(found, expected);
    }

    #[test]
    fn first_existing_fallback_wins() {
        let empty_path = tempfile::tempdir().unwrap();
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let missing = first.path().join("missing").join(FAKE_NAME);
        let expected = first.path().join(FAKE_NAME);
        fake_executable(&expected);
        let later = second.path().join("claude.cmd");
        fake_executable(&later);
        let found = find_claude(
            Some(empty_path.path().as_os_str()),
            &[missing, expected.clone(), later],
        )
        .unwrap();
        assert_eq!(found, expected);
    }

    #[test]
    fn fallback_is_used_without_a_path() {
        let folder = tempfile::tempdir().unwrap();
        let expected = folder.path().join(FAKE_NAME);
        fake_executable(&expected);
        assert_eq!(
            find_claude(None, std::slice::from_ref(&expected)),
            Ok(expected)
        );
    }

    #[test]
    fn nothing_found_lists_every_location_tried() {
        let empty_path = tempfile::tempdir().unwrap();
        let first = empty_path.path().join("a").join(FAKE_NAME);
        let second = empty_path.path().join("b").join("claude.cmd");
        let error = find_claude(
            Some(empty_path.path().as_os_str()),
            &[first.clone(), second.clone()],
        )
        .unwrap_err();
        assert_eq!(error, AppError::ClaudeNotFound(vec![first, second]));
    }

    #[cfg(windows)]
    #[test]
    fn path_lookup_skips_the_extensionless_npm_script() {
        let on_path = tempfile::tempdir().unwrap();
        fs::write(
            on_path.path().join("claude"),
            b"#!/bin/sh
",
        )
        .unwrap();
        let expected = on_path.path().join("claude.cmd");
        fake_executable(&expected);
        let found = find_claude(Some(on_path.path().as_os_str()), &[]).unwrap();
        assert_eq!(found, expected);
    }

    /// The session id the sample commands start.
    const SESSION: &str = "0f8e5c1a-3b2d-4c6e-9a7f-1d2c3b4a5e6f";

    /// Builds a command in `mode`, with `settings`, for a fixed program and
    /// folder that need not exist.
    fn command_in(mode: LaunchMode, settings: Option<&Path>) -> CommandBuilder {
        claude_command(
            Path::new("/opt/tools/claude"),
            Path::new("/projects/example"),
            NonZeroU32::new(42).unwrap(),
            mode,
            &SessionId::parse(SESSION).unwrap(),
            settings,
            None,
        )
    }

    /// Builds a new-session command with a settings file.
    fn sample_command() -> CommandBuilder {
        command_in(LaunchMode::New, Some(Path::new("/data/hooks.json")))
    }

    /// Returns the argument list of `command`, program included, as text.
    fn argv(command: &CommandBuilder) -> Vec<&str> {
        command
            .get_argv()
            .iter()
            .map(|arg| arg.to_str().unwrap())
            .collect()
    }

    #[test]
    fn a_new_session_gets_exactly_its_id_and_the_settings() {
        assert_eq!(
            argv(&sample_command()),
            [
                "/opt/tools/claude",
                "--session-id",
                SESSION,
                "--settings",
                "/data/hooks.json"
            ]
        );
    }

    #[test]
    fn a_resumed_session_gets_exactly_its_id_and_the_settings() {
        assert_eq!(
            argv(&command_in(
                LaunchMode::Resume,
                Some(Path::new("/data/hooks.json"))
            )),
            [
                "/opt/tools/claude",
                "--resume",
                SESSION,
                "--settings",
                "/data/hooks.json"
            ]
        );
    }

    #[test]
    fn without_settings_only_the_session_is_passed() {
        assert_eq!(
            argv(&command_in(LaunchMode::Resume, None)),
            ["/opt/tools/claude", "--resume", SESSION]
        );
    }

    #[test]
    fn starts_in_the_folder() {
        let command = sample_command();
        assert_eq!(
            command.get_cwd().map(|cwd| cwd.as_os_str()),
            Some(OsStr::new("/projects/example"))
        );
    }

    #[test]
    fn sets_the_terminal_variables() {
        let command = sample_command();
        assert_eq!(command.get_env("TERM"), Some(OsStr::new("xterm-256color")));
        assert_eq!(command.get_env("COLORTERM"), Some(OsStr::new("truecolor")));
    }

    #[test]
    fn sets_the_tab_id_in_decimal() {
        let command = sample_command();
        assert_eq!(command.get_env(TAB_ID_VAR), Some(OsStr::new("42")));
    }

    #[test]
    fn changes_no_inherited_variable_but_the_session_ones() {
        let inherited = CommandBuilder::new("/opt/tools/claude");
        let session_keys: Vec<&str> = SESSION_ENV
            .iter()
            .map(|(key, _)| *key)
            .chain([TAB_ID_VAR])
            .collect();
        let command = sample_command();
        for (key, value) in command.iter_full_env_as_str() {
            assert!(
                session_keys.contains(&key) || inherited.get_env(key) == Some(OsStr::new(value)),
                "{key} was changed"
            );
        }
    }

    /// Variable that turns a run of this test binary into [`browser_probe`]:
    /// the browser to give, or `-` for none.
    const PROBE_VAR: &str = "CLOITRE_TEST_BROWSER_PROBE";

    /// Prefix of the line on which [`browser_probe`] reports the variable.
    const PROBE_REPORT: &str = "BROWSER_SEEN:";

    /// Not a check: when [`PROBE_VAR`] is set, builds a command with that
    /// browser and prints its [`BROWSER_VAR`] after [`PROBE_REPORT`], or
    /// `absent`.
    #[test]
    fn browser_probe() {
        let Some(given) = env::var_os(PROBE_VAR) else {
            return;
        };
        let browser = (given != "-").then(|| PathBuf::from(given));
        let command = claude_command(
            Path::new("/opt/tools/claude"),
            Path::new("/projects/example"),
            NonZeroU32::new(42).unwrap(),
            LaunchMode::New,
            &SessionId::parse(SESSION).unwrap(),
            None,
            browser.as_deref(),
        );
        match command.get_env(BROWSER_VAR) {
            Some(value) => println!("\n{PROBE_REPORT}set {}", value.to_str().unwrap()),
            None => println!("\n{PROBE_REPORT}absent"),
        }
    }

    /// Runs [`browser_probe`] in a fresh process whose [`BROWSER_VAR`] is
    /// `inherited` (removed when `None`), giving it `given`; returns the
    /// session's [`BROWSER_VAR`], `None` when absent.
    fn browser_seen(inherited: Option<&str>, given: Option<&str>) -> Option<String> {
        let mut probe = std::process::Command::new(env::current_exe().unwrap());
        probe
            .args([
                "launch::tests::browser_probe",
                "--exact",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(PROBE_VAR, given.unwrap_or("-"));
        match inherited {
            Some(value) => probe.env(BROWSER_VAR, value),
            None => probe.env_remove(BROWSER_VAR),
        };
        let output = probe.output().expect("the probe runs");
        assert!(output.status.success(), "the probe failed");
        let stdout = String::from_utf8(output.stdout).unwrap();
        let report = stdout
            .lines()
            .find_map(|line| line.split_once(PROBE_REPORT))
            .expect("the probe reports")
            .1
            .trim();
        report.strip_prefix("set ").map(str::to_owned)
    }

    #[test]
    fn sets_the_browser_when_given() {
        assert_eq!(
            browser_seen(None, Some("/apps/cloitre.exe")).as_deref(),
            Some("/apps/cloitre.exe")
        );
    }

    #[test]
    fn keeps_an_inherited_browser() {
        assert_eq!(
            browser_seen(Some("/usr/bin/firefox"), Some("/apps/cloitre.exe")).as_deref(),
            Some("/usr/bin/firefox")
        );
    }

    #[test]
    fn replaces_an_empty_inherited_browser() {
        assert_eq!(
            browser_seen(Some(""), Some("/apps/cloitre.exe")).as_deref(),
            Some("/apps/cloitre.exe")
        );
    }

    #[test]
    fn sets_no_browser_when_none_is_given() {
        assert_eq!(browser_seen(None, None), None);
    }

    #[test]
    fn tab_id_zero_is_refused() {
        assert_eq!(tab_id(0), Err(AppError::InvalidTabId));
        assert_eq!(tab_id(1), Ok(NonZeroU32::new(1).unwrap()));
    }
}
