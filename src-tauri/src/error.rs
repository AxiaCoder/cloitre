use std::fmt;
use std::path::PathBuf;

use serde::{Serialize, Serializer};

/// Every refusal or failure a command can return to the webview.
///
/// Serialised as its `Display` text, so the webview receives a plain string.
#[derive(Debug, PartialEq, Eq)]
pub enum AppError {
    /// The folder path is not absolute.
    FolderNotAbsolute,
    /// The folder does not exist or cannot be resolved.
    FolderNotFound,
    /// The path exists but is not a directory.
    NotADirectory,
    /// No `claude` executable was found, neither on the `PATH` nor at the
    /// install locations it carries, in the order they were tried.
    ClaudeNotFound(Vec<PathBuf>),
    /// The page reloaded while the session was starting: its process was stopped.
    SpawnCancelled,
    /// A terminal size had zero columns or zero rows.
    InvalidSize,
    /// A tab id was 0: tab ids start at 1.
    InvalidTabId,
    /// No session is registered under this id.
    UnknownPty(u32),
    /// The pseudo-terminal layer failed; carries the underlying message.
    Pty(String),
    /// A recording name is not a name the app creates.
    InvalidRecordingName,
    /// No recording file has this name.
    UnknownRecording,
    /// Session `id` has no recording, or its recording stopped after a write error.
    NoRecording(u32),
    /// A recording file could not be read; carries the underlying message.
    Recording(String),
    /// A recording file holds `size` bytes, more than the `limit` that may be read.
    RecordingTooLarge {
        /// Size of the file, in bytes.
        size: u64,
        /// Largest size read, in bytes.
        limit: u64,
    },
    /// No project is registered under this id.
    UnknownProject(u32),
    /// No tab is registered under this id.
    UnknownTab(u32),
    /// The folder is not the folder of any project.
    FolderNotRegistered,
    /// The folder of this project, named here, no longer exists.
    ProjectFolderMissing(String),
    /// The folder already belongs to the project named here.
    FolderTaken(String),
    /// The folder path is not valid Unicode, so the project file cannot store it.
    UnsupportedFolderPath,
    /// The project list could not be written; carries the underlying message.
    ProjectsNotSaved(String),
    /// The project file could not be loaded nor copied aside, so no change is saved.
    ProjectsReadOnly,
    /// The marker catalog has no color or icon of this name.
    UnknownMarker(String),
    /// A tab title is too long or holds a control character.
    InvalidTabTitle,
    /// No known widget has this id.
    #[cfg_attr(not(debug_assertions), allow(dead_code))]
    UnknownWidget(String),
    /// The widget's manifest declares no command with this id.
    #[cfg_attr(not(debug_assertions), allow(dead_code))]
    UndeclaredCommand(String),
    /// The widget's manifest declares no link with this id.
    #[cfg_attr(not(debug_assertions), allow(dead_code))]
    UndeclaredLink(String),
    /// The address to open is missing, or is not under the declared link with this id.
    #[cfg_attr(not(debug_assertions), allow(dead_code))]
    AddressOutsideLink(String),
    /// A command was asked by a global widget, or with no project shown: it has no folder to run in.
    #[cfg_attr(not(debug_assertions), allow(dead_code))]
    NoProjectToRun,
    /// The program of a declared command was not found on the app's `PATH`; carries its name.
    #[cfg_attr(not(debug_assertions), allow(dead_code))]
    ProgramNotFound(String),
    /// Outside Windows, the program of a declared command resolves to a `.cmd`
    /// or `.bat` file; carries its name.
    #[cfg_attr(any(not(debug_assertions), windows), allow(dead_code))]
    BatchProgramRefused(String),
    /// On Windows, the program of a declared command is not an `.exe` file
    /// (or names a file stream); carries its name.
    #[cfg_attr(any(not(debug_assertions), not(windows)), allow(dead_code))]
    ProgramNotExe(String),
    /// The widget with this id already waits for the result of a command.
    #[cfg_attr(not(debug_assertions), allow(dead_code))]
    CommandAlreadyRunning(String),
    /// The command ran longer than this limit and was stopped.
    #[cfg_attr(not(debug_assertions), allow(dead_code))]
    CommandTimedOut(std::time::Duration),
    /// The command could not be started or waited for; carries the reason.
    #[cfg_attr(not(debug_assertions), allow(dead_code))]
    CommandFailed(String),
    /// Opening an address is implemented on Windows only.
    #[cfg_attr(any(not(debug_assertions), windows), allow(dead_code))]
    OpenNotSupported,
    /// The opener of the address could not be started; carries the reason.
    #[cfg_attr(any(not(debug_assertions), not(windows)), allow(dead_code))]
    OpenFailed(String),
    /// No renderer process runs the frames of the widget with this id.
    #[cfg_attr(not(debug_assertions), allow(dead_code))]
    NoWidgetProcess(String),
    /// Several renderer processes run only frames of the widget with this id.
    #[cfg_attr(not(debug_assertions), allow(dead_code))]
    AmbiguousWidgetProcess(String),
    /// A renderer process runs a frame of the widget with this id and a frame of another host.
    #[cfg_attr(not(debug_assertions), allow(dead_code))]
    SharedWidgetProcess(String),
    /// The renderer process of the widget is Cloître's own process.
    #[cfg_attr(not(debug_assertions), allow(dead_code))]
    WidgetProcessIsCloitre,
    /// Recovering a widget is implemented on Windows only.
    #[cfg_attr(any(not(debug_assertions), windows), allow(dead_code))]
    WidgetRecoveryNotSupported,
    /// The processes could not be listed or the widget's process could not be terminated;
    /// carries the reason.
    #[cfg_attr(not(debug_assertions), allow(dead_code))]
    WidgetRecoveryFailed(String),
}

impl fmt::Display for AppError {
    /// Writes the message the webview shows to the user.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::FolderNotAbsolute => write!(f, "the folder path must be absolute"),
            Self::FolderNotFound => write!(f, "the folder does not exist"),
            Self::NotADirectory => write!(f, "the path is not a folder"),
            Self::ClaudeNotFound(locations) => {
                write!(f, "claude was not found: looked on the PATH")?;
                for (index, location) in locations.iter().enumerate() {
                    let joiner = if index == 0 { ", then in " } else { ", " };
                    write!(f, "{joiner}{}", location.display())?;
                }
                Ok(())
            }
            Self::SpawnCancelled => write!(
                f,
                "the session was stopped because the page reloaded while it was starting"
            ),
            Self::InvalidSize => write!(f, "the terminal size must be at least 1x1"),
            Self::InvalidTabId => write!(f, "the tab id must be at least 1"),
            Self::UnknownPty(id) => write!(f, "no session with id {id}"),
            Self::Pty(message) => write!(f, "pseudo-terminal error: {message}"),
            Self::InvalidRecordingName => write!(f, "not a recording name"),
            Self::UnknownRecording => write!(f, "no recording with this name"),
            Self::NoRecording(id) => write!(f, "session {id} is not being recorded"),
            Self::Recording(message) => write!(f, "recording error: {message}"),
            Self::RecordingTooLarge { size, limit } => write!(
                f,
                "recording of {size} bytes exceeds the {limit}-byte limit"
            ),
            Self::UnknownProject(id) => write!(f, "no project with id {id}"),
            Self::UnknownTab(id) => write!(f, "no tab with id {id}"),
            Self::FolderNotRegistered => write!(f, "the folder is not in the project list"),
            Self::ProjectFolderMissing(name) => write!(
                f,
                "the folder of project {name} no longer exists: choose its new location"
            ),
            Self::FolderTaken(name) => {
                write!(f, "the folder is already the folder of project {name}")
            }
            Self::UnsupportedFolderPath => write!(
                f,
                "the folder path has characters the project list cannot store"
            ),
            Self::ProjectsNotSaved(message) => {
                write!(f, "the project list could not be saved: {message}")
            }
            Self::ProjectsReadOnly => write!(
                f,
                "the project list is read-only until the app restarts: its file could not be loaded nor copied aside"
            ),
            Self::UnknownMarker(name) => write!(f, "no marker color or icon named {name}"),
            Self::InvalidTabTitle => write!(
                f,
                "the tab title must be at most {} characters, without control characters",
                crate::projects::MAX_TAB_TITLE
            ),
            Self::UnknownWidget(id) => write!(f, "no widget with id {id:?}"),
            Self::UndeclaredCommand(id) => write!(f, "the widget declares no command {id:?}"),
            Self::UndeclaredLink(id) => write!(f, "the widget declares no link {id:?}"),
            Self::AddressOutsideLink(id) => write!(f, "the address is outside the link {id:?}"),
            Self::NoProjectToRun => write!(
                f,
                "a command runs in the folder of the shown project, and this widget has none"
            ),
            Self::ProgramNotFound(name) => write!(f, "the program {name:?} is not on the PATH"),
            Self::BatchProgramRefused(name) => write!(
                f,
                "the program {name:?} is a .cmd or .bat file, which Cloître does not run"
            ),
            Self::ProgramNotExe(name) => write!(
                f,
                "the program {name:?} is not an .exe file, which Cloître does not run"
            ),
            Self::CommandAlreadyRunning(id) => {
                write!(f, "the widget {id:?} already waits for a command")
            }
            Self::CommandTimedOut(limit) => {
                write!(f, "the command ran longer than {limit:?} and was stopped")
            }
            Self::CommandFailed(reason) => write!(f, "the command could not be run: {reason}"),
            Self::OpenNotSupported => write!(f, "not supported on this platform"),
            Self::OpenFailed(reason) => write!(f, "the address could not be opened: {reason}"),
            Self::NoWidgetProcess(id) => {
                write!(f, "no renderer process runs the widget {id:?}")
            }
            Self::AmbiguousWidgetProcess(id) => {
                write!(f, "several renderer processes run the widget {id:?}")
            }
            Self::SharedWidgetProcess(id) => write!(
                f,
                "the renderer process of the widget {id:?} also runs another page"
            ),
            Self::WidgetProcessIsCloitre => {
                write!(f, "the renderer process of the widget is Cloître itself")
            }
            Self::WidgetRecoveryNotSupported => write!(f, "not supported on this platform"),
            Self::WidgetRecoveryFailed(reason) => {
                write!(f, "the widget could not be recovered: {reason}")
            }
        }
    }
}

impl std::error::Error for AppError {}

impl Serialize for AppError {
    /// Serialises the error as its message string.
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_string())
    }
}

impl AppError {
    /// The short, stable code a widget reads in a refusal of its request, in
    /// kebab-case: one per widget refusal, `project-folder-refused` for the
    /// refusals of a project folder, `refused` for any other error.
    #[cfg_attr(not(debug_assertions), allow(dead_code))]
    pub fn widget_code(&self) -> &'static str {
        match self {
            Self::UnknownWidget(_) => "unknown-widget",
            Self::UndeclaredCommand(_) => "undeclared-command",
            Self::UndeclaredLink(_) => "undeclared-link",
            Self::AddressOutsideLink(_) => "address-outside-link",
            Self::NoProjectToRun => "no-project",
            Self::ProgramNotFound(_) => "program-not-found",
            Self::BatchProgramRefused(_) => "batch-program-refused",
            Self::ProgramNotExe(_) => "program-not-exe",
            Self::CommandAlreadyRunning(_) => "already-running",
            Self::CommandTimedOut(_) => "timed-out",
            Self::CommandFailed(_) => "command-failed",
            Self::OpenNotSupported => "open-not-supported",
            Self::OpenFailed(_) => "open-failed",
            Self::FolderNotAbsolute
            | Self::FolderNotFound
            | Self::NotADirectory
            | Self::FolderNotRegistered
            | Self::ProjectFolderMissing(_) => "project-folder-refused",
            _ => "refused",
        }
    }
}

/// The refusal of a widget request, as the webview receives it: the
/// [`AppError::widget_code`] of the error and its `Display` text as `reason`.
#[cfg_attr(not(debug_assertions), allow(dead_code))]
#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct WidgetRefusal {
    /// Short, stable code a widget can react to.
    pub code: &'static str,
    /// Message readable by the widget author.
    pub reason: String,
}

impl From<AppError> for WidgetRefusal {
    /// Builds the refusal of `error`, with its code and its message.
    fn from(error: AppError) -> Self {
        Self {
            code: error.widget_code(),
            reason: error.to_string(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_as_its_message() {
        let json = serde_json::to_string(&AppError::UnknownPty(7)).unwrap();
        assert_eq!(json, "\"no session with id 7\"");
    }

    #[test]
    fn claude_not_found_lists_every_location_tried() {
        assert_eq!(
            AppError::ClaudeNotFound(vec![]).to_string(),
            "claude was not found: looked on the PATH"
        );
        let locations = vec![PathBuf::from("first"), PathBuf::from("second")];
        assert_eq!(
            AppError::ClaudeNotFound(locations).to_string(),
            "claude was not found: looked on the PATH, then in first, second"
        );
    }

    #[test]
    fn invalid_tab_id_says_where_ids_start() {
        assert_eq!(
            AppError::InvalidTabId.to_string(),
            "the tab id must be at least 1"
        );
    }

    #[test]
    fn spawn_cancelled_says_the_page_reloaded() {
        assert_eq!(
            AppError::SpawnCancelled.to_string(),
            "the session was stopped because the page reloaded while it was starting"
        );
    }

    #[test]
    fn recording_errors_say_what_was_refused() {
        assert_eq!(
            AppError::InvalidRecordingName.to_string(),
            "not a recording name"
        );
        assert_eq!(
            AppError::UnknownRecording.to_string(),
            "no recording with this name"
        );
        assert_eq!(
            AppError::NoRecording(3).to_string(),
            "session 3 is not being recorded"
        );
        assert_eq!(
            AppError::Recording("denied".into()).to_string(),
            "recording error: denied"
        );
        assert_eq!(
            AppError::RecordingTooLarge {
                size: 70,
                limit: 64
            }
            .to_string(),
            "recording of 70 bytes exceeds the 64-byte limit"
        );
    }

    #[test]
    fn project_errors_say_what_was_refused() {
        assert_eq!(
            AppError::UnknownProject(4).to_string(),
            "no project with id 4"
        );
        assert_eq!(AppError::UnknownTab(5).to_string(), "no tab with id 5");
        assert_eq!(
            AppError::FolderNotRegistered.to_string(),
            "the folder is not in the project list"
        );
        assert_eq!(
            AppError::ProjectFolderMissing("alpha".into()).to_string(),
            "the folder of project alpha no longer exists: choose its new location"
        );
        assert_eq!(
            AppError::FolderTaken("beta".into()).to_string(),
            "the folder is already the folder of project beta"
        );
        assert_eq!(
            AppError::UnknownMarker("plaid".into()).to_string(),
            "no marker color or icon named plaid"
        );
        assert_eq!(
            AppError::InvalidTabTitle.to_string(),
            "the tab title must be at most 256 characters, without control characters"
        );
    }

    #[test]
    fn widget_request_errors_say_what_was_refused() {
        for (error, message) in [
            (
                AppError::NoProjectToRun,
                "a command runs in the folder of the shown project, and this widget has none",
            ),
            (
                AppError::ProgramNotFound("git".into()),
                "the program \"git\" is not on the PATH",
            ),
            (
                AppError::BatchProgramRefused("npm".into()),
                "the program \"npm\" is a .cmd or .bat file, which Cloître does not run",
            ),
            (
                AppError::ProgramNotExe("npm".into()),
                "the program \"npm\" is not an .exe file, which Cloître does not run",
            ),
            (
                AppError::CommandAlreadyRunning("probe-a".into()),
                "the widget \"probe-a\" already waits for a command",
            ),
            (
                AppError::CommandTimedOut(std::time::Duration::from_secs(20)),
                "the command ran longer than 20s and was stopped",
            ),
            (
                AppError::CommandFailed("access denied".into()),
                "the command could not be run: access denied",
            ),
            (AppError::OpenNotSupported, "not supported on this platform"),
            (
                AppError::OpenFailed("access denied".into()),
                "the address could not be opened: access denied",
            ),
        ] {
            assert_eq!(error.to_string(), message);
        }
    }

    #[test]
    fn project_list_errors_say_why_nothing_was_saved() {
        assert_eq!(
            AppError::UnsupportedFolderPath.to_string(),
            "the folder path has characters the project list cannot store"
        );
        assert_eq!(
            AppError::ProjectsNotSaved("disk full".into()).to_string(),
            "the project list could not be saved: disk full"
        );
        assert_eq!(
            AppError::ProjectsReadOnly.to_string(),
            "the project list is read-only until the app restarts: its file could not be loaded nor copied aside"
        );
    }

    #[test]
    fn each_widget_refusal_has_its_code() {
        for (error, code) in [
            (AppError::UnknownWidget("x".into()), "unknown-widget"),
            (
                AppError::UndeclaredCommand("x".into()),
                "undeclared-command",
            ),
            (AppError::UndeclaredLink("x".into()), "undeclared-link"),
            (
                AppError::AddressOutsideLink("x".into()),
                "address-outside-link",
            ),
            (AppError::NoProjectToRun, "no-project"),
            (AppError::ProgramNotFound("git".into()), "program-not-found"),
            (
                AppError::BatchProgramRefused("npm".into()),
                "batch-program-refused",
            ),
            (AppError::ProgramNotExe("npm".into()), "program-not-exe"),
            (
                AppError::CommandAlreadyRunning("x".into()),
                "already-running",
            ),
            (
                AppError::CommandTimedOut(std::time::Duration::from_secs(20)),
                "timed-out",
            ),
            (AppError::CommandFailed("denied".into()), "command-failed"),
            (AppError::OpenNotSupported, "open-not-supported"),
            (AppError::OpenFailed("denied".into()), "open-failed"),
            (AppError::FolderNotAbsolute, "project-folder-refused"),
            (AppError::FolderNotFound, "project-folder-refused"),
            (AppError::NotADirectory, "project-folder-refused"),
            (AppError::FolderNotRegistered, "project-folder-refused"),
            (
                AppError::ProjectFolderMissing("alpha".into()),
                "project-folder-refused",
            ),
            (AppError::UnknownTab(1), "refused"),
        ] {
            assert_eq!(error.widget_code(), code, "{error:?}");
        }
    }

    #[test]
    fn widget_refusal_serializes_code_and_reason() {
        let json =
            serde_json::to_value(WidgetRefusal::from(AppError::ProgramNotFound("git".into())))
                .unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "code": "program-not-found",
                "reason": "the program \"git\" is not on the PATH",
            })
        );
    }
}
