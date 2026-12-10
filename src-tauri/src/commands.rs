use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{State, Window};
use tauri_plugin_dialog::DialogExt;

use crate::browser::browser_program;
use crate::error::AppError;
use crate::launch::{claude_command, resolve_claude};
use crate::projects::{ProjectList, ProjectStore, ProjectView, TabView};
use crate::pty::{PtyRegistry, lock, pty_size};
use crate::recording::{RecordingRegistry, SharedRecorder};
use crate::session::{HookSettings, LaunchMode, PendingSessions};

/// Returns the function every output chunk of a session goes through.
///
/// It is the single point where the raw bytes leave the Rust side: each chunk is
/// first given to `recorder`, when there is one, then sent as is to `channel`.
/// A send fails only once the webview is gone, so the failure is dropped.
fn output_sink(
    channel: Channel<InvokeResponseBody>,
    recorder: Option<SharedRecorder>,
) -> impl FnMut(&[u8]) + Send + 'static {
    move |bytes| {
        if let Some(recorder) = &recorder {
            lock(recorder).output(bytes);
        }
        let _ = channel.send(InvokeResponseBody::Raw(bytes.to_vec()));
    }
}

/// Starts `claude` for tab `tab_id` in its project's folder, in a
/// pseudo-terminal of `cols` x `rows`, with `CLOITRE_TAB_ID` set to `tab_id`.
///
/// `mode` [`LaunchMode::New`] gives the tab a new session id, saved before
/// `claude` starts with `--session-id`; [`LaunchMode::Resume`] first applies
/// the session ids the hook left, then starts `claude` with `--resume` and the
/// tab's session id. The hook settings file is passed with `--settings` when
/// it was written. Raw output bytes are sent to `on_output`; the exit code is
/// sent once to `on_exit`. In a development build the session is recorded to
/// a new file of the recordings folder, unless that file cannot be created.
/// Returns the session id.
///
/// # Errors
/// A zero size; a zero or unknown tab id; a project folder that no longer
/// exists or no longer resolves to the project; for a new session, a
/// read-only project list or a failed save; `claude` found neither on the
/// `PATH` nor at its install locations; a pseudo-terminal failure; a page
/// reload at any point after the command is received.
#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
pub fn pty_spawn(
    registry: State<'_, PtyRegistry>,
    recordings: State<'_, RecordingRegistry>,
    projects: State<'_, ProjectStore>,
    pending: State<'_, PendingSessions>,
    hook: State<'_, HookSettings>,
    tab_id: u32,
    mode: LaunchMode,
    cols: u16,
    rows: u16,
    on_output: Channel<InvokeResponseBody>,
    on_exit: Channel<u32>,
) -> Result<u32, AppError> {
    let epoch = registry.epoch();
    let size = pty_size(cols, rows)?;
    let tab = crate::launch::tab_id(tab_id)?;
    match mode {
        LaunchMode::Resume => pending.apply(&projects),
        LaunchMode::New => pending.discard(tab.get()),
    }
    let (folder, session) = projects.launch(tab.get(), mode)?;
    let command = claude_command(
        &resolve_claude()?,
        &folder,
        tab,
        mode,
        &session,
        hook.0.as_deref(),
        browser_program().as_deref(),
    );
    let recording = recordings.create(cols, rows);
    let recorder = recording.as_ref().map(|new| Arc::clone(&new.recorder));
    let spawned = registry.spawn(
        epoch,
        command,
        size,
        output_sink(on_output, recorder),
        move |code| {
            let _ = on_exit.send(code);
        },
    );
    match (spawned, recording) {
        (Ok(id), Some(recording)) => {
            recordings.attach(id, recording);
            Ok(id)
        }
        (Err(error), Some(recording)) => {
            recordings.discard(&recording);
            Err(error)
        }
        (spawned, None) => spawned,
    }
}

/// Writes `data`, encoded as UTF-8, to the input of session `id`.
///
/// # Errors
/// An unknown id, or a failed write.
#[tauri::command(async)]
pub fn pty_write(registry: State<'_, PtyRegistry>, id: u32, data: String) -> Result<(), AppError> {
    registry.write(id, data.as_bytes())
}

/// Records the new size `cols` x `rows` of session `id`, then resizes it.
///
/// # Errors
/// An unknown id, a zero size, or a failed resize.
#[tauri::command(async)]
pub fn pty_resize(
    registry: State<'_, PtyRegistry>,
    recordings: State<'_, RecordingRegistry>,
    id: u32,
    cols: u16,
    rows: u16,
) -> Result<(), AppError> {
    resize_and_record(&registry, &recordings, id, cols, rows)
}

/// Records the size `cols` x `rows` in `recordings`, then resizes session `id`
/// of `registry` to it.
///
/// The size is recorded first, and stays recorded when the resize fails.
///
/// # Errors
/// An unknown id, a zero size, or a failed resize.
fn resize_and_record(
    registry: &PtyRegistry,
    recordings: &RecordingRegistry,
    id: u32,
    cols: u16,
    rows: u16,
) -> Result<(), AppError> {
    let size = pty_size(cols, rows)?;
    recordings.resize(id, cols, rows);
    registry.resize(id, size)
}

/// Stops session `id`, releases it and closes its recording.
///
/// # Errors
/// An unknown id.
#[tauri::command(async)]
pub fn pty_kill(
    registry: State<'_, PtyRegistry>,
    recordings: State<'_, RecordingRegistry>,
    id: u32,
) -> Result<(), AppError> {
    let killed = registry.kill(id);
    recordings.finish(id);
    killed
}

/// Tells whether this build records sessions: true in a development build only.
/// Registered in every build.
#[tauri::command]
pub fn recording_enabled(recordings: State<'_, RecordingRegistry>) -> bool {
    recordings.enabled()
}

/// Writes a marker in the recording of session `id`, flushed to disk at once.
///
/// # Errors
/// Session `id` has no recording, or its recording stopped.
#[cfg(debug_assertions)]
#[tauri::command(async)]
pub fn recording_mark(recordings: State<'_, RecordingRegistry>, id: u32) -> Result<(), AppError> {
    recordings.mark(id)
}

/// Carries out a request of widget `widget_id`, checked against the manifests
/// of the known widgets: `run` runs the command line its manifest declares
/// under `id`, in the registered project folder `project_path`, and returns its
/// outcome; `open` opens the parsed address `url` under the link `id` in the
/// default browser and returns `None`. `url` is ignored for `run`,
/// `project_path` for `open`.
///
/// # Errors
/// The refusals of [`crate::widgets::check_request`];
/// [`AppError::NoProjectToRun`] when `project_path` is missing or empty; the
/// errors of [`ProjectStore::project_folder`]; a command of the same widget
/// still running; the errors of [`crate::widget_requests::run_declared`] and
/// [`crate::widget_requests::open_address`].
#[cfg(debug_assertions)]
#[tauri::command(async)]
pub fn widget_request(
    projects: State<'_, ProjectStore>,
    running: State<'_, crate::widget_requests::RunningWidgets>,
    widget_id: String,
    kind: crate::widgets::RequestKind,
    id: String,
    url: Option<String>,
    project_path: Option<String>,
) -> Result<Option<crate::widget_requests::RunOutput>, AppError> {
    let approved = crate::widgets::check_request(
        &crate::widgets::known_widgets(),
        &widget_id,
        kind,
        &id,
        url.as_deref(),
    )?;
    match approved {
        crate::widgets::Approved::Run(line) => {
            let raw = project_path
                .filter(|path| !path.is_empty())
                .ok_or(AppError::NoProjectToRun)?;
            let folder = projects.project_folder(&raw)?;
            let _claim = running.claim(&widget_id)?;
            crate::widget_requests::run_declared(&line, &folder).map(Some)
        }
        crate::widgets::Approved::Open(address) => {
            crate::widget_requests::open_address(&address).map(|()| None)
        }
    }
}

/// Lists the known widgets in the order of their embedded manifests: each one
/// ready with its id, name and scope, or refused with a readable name and the
/// reason its manifest is refused.
#[cfg(debug_assertions)]
#[tauri::command]
pub fn widget_list() -> Vec<crate::widgets::WidgetEntry> {
    crate::widgets::embedded_widget_list()
}

/// Terminates the renderer process that runs widget `widget_id` alone, so that
/// the webview can load the widget again in a new process.
///
/// # Errors
/// An unknown widget id; no renderer process, several, one that also runs
/// another page, or Cloître's own process; a platform other than Windows; the
/// processes could not be listed or the chosen one could not be terminated.
#[cfg(debug_assertions)]
#[tauri::command(async)]
pub fn widget_recover(webview: tauri::Webview, widget_id: String) -> Result<(), AppError> {
    crate::widget_recovery::recover(&webview, &widget_id)
}

/// Returns the file name of the recording of session `id`, or `None` when the
/// session is not being recorded.
#[cfg(debug_assertions)]
#[tauri::command(async)]
pub fn recording_current(recordings: State<'_, RecordingRegistry>, id: u32) -> Option<String> {
    recordings.current(id)
}

/// Lists the recording files with their size in bytes, newest first.
///
/// # Errors
/// The recordings folder exists but cannot be read.
#[cfg(debug_assertions)]
#[tauri::command(async)]
pub fn recording_list(
    recordings: State<'_, RecordingRegistry>,
) -> Result<Vec<crate::recording::RecordingInfo>, AppError> {
    recordings.list()
}

/// Returns the raw bytes of recording `name`, as an `ArrayBuffer` in the webview.
///
/// # Errors
/// A name the app does not create (separators and `..` included); no such
/// file in the recordings folder; a failed read.
#[cfg(debug_assertions)]
#[tauri::command(async)]
pub fn recording_read(
    recordings: State<'_, RecordingRegistry>,
    name: String,
) -> Result<tauri::ipc::Response, AppError> {
    recordings.read(&name).map(tauri::ipc::Response::new)
}

/// Lists the projects, each with whether its folder still exists, and the
/// warning left when the project file could not be loaded.
#[tauri::command(async)]
pub fn project_list(projects: State<'_, ProjectStore>) -> ProjectList {
    projects.list()
}

/// Lets at most one folder picker be open at a time, across every window.
#[derive(Default)]
pub struct PickerGate(AtomicBool);

/// Proof that the folder picker is open; dropping it lets the next one open.
struct PickerOpen<'a>(&'a AtomicBool);

impl PickerGate {
    /// Claims the picker: `None` when one is already open.
    fn try_open(&self) -> Option<PickerOpen<'_>> {
        self.0
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| PickerOpen(&self.0))
    }
}

impl Drop for PickerOpen<'_> {
    /// Releases the picker.
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// Opens the folder picker over `window` and returns the chosen path, or
/// `None` when the user cancels or when `gate` says a picker is already open,
/// in which case no second picker opens.
///
/// Blocks until the picker closes, so it must not run on the main thread.
fn pick_folder(window: &Window, gate: &PickerGate) -> Option<PathBuf> {
    let _open = gate.try_open()?;
    window
        .dialog()
        .file()
        .set_parent(window)
        .blocking_pick_folder()
        .and_then(|picked| picked.into_path().ok())
}

/// Lets the user pick a folder and adds it as a project.
///
/// Returns the project, the existing one when that folder is already a
/// project, or `None` when the user cancels or a folder picker is already open.
///
/// # Errors
/// A picked folder that cannot be resolved or stored; a read-only project
/// list; a failed save.
#[tauri::command(async)]
pub fn project_add(
    window: Window,
    projects: State<'_, ProjectStore>,
    picker: State<'_, PickerGate>,
) -> Result<Option<ProjectView>, AppError> {
    pick_folder(&window, &picker)
        .map(|folder| projects.add(&folder))
        .transpose()
}

/// Lets the user pick a new folder for project `id`.
///
/// Returns the updated project, or `None` when the user cancels or a folder
/// picker is already open.
///
/// # Errors
/// An unknown id; a picked folder that cannot be resolved or stored, or that
/// is already another project's; a read-only project list; a failed save.
#[tauri::command(async)]
pub fn project_relocate(
    window: Window,
    projects: State<'_, ProjectStore>,
    picker: State<'_, PickerGate>,
    id: u32,
) -> Result<Option<ProjectView>, AppError> {
    if !projects.list().projects.iter().any(|p| p.id == id) {
        return Err(AppError::UnknownProject(id));
    }
    pick_folder(&window, &picker)
        .map(|folder| projects.relocate(id, &folder))
        .transpose()
}

/// Opens a new tab in project `project_id`, with a new session id kept by Rust.
///
/// # Errors
/// An unknown project id; a read-only project list; a failed save.
#[tauri::command(async)]
pub fn tab_open(projects: State<'_, ProjectStore>, project_id: u32) -> Result<TabView, AppError> {
    projects.open_tab(project_id)
}

/// Closes tab `tab_id`: it is removed from its project, with the session id
/// the hook left for it. A running session of that tab is not stopped.
///
/// # Errors
/// An unknown tab id; a read-only project list; a failed save.
#[tauri::command(async)]
pub fn tab_close(
    projects: State<'_, ProjectStore>,
    pending: State<'_, PendingSessions>,
    tab_id: u32,
) -> Result<(), AppError> {
    projects.close_tab(tab_id)?;
    pending.discard(tab_id);
    Ok(())
}

/// Removes project `id` from the list, with its tabs. Its folder is not touched.
///
/// # Errors
/// An unknown id; a read-only project list; a failed save.
#[tauri::command(async)]
pub fn project_remove(projects: State<'_, ProjectStore>, id: u32) -> Result<(), AppError> {
    projects.remove(id)
}

/// Remembers project `id` as the selected one, for the next run.
///
/// # Errors
/// An unknown id; a failed save. A read-only project list is not an error:
/// the selection is then kept until the app closes.
#[tauri::command(async)]
pub fn project_select(projects: State<'_, ProjectStore>, id: u32) -> Result<(), AppError> {
    projects.select(id)
}

/// Gives project `id` the marker color `color`, `None` for no color, and the
/// marker icon `icon`, `None` for the initials, and returns the updated
/// project. The two choices are independent.
///
/// # Errors
/// A color or icon the marker catalog lacks; an unknown id; a read-only
/// project list; a failed save.
#[tauri::command(async)]
pub fn project_set_marker(
    projects: State<'_, ProjectStore>,
    id: u32,
    color: Option<String>,
    icon: Option<String>,
) -> Result<ProjectView, AppError> {
    projects.set_marker(id, color.as_deref(), icon.as_deref())
}

/// Remembers tab `tab_id` as the active tab of its project, for the next run.
///
/// # Errors
/// An unknown tab id; a failed save. A read-only project list is not an
/// error: the active tab is then kept until the app closes.
#[tauri::command(async)]
pub fn tab_activate(projects: State<'_, ProjectStore>, tab_id: u32) -> Result<(), AppError> {
    projects.activate_tab(tab_id)
}

/// Makes `title` the title of tab `tab_id`, for the next run; `None` or an
/// empty title clears it. Saves nothing when the tab already has that title.
///
/// # Errors
/// A title longer than 256 characters or holding a control character; an
/// unknown tab id; a read-only project list; a failed save.
#[tauri::command(async)]
pub fn tab_set_title(
    projects: State<'_, ProjectStore>,
    tab_id: u32,
    title: Option<String>,
) -> Result<(), AppError> {
    projects.set_tab_title(tab_id, title.as_deref())
}

/// Returns the full paths of the files copied to the system clipboard, in its
/// order, or an empty list when it holds no file list (see
/// [`crate::clipboard::file_paths`]). Always empty outside Windows.
#[tauri::command(async)]
pub fn clipboard_file_paths() -> Vec<String> {
    crate::clipboard::file_paths()
}

/// Keeps the system from sleeping (`on`) or lets it sleep again (see
/// [`crate::keep_awake::set`]). The screen may still turn off. Does nothing
/// outside Windows.
#[tauri::command(async)]
pub fn keep_awake(on: bool) {
    crate::keep_awake::set(on);
}

#[cfg(test)]
mod tests {
    use std::io::{self, Write};
    use std::sync::Mutex;

    use super::*;
    use crate::recording::{KIND_RESIZE, NewRecording, Recorder};

    /// A sink whose bytes stay readable through a clone of it.
    #[derive(Clone, Default)]
    struct SharedSink(Arc<Mutex<Vec<u8>>>);

    impl Write for SharedSink {
        /// Appends every byte.
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            lock(&self.0).extend_from_slice(buf);
            Ok(buf.len())
        }

        /// Does nothing.
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn picker_gate_refuses_a_second_picker_until_the_first_closes() {
        let gate = PickerGate::default();
        let first = gate.try_open();
        assert!(first.is_some());
        assert!(gate.try_open().is_none());
        drop(first);
        assert!(gate.try_open().is_some());
    }

    #[test]
    fn picker_gate_lets_one_of_many_concurrent_requests_through() {
        let gate = PickerGate::default();
        let barrier = std::sync::Barrier::new(8);
        let opened = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..8)
                .map(|_| {
                    scope.spawn(|| {
                        barrier.wait();
                        let open = gate.try_open();
                        let claimed = open.is_some();
                        barrier.wait();
                        claimed
                    })
                })
                .collect();
            handles
                .into_iter()
                .map(|handle| handle.join().unwrap())
                .filter(|&claimed| claimed)
                .count()
        });
        assert_eq!(opened, 1);
    }

    #[test]
    fn picker_gate_reopens_after_the_holder_panics() {
        let gate = PickerGate::default();
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _open = gate.try_open().expect("the first picker opens");
            panic!("the picker failed");
        }));
        assert!(outcome.is_err());
        assert!(gate.try_open().is_some());
    }

    #[test]
    fn picker_gate_reopens_after_each_close() {
        let gate = PickerGate::default();
        for _ in 0..3 {
            let open = gate.try_open();
            assert!(open.is_some());
            assert!(gate.try_open().is_none());
        }
    }

    #[test]
    fn output_sink_records_each_chunk_before_sending_it() {
        let file = SharedSink::default();
        let recorder: SharedRecorder =
            Arc::new(Mutex::new(Recorder::new(Box::new(file.clone()), 80, 24)));
        let seen_at_send = Arc::new(Mutex::new(Vec::new()));
        let channel = {
            let recorder = Arc::clone(&recorder);
            let file = file.clone();
            let seen_at_send = Arc::clone(&seen_at_send);
            Channel::new(move |body| {
                lock(&recorder).mark();
                let recorded = lock(&file.0).clone();
                if let InvokeResponseBody::Raw(sent) = body {
                    lock(&seen_at_send).push((sent, recorded));
                }
                Ok(())
            })
        };
        let mut sink = output_sink(channel, Some(Arc::clone(&recorder)));
        sink(b"chunk");

        let seen = lock(&seen_at_send);
        assert_eq!(seen.len(), 1);
        let (sent, recorded) = &seen[0];
        assert_eq!(sent, b"chunk");
        assert!(
            recorded.windows(5).any(|window| window == b"chunk"),
            "the chunk was sent before it was recorded"
        );
    }

    #[test]
    fn output_sink_without_recorder_still_sends() {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let channel = {
            let sent = Arc::clone(&sent);
            Channel::new(move |body| {
                if let InvokeResponseBody::Raw(bytes) = body {
                    lock(&sent).push(bytes);
                }
                Ok(())
            })
        };
        let mut sink = output_sink(channel, None);
        sink(b"a");
        sink(b"b");
        assert_eq!(*lock(&sent), vec![b"a".to_vec(), b"b".to_vec()]);
    }

    #[test]
    fn resize_is_recorded_even_when_the_pty_refuses_it() {
        let file = SharedSink::default();
        let recordings = RecordingRegistry::new(std::env::temp_dir(), true);
        recordings.attach(
            7,
            NewRecording {
                name: "unused.rec".to_owned(),
                recorder: Arc::new(Mutex::new(Recorder::new(Box::new(file.clone()), 80, 24))),
            },
        );

        let resized = resize_and_record(&PtyRegistry::default(), &recordings, 7, 100, 30);
        recordings.finish(7);

        assert!(resized.is_err());
        let written = lock(&file.0).clone();
        let last = &written[written.len() - 13 - 4..];
        assert_eq!(last[8], KIND_RESIZE);
        assert_eq!(&last[13..], &[100, 0, 30, 0]);
    }
}
