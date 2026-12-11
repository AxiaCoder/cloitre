//! Recovery of a frozen widget: the choice of the renderer process to terminate.
//!
//! The choice is a pure function over a list of processes; listing the processes and terminating one is platform code.

#[cfg(windows)]
mod windows;

use crate::error::AppError;
use crate::widgets::Manifest;

/// What a browser process of the webview is, as far as recovery cares.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProcessKind {
    /// A renderer process: it runs the pages and frames listed with it.
    Renderer,
    /// Any other process of the webview: browser, GPU, utility...
    Other,
}

/// A process of the webview with the addresses of the frames it runs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessFrames {
    /// Process id.
    pub pid: u32,
    /// What the process is.
    pub kind: ProcessKind,
    /// Address of every frame the process runs; empty for a process other than a renderer.
    pub frame_urls: Vec<String>,
}

/// Returns the host every frame of widget `widget_id` is served under.
fn widget_host(widget_id: &str) -> String {
    format!("widget.{widget_id}.localhost")
}

/// Tells whether `address` parses as a URL whose host is exactly `host`.
fn has_host(address: &str, host: &str) -> bool {
    url::Url::parse(address).is_ok_and(|url| url.host_str() == Some(host))
}

/// Chooses the renderer process to terminate to recover widget `widget_id`,
/// among `processes`, and returns its id.
///
/// The chosen process is the only renderer whose frames are all served under
/// the widget's host, with at least one frame. A frame whose address does not
/// parse counts as another host.
///
/// # Errors
/// [`AppError::UnknownWidget`] when no manifest of `widgets` has this id;
/// [`AppError::SharedWidgetProcess`] when a renderer runs a frame of the
/// widget and a frame of another host; [`AppError::NoWidgetProcess`] when no
/// renderer runs the widget; [`AppError::AmbiguousWidgetProcess`] when several
/// do; [`AppError::WidgetProcessIsCloitre`] when the chosen process is
/// `current_pid`.
pub fn select_process(
    widgets: &[Manifest],
    widget_id: &str,
    processes: &[ProcessFrames],
    current_pid: u32,
) -> Result<u32, AppError> {
    if !widgets.iter().any(|widget| widget.id == widget_id) {
        return Err(AppError::UnknownWidget(widget_id.to_owned()));
    }
    let host = widget_host(widget_id);
    let mut candidates = Vec::new();
    for process in processes {
        if process.kind != ProcessKind::Renderer {
            continue;
        }
        let widget_frames = process
            .frame_urls
            .iter()
            .filter(|address| has_host(address, &host))
            .count();
        if widget_frames == 0 {
            continue;
        }
        if widget_frames < process.frame_urls.len() {
            return Err(AppError::SharedWidgetProcess(widget_id.to_owned()));
        }
        candidates.push(process.pid);
    }
    match candidates.as_slice() {
        [] => Err(AppError::NoWidgetProcess(widget_id.to_owned())),
        [pid] if *pid == current_pid => Err(AppError::WidgetProcessIsCloitre),
        [pid] => Ok(*pid),
        _ => Err(AppError::AmbiguousWidgetProcess(widget_id.to_owned())),
    }
}

/// Terminates the renderer process that runs widget `widget_id` alone in
/// `webview`, so that the widget can be loaded again in a new process.
///
/// Blocks until the webview has listed its processes, at most a few seconds:
/// never call it on the thread that runs the webview.
///
/// # Errors
/// Every refusal of [`select_process`]; [`AppError::WidgetRecoveryNotSupported`]
/// outside Windows; [`AppError::WidgetRecoveryFailed`] when the processes could
/// not be listed or the chosen one could not be terminated.
pub fn recover(webview: &tauri::Webview, widget_id: &str) -> Result<(), AppError> {
    let widgets = crate::widgets::known_widgets();
    if !widgets.iter().any(|widget| widget.id == widget_id) {
        return Err(AppError::UnknownWidget(widget_id.to_owned()));
    }
    #[cfg(windows)]
    {
        let listed = windows::Instant::now();
        let processes = windows::list_processes(webview)?;
        let pid = select_process(&widgets, widget_id, &processes, std::process::id())?;
        windows::terminate(pid, listed)
    }
    #[cfg(not(windows))]
    {
        let _ = webview;
        Err(AppError::WidgetRecoveryNotSupported)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CLOITRE_PID: u32 = 100;

    /// Returns the manifests of the two test widgets.
    fn widgets() -> Vec<Manifest> {
        crate::widgets::known_widgets()
    }

    /// Returns a renderer process `pid` running the frames at `urls`.
    fn renderer(pid: u32, urls: &[&str]) -> ProcessFrames {
        ProcessFrames {
            pid,
            kind: ProcessKind::Renderer,
            frame_urls: urls.iter().map(|&url| url.to_owned()).collect(),
        }
    }

    /// Returns the processes of a webview where each widget runs alone in its renderer.
    fn isolated() -> Vec<ProcessFrames> {
        vec![
            ProcessFrames {
                pid: 1,
                kind: ProcessKind::Other,
                frame_urls: Vec::new(),
            },
            renderer(2, &["http://tauri.localhost/"]),
            renderer(3, &["http://widget.probe-a.localhost/index.html"]),
            renderer(4, &["http://widget.probe-b.localhost/index.html"]),
        ]
    }

    #[test]
    fn the_only_renderer_of_the_widget_is_chosen() {
        let pid = select_process(&widgets(), "probe-a", &isolated(), CLOITRE_PID).unwrap();
        assert_eq!(pid, 3);
        let pid = select_process(&widgets(), "probe-b", &isolated(), CLOITRE_PID).unwrap();
        assert_eq!(pid, 4);
    }

    #[test]
    fn a_renderer_with_several_frames_of_the_widget_is_chosen() {
        let processes = [renderer(
            7,
            &[
                "http://widget.probe-a.localhost/index.html",
                "https://widget.probe-a.localhost/other.html",
            ],
        )];
        let pid = select_process(&widgets(), "probe-a", &processes, CLOITRE_PID).unwrap();
        assert_eq!(pid, 7);
    }

    #[test]
    fn a_renderer_that_also_runs_another_host_is_refused() {
        for other in [
            "http://tauri.localhost/",
            "http://widget.probe-b.localhost/index.html",
            "about:blank",
            "not a url",
        ] {
            let processes = [renderer(
                5,
                &["http://widget.probe-a.localhost/index.html", other],
            )];
            let refusal =
                select_process(&widgets(), "probe-a", &processes, CLOITRE_PID).unwrap_err();
            assert_eq!(
                refusal,
                AppError::SharedWidgetProcess("probe-a".to_owned()),
                "{other}"
            );
        }
    }

    #[test]
    fn a_shared_renderer_is_refused_even_beside_an_isolated_one() {
        let isolated = renderer(3, &["http://widget.probe-a.localhost/index.html"]);
        let shared = renderer(
            2,
            &[
                "http://tauri.localhost/",
                "http://widget.probe-a.localhost/index.html",
            ],
        );
        for processes in [
            [isolated.clone(), shared.clone()],
            [shared.clone(), isolated.clone()],
        ] {
            let refusal =
                select_process(&widgets(), "probe-a", &processes, CLOITRE_PID).unwrap_err();
            assert_eq!(refusal, AppError::SharedWidgetProcess("probe-a".to_owned()));
        }
    }

    #[test]
    fn a_renderer_of_the_app_page_alone_is_never_chosen() {
        let processes = [
            renderer(2, &["http://tauri.localhost/", "http://localhost:1420/"]),
            renderer(3, &["http://widget.probe-b.localhost/index.html"]),
        ];
        let refusal = select_process(&widgets(), "probe-a", &processes, CLOITRE_PID).unwrap_err();
        assert_eq!(refusal, AppError::NoWidgetProcess("probe-a".to_owned()));
    }

    #[test]
    fn no_renderer_of_the_widget_is_refused() {
        let processes = [
            renderer(2, &["http://tauri.localhost/"]),
            renderer(3, &[]),
            ProcessFrames {
                pid: 4,
                kind: ProcessKind::Other,
                frame_urls: vec!["http://widget.probe-a.localhost/index.html".to_owned()],
            },
            renderer(5, &["http://widget.probe-a.localhost.example/index.html"]),
        ];
        let refusal = select_process(&widgets(), "probe-a", &processes, CLOITRE_PID).unwrap_err();
        assert_eq!(refusal, AppError::NoWidgetProcess("probe-a".to_owned()));
    }

    #[test]
    fn several_renderers_of_the_widget_are_refused() {
        let processes = [
            renderer(3, &["http://widget.probe-a.localhost/index.html"]),
            renderer(6, &["http://widget.probe-a.localhost/index.html"]),
        ];
        let refusal = select_process(&widgets(), "probe-a", &processes, CLOITRE_PID).unwrap_err();
        assert_eq!(
            refusal,
            AppError::AmbiguousWidgetProcess("probe-a".to_owned())
        );
    }

    #[test]
    fn the_current_process_is_refused() {
        let processes = [renderer(
            CLOITRE_PID,
            &["http://widget.probe-a.localhost/index.html"],
        )];
        let refusal = select_process(&widgets(), "probe-a", &processes, CLOITRE_PID).unwrap_err();
        assert_eq!(refusal, AppError::WidgetProcessIsCloitre);
    }

    #[test]
    fn an_unknown_widget_is_refused() {
        let processes = [renderer(3, &["http://widget.other.localhost/index.html"])];
        let refusal = select_process(&widgets(), "other", &processes, CLOITRE_PID).unwrap_err();
        assert_eq!(refusal, AppError::UnknownWidget("other".to_owned()));
    }

    #[test]
    fn the_refusals_read_as_sentences() {
        assert_eq!(
            AppError::NoWidgetProcess("probe-a".to_owned()).to_string(),
            "no renderer process runs the widget \"probe-a\""
        );
        assert_eq!(
            AppError::WidgetRecoveryNotSupported.to_string(),
            "not supported on this platform"
        );
    }

    #[test]
    fn every_other_recovery_refusal_reads_as_a_sentence() {
        for (refusal, sentence) in [
            (
                AppError::UnknownWidget("probe-c".to_owned()),
                "no widget with id \"probe-c\"",
            ),
            (
                AppError::AmbiguousWidgetProcess("probe-a".to_owned()),
                "several renderer processes run the widget \"probe-a\"",
            ),
            (
                AppError::SharedWidgetProcess("probe-a".to_owned()),
                "the renderer process of the widget \"probe-a\" also runs another page",
            ),
            (
                AppError::WidgetProcessIsCloitre,
                "the renderer process of the widget is Cloître itself",
            ),
            (
                AppError::WidgetRecoveryFailed("access denied".to_owned()),
                "the widget could not be recovered: access denied",
            ),
        ] {
            assert_eq!(refusal.to_string(), sentence);
        }
    }

    #[test]
    fn every_build_compiles_the_recovery_and_its_command() {
        let lib = include_str!("lib.rs").replace("\r\n", "\n");
        assert!(lib.contains("\nmod widget_recovery;"));
        assert!(!lib.contains("#[cfg(debug_assertions)]\nmod widget_recovery;"));
        assert!(lib.contains("\n            commands::widget_recover,"));
        assert!(!lib.contains("#[cfg(debug_assertions)]\n            commands::widget_recover,"));
        let commands = include_str!("commands.rs").replace("\r\n", "\n");
        assert!(commands.contains("\n#[tauri::command(async)]\npub fn widget_recover("));
        assert!(!commands.contains(
            "#[cfg(debug_assertions)]\n#[tauri::command(async)]\npub fn widget_recover("
        ));
    }
}
