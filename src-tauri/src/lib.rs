mod browser;
mod clipboard;
mod commands;
mod dll_search;
mod error;
mod folder;
mod keep_awake;
mod launch;
mod projects;
mod pty;
mod recording;
mod session;
mod state;
mod widget_frame;
mod widget_recovery;
mod widget_requests;
mod widgets;

use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, DragDropEvent, Manager, RunEvent, Runtime, Window, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

use crate::commands::PickerGate;
use crate::projects::ProjectStore;
use crate::pty::PtyRegistry;
use crate::recording::RecordingRegistry;
use crate::session::{HookSettings, PendingSessions};

pub use crate::browser::run_browser_mode;
pub use crate::dll_search::restrict_dll_search;
pub use crate::session::{HOOK_ARG, run_hook};
pub use crate::state::{STATE_HOOK_ARG, run_state_hook};

/// Returns the question asked before closing the window while `running`
/// sessions still run, or `None` when none runs and the window closes at once.
fn close_prompt(running: usize) -> Option<String> {
    match running {
        0 => None,
        1 => Some("1 session running. Close anyway?".to_owned()),
        n => Some(format!("{n} sessions running. Close anyway?")),
    }
}

/// Handles a request to close `window`: when sessions still run, the close is
/// prevented through `api` and a native dialog asks for confirmation; the
/// window is destroyed if the user confirms.
///
/// The dialog does not block the calling thread.
fn confirm_close(window: &Window, api: &tauri::CloseRequestApi) {
    let running = window.state::<PtyRegistry>().running_count();
    let Some(prompt) = close_prompt(running) else {
        return;
    };
    api.prevent_close();
    let target = window.clone();
    window
        .dialog()
        .message(prompt)
        .title("Close Cloître")
        .kind(MessageDialogKind::Warning)
        .parent(window)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Close".to_owned(),
            "Cancel".to_owned(),
        ))
        .show(move |close| {
            if close {
                let _ = target.destroy();
            }
        });
}

/// Brings the main window of `app` to the front: shown, restored if minimized,
/// and focused. Does nothing when the window does not exist; a step that fails
/// does not prevent the next ones.
fn focus_main_window<R: Runtime>(app: &AppHandle<R>) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
}

/// Tells whether a page load `event` must stop every session: true when the
/// page starts loading, false when it has finished.
fn stops_sessions(event: PageLoadEvent) -> bool {
    event == PageLoadEvent::Started
}

/// Tells whether a window `event` must bring the main window to the front:
/// true when files are dropped on it, false for every other event, including
/// a drag that enters, moves over or leaves the window without dropping.
fn brings_window_forward(event: &WindowEvent) -> bool {
    matches!(event, WindowEvent::DragDrop(DragDropEvent::Drop { .. }))
}

/// Gives `config` the identity of this build: its [`session::IDENTIFIER`],
/// the app version after every window title, and in a development build
/// ` (dev)` after that.
fn apply_build_identity(config: &mut tauri::Config) {
    config.identifier = session::IDENTIFIER.to_owned();
    for window in &mut config.app.windows {
        window.title.push(' ');
        window.title.push_str(env!("CARGO_PKG_VERSION"));
        if cfg!(debug_assertions) {
            window.title.push_str(" (dev)");
        }
    }
}

/// Whether this build checks for updates: a release build only. A development
/// build does not register the updater plugin, so the webview's check fails
/// and nothing is ever asked of the update server.
const CHECKS_FOR_UPDATES: bool = !cfg!(debug_assertions);

/// Builds and runs the app until its last window closes, then stops every session.
///
/// Only one instance of a build runs: launched while another runs, the app brings that
/// instance's window to the front and exits without opening a window or
/// touching the app data folder.
///
/// Every session is also stopped when the page starts loading, so a reload of
/// the webview leaves no `claude` running that the new page cannot reach.
/// The project list is kept in `projects.json` of the app data folder. At
/// startup the `SessionStart` hook settings are written to `hooks.json` there,
/// and the session ids the hook left in its `sessions` folder are applied.
/// On Windows, the server that receives the state hook's messages starts
/// too, and emits each valid one to the webview as a `session-state` event.
/// Closing the window while sessions run asks for confirmation first.
/// In a development build, sessions are recorded in its `recordings` folder,
/// and their recordings closed whenever they are stopped; a release build
/// records nothing and registers no `recording_*` command but `recording_enabled`.
/// Only a release build registers the updater plugin (see [`CHECKS_FOR_UPDATES`]).
/// Every build registers the `widget` protocol that serves the widget frames.
/// Before anything else, DLLs loaded by bare name are limited to the
/// executable's folder and `System32` (see [`restrict_dll_search`]).
///
/// # Panics
/// When the DLL search cannot be restricted, or the Tauri runtime cannot start.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    restrict_dll_search().expect("restrict the DLL search to the app folder and System32");
    let mut context = tauri::generate_context!();
    apply_build_identity(context.config_mut());
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            focus_main_window(app);
        }))
        .plugin(tauri_plugin_dialog::init());
    if CHECKS_FOR_UPDATES {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }
    builder = widget_frame::register(builder);
    builder = builder.manage(widget_requests::RunningWidgets::default());
    builder
        .manage(PtyRegistry::default())
        .manage(PickerGate::default())
        .setup(|app| {
            let data = app.path().app_data_dir()?;
            let projects = ProjectStore::open(data.join("projects.json"));
            let pending = PendingSessions::new(session::sessions_dir(&data));
            pending.apply(&projects);
            let hook = std::env::current_exe()
                .ok()
                .and_then(|exe| session::write_hook_settings(&data, &exe));
            app.manage(projects);
            app.manage(pending);
            app.manage(HookSettings(hook));
            app.manage(RecordingRegistry::new(
                data.join("recordings"),
                cfg!(debug_assertions),
            ));
            state::start_server(app.handle());
            browser::start_server();
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                confirm_close(window, api);
            }
            if brings_window_forward(event) {
                focus_main_window(window.app_handle());
            }
        })
        .on_page_load(|webview, payload| {
            if stops_sessions(payload.event()) {
                webview.state::<PtyRegistry>().kill_all();
                if let Some(recordings) = webview.try_state::<RecordingRegistry>() {
                    recordings.finish_all();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::pty_spawn,
            commands::pty_write,
            commands::pty_resize,
            commands::pty_kill,
            commands::recording_enabled,
            #[cfg(debug_assertions)]
            commands::recording_mark,
            #[cfg(debug_assertions)]
            commands::recording_current,
            #[cfg(debug_assertions)]
            commands::recording_list,
            #[cfg(debug_assertions)]
            commands::recording_read,
            commands::project_list,
            commands::project_add,
            commands::project_relocate,
            commands::project_remove,
            commands::project_select,
            commands::project_set_marker,
            commands::tab_open,
            commands::tab_close,
            commands::tab_activate,
            commands::tab_set_title,
            commands::clipboard_file_paths,
            commands::keep_awake,
            commands::widget_request,
            commands::widget_recover,
            commands::widget_list,
        ])
        .build(context)
        .expect("error while building the app")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                app.state::<PtyRegistry>().kill_all();
                if let Some(recordings) = app.try_state::<RecordingRegistry>() {
                    recordings.finish_all();
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_identity_sets_the_identifier_versions_and_marks_development_titles() {
        let mut config: tauri::Config =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        apply_build_identity(&mut config);
        assert_eq!(config.identifier, session::IDENTIFIER);
        let version = env!("CARGO_PKG_VERSION");
        let expected = if cfg!(debug_assertions) {
            format!("Cloître {version} (dev)")
        } else {
            format!("Cloître {version}")
        };
        assert_eq!(config.app.windows[0].title, expected);
    }

    #[test]
    fn cargo_version_matches_package_json() {
        let package: serde_json::Value =
            serde_json::from_str(include_str!("../../package.json")).unwrap();
        assert_eq!(
            package["version"].as_str(),
            Some(env!("CARGO_PKG_VERSION")),
            "src-tauri/Cargo.toml and package.json disagree on the version: run `pnpm bump-version <X.Y.Z>`"
        );
    }

    #[test]
    fn release_please_manifest_matches_cargo_version() {
        let manifest: serde_json::Value =
            serde_json::from_str(include_str!("../../.release-please-manifest.json")).unwrap();
        assert_eq!(
            manifest["."].as_str(),
            Some(env!("CARGO_PKG_VERSION")),
            ".release-please-manifest.json disagrees with src-tauri/Cargo.toml on the version"
        );
    }

    #[test]
    fn release_please_bumps_the_cargo_manifest_and_this_crate_in_the_lockfile() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../../release-please-config.json")).unwrap();
        let extra_files: Vec<(&str, &str, &str)> = config["packages"]["."]["extra-files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|file| {
                (
                    file["type"].as_str().unwrap(),
                    file["path"].as_str().unwrap(),
                    file["jsonpath"].as_str().unwrap(),
                )
            })
            .collect();
        let lock_jsonpath = format!(
            "$.package[?(@.name.value=='{}')].version",
            env!("CARGO_PKG_NAME")
        );
        assert_eq!(
            extra_files,
            [
                ("toml", "src-tauri/Cargo.toml", "$.package.version"),
                ("toml", "src-tauri/Cargo.lock", lock_jsonpath.as_str()),
            ]
        );
    }

    #[test]
    fn tauri_config_takes_its_version_from_package_json() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(config["version"], "../package.json");
    }

    #[test]
    fn page_load_start_stops_sessions() {
        assert!(stops_sessions(PageLoadEvent::Started));
    }

    #[test]
    fn page_load_finish_keeps_sessions() {
        assert!(!stops_sessions(PageLoadEvent::Finished));
    }

    /// Gives the paths of one file dragged from the system file explorer.
    fn dropped_paths() -> Vec<std::path::PathBuf> {
        vec![std::path::PathBuf::from("C:\\work\\notes.txt")]
    }

    #[test]
    fn dropping_files_brings_the_window_forward() {
        let event = WindowEvent::DragDrop(tauri::DragDropEvent::Drop {
            paths: dropped_paths(),
            position: tauri::PhysicalPosition::new(120.0, 80.0),
        });
        assert!(brings_window_forward(&event));
    }

    #[test]
    fn a_drag_entering_the_window_does_not_bring_it_forward() {
        let event = WindowEvent::DragDrop(tauri::DragDropEvent::Enter {
            paths: dropped_paths(),
            position: tauri::PhysicalPosition::new(120.0, 80.0),
        });
        assert!(!brings_window_forward(&event));
    }

    #[test]
    fn a_drag_moving_over_the_window_does_not_bring_it_forward() {
        let event = WindowEvent::DragDrop(tauri::DragDropEvent::Over {
            position: tauri::PhysicalPosition::new(120.0, 80.0),
        });
        assert!(!brings_window_forward(&event));
    }

    #[test]
    fn a_drag_leaving_the_window_does_not_bring_it_forward() {
        let event = WindowEvent::DragDrop(tauri::DragDropEvent::Leave);
        assert!(!brings_window_forward(&event));
    }

    #[test]
    fn a_non_drag_event_does_not_bring_the_window_forward() {
        assert!(!brings_window_forward(&WindowEvent::Focused(true)));
    }

    #[test]
    fn closing_asks_only_while_sessions_run() {
        assert_eq!(close_prompt(0), None);
        assert_eq!(
            close_prompt(1).as_deref(),
            Some("1 session running. Close anyway?")
        );
        assert_eq!(
            close_prompt(3).as_deref(),
            Some("3 sessions running. Close anyway?")
        );
    }

    #[test]
    fn main_window_gets_exactly_the_closed_list_of_permissions() {
        let capability_files: Vec<String> =
            std::fs::read_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/capabilities"))
                .unwrap()
                .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
                .collect();
        assert_eq!(capability_files, ["default.json"]);

        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert!(config["app"]["security"].get("capabilities").is_none());

        let capability: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        let mut keys: Vec<&str> = capability
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "$schema",
                "description",
                "identifier",
                "permissions",
                "windows"
            ]
        );
        assert_eq!(capability["windows"], serde_json::json!(["main"]));
        let mut granted: Vec<&str> = capability["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|permission| permission.as_str().unwrap())
            .collect();
        granted.sort_unstable();
        let mut expected = vec![
            "allow-pty-spawn",
            "allow-pty-write",
            "allow-pty-resize",
            "allow-pty-kill",
            "allow-recording-enabled",
            "allow-recording-mark",
            "allow-recording-current",
            "allow-recording-list",
            "allow-recording-read",
            "allow-project-list",
            "allow-project-add",
            "allow-project-relocate",
            "allow-project-remove",
            "allow-project-select",
            "allow-project-set-marker",
            "allow-tab-open",
            "allow-tab-close",
            "allow-tab-activate",
            "allow-tab-set-title",
            "allow-clipboard-file-paths",
            "allow-keep-awake",
            "allow-widget-request",
            "allow-widget-recover",
            "allow-widget-list",
            "core:event:allow-listen",
            "core:event:allow-unlisten",
            "updater:allow-check",
            "updater:allow-download",
            "updater:allow-install",
        ];
        expected.sort_unstable();
        assert_eq!(granted, expected);
    }

    #[test]
    fn every_registered_command_is_declared_in_the_manifest_and_granted_to_the_main_window() {
        let source = include_str!("lib.rs");
        let start = source.find("generate_handler![").unwrap();
        let end = start + source[start..].find("])").unwrap();
        let registered: Vec<&str> = source[start..end]
            .split(|c: char| c == ',' || c.is_whitespace())
            .filter_map(|token| token.strip_prefix("commands::"))
            .collect();
        assert!(registered.contains(&"keep_awake"));
        let manifest = include_str!("../build.rs");
        let capability = include_str!("../capabilities/default.json");
        for command in registered {
            assert!(
                manifest.contains(&format!("\"{command}\"")),
                "{command} is missing from the app manifest of build.rs"
            );
            let permission = format!("\"allow-{}\"", command.replace('_', "-"));
            assert!(
                capability.contains(&permission),
                "{permission} is missing from the main window capability"
            );
        }
    }

    #[test]
    fn updates_come_signed_from_the_latest_published_release() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert!(config["bundle"].get("createUpdaterArtifacts").is_none());
        let release: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.release.conf.json")).unwrap();
        assert_eq!(
            release,
            serde_json::json!({ "bundle": { "createUpdaterArtifacts": true } })
        );
        assert!(include_str!("../../.github/workflows/release.yml")
            .contains("pnpm tauri build --bundles nsis --config src-tauri/tauri.release.conf.json"));
        let updater = &config["plugins"]["updater"];
        assert_eq!(
            updater["endpoints"],
            serde_json::json!([
                "https://github.com/AxiaCoder/cloitre/releases/latest/download/latest.json"
            ])
        );
        assert!(updater["pubkey"].as_str().is_some_and(|key| !key.is_empty()));
        assert!(updater.get("dangerousInsecureTransportProtocol").is_none());
    }

    /// The sources of `directive` in CSP `policy` (`csp` or `devCsp`) of
    /// `tauri.conf.json`, sorted.
    fn csp_sources(policy: &str, directive: &str) -> Vec<String> {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let mut sources: Vec<String> = config["app"]["security"][policy][directive]
            .as_str()
            .unwrap_or_else(|| panic!("{policy} has a {directive}"))
            .split_whitespace()
            .map(str::to_owned)
            .collect();
        sources.sort_unstable();
        sources
    }

    /// The Windows addresses of the widgets `ids`, `http://widget.<id>.localhost`,
    /// with `widget:` for their macOS addresses and `extra`, sorted.
    fn widget_sources(ids: &[String], extra: &[&str]) -> Vec<String> {
        let mut sources: Vec<String> = ids
            .iter()
            .map(|id| format!("http://widget.{id}.localhost"))
            .chain(std::iter::once("widget:".to_owned()))
            .chain(extra.iter().map(|source| (*source).to_owned()))
            .collect();
        sources.sort_unstable();
        sources
    }

    /// The ids of the widgets bundled with a release build.
    fn bundled_widget_ids() -> Vec<String> {
        widgets::BUNDLED_MANIFESTS
            .iter()
            .map(|source| {
                let manifest: serde_json::Value = serde_json::from_str(source).unwrap();
                manifest["id"].as_str().unwrap().to_owned()
            })
            .collect()
    }

    /// The ids of every known widget of a development build, test widgets included.
    fn known_widget_ids() -> Vec<String> {
        widgets::known_widgets()
            .into_iter()
            .map(|widget| widget.id)
            .collect()
    }

    #[test]
    fn release_csp_frames_the_bundled_widgets_and_dev_csp_the_test_widgets_too() {
        assert_eq!(bundled_widget_ids(), ["github", "github-inbox"]);
        assert_eq!(
            csp_sources("csp", "frame-src"),
            [
                "http://widget.github-inbox.localhost",
                "http://widget.github.localhost",
                "widget:"
            ]
        );
        assert_eq!(
            csp_sources("csp", "img-src"),
            [
                "'self'",
                "http://widget.github-inbox.localhost",
                "http://widget.github.localhost",
                "widget:"
            ]
        );
        assert_eq!(
            csp_sources("devCsp", "frame-src"),
            [
                "http://widget.github-inbox.localhost",
                "http://widget.github.localhost",
                "http://widget.probe-a.localhost",
                "http://widget.probe-b.localhost",
                "widget:"
            ]
        );
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let security = &config["app"]["security"];
        for policy in ["csp", "devCsp"] {
            assert!(security[policy].get("child-src").is_none(), "{policy}");
        }
    }

    #[test]
    fn csp_and_dev_csp_load_fonts_from_the_app_only_never_from_data_urls() {
        assert_eq!(csp_sources("csp", "font-src"), ["'self'"]);
        assert_eq!(csp_sources("devCsp", "font-src"), ["'self'"]);
    }

    #[test]
    fn release_csp_frames_exactly_the_hosts_of_the_bundled_widgets() {
        assert_eq!(
            csp_sources("csp", "frame-src"),
            widget_sources(&bundled_widget_ids(), &[])
        );
    }

    #[test]
    fn dev_csp_frames_exactly_the_hosts_of_the_known_widgets() {
        assert_eq!(
            csp_sources("devCsp", "frame-src"),
            widget_sources(&known_widget_ids(), &[])
        );
    }

    #[test]
    fn release_csp_loads_images_from_the_bundled_widgets_and_dev_csp_from_the_known_widgets() {
        assert_eq!(
            csp_sources("csp", "img-src"),
            widget_sources(&bundled_widget_ids(), &["'self'"])
        );
        assert_eq!(
            csp_sources("devCsp", "img-src"),
            widget_sources(&known_widget_ids(), &["'self'"])
        );
    }

    #[test]
    fn every_build_compiles_and_registers_the_widget_protocol() {
        let source = include_str!("lib.rs").replace("\r\n", "\n");
        assert!(source.contains("\nmod widget_frame;"));
        assert!(!source.contains("#[cfg(debug_assertions)]\nmod widget_frame;"));
        let call = concat!("widget_frame", "::register(builder);");
        assert!(source.contains(&format!("\n    builder = {call}\n")));
        assert!(!source.contains(&format!("#[cfg(debug_assertions)]\n    {{\n        builder = {call}")));
        assert_eq!(source.matches(call).count(), 1);
    }

    #[test]
    fn windows_build_ships_exactly_the_bundled_conpty_files() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.windows.conf.json")).unwrap();
        assert_eq!(
            config["bundle"]["resources"],
            serde_json::json!({
                "../vendor/conpty/conpty.dll": "conpty.dll",
                "../vendor/conpty/x64/OpenConsole.exe": "x64/OpenConsole.exe",
                "../vendor/conpty/LICENSE": "conpty-LICENSE.txt",
            })
        );
        for source in config["bundle"]["resources"].as_object().unwrap().keys() {
            let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(source);
            assert!(path.is_file(), "missing resource {source}");
        }

        let shared: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert!(shared["bundle"].get("resources").is_none());
    }
}
