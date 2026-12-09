//! WebView2 side of widget recovery: listing the webview's processes with their
//! frames, and terminating one.

use std::sync::mpsc::{self, Sender};
use std::time::Duration;

use webview2_com::GetProcessExtendedInfosCompletedHandler;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    COREWEBVIEW2_PROCESS_KIND, COREWEBVIEW2_PROCESS_KIND_RENDERER, ICoreWebView2_2,
    ICoreWebView2Controller, ICoreWebView2Environment13,
    ICoreWebView2ProcessExtendedInfoCollection,
};
use webview2_com::take_pwstr;
use windows_core::{BOOL, Interface, PWSTR};
use windows_sys::Win32::Foundation::CloseHandle;
use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_TERMINATE, TerminateProcess};

use super::{ProcessFrames, ProcessKind};
use crate::error::AppError;

/// How long the webview has to list its processes.
const LISTING_TIMEOUT: Duration = Duration::from_secs(5);

/// Exit code given to a terminated renderer process.
const TERMINATED_EXIT_CODE: u32 = 1;

/// The processes of the webview, or the reason they could not be listed.
type Listing = Result<Vec<ProcessFrames>, String>;

/// Lists the processes of `webview`'s WebView2 environment with the address
/// of every frame each one runs.
///
/// The request is made on the webview's thread and answered there; this
/// function waits for the answer for at most [`LISTING_TIMEOUT`], so it must
/// not run on the webview's thread.
///
/// # Errors
/// [`AppError::WidgetRecoveryFailed`] when the webview is gone, WebView2
/// refuses the request, or no answer comes in time.
pub fn list_processes(webview: &tauri::Webview) -> Result<Vec<ProcessFrames>, AppError> {
    let (sender, receiver) = mpsc::channel::<Listing>();
    webview
        .with_webview(move |platform| {
            if let Err(error) = request_listing(&platform.controller(), sender.clone()) {
                let _ = sender.send(Err(error.to_string()));
            }
        })
        .map_err(|error| AppError::WidgetRecoveryFailed(error.to_string()))?;
    receiver
        .recv_timeout(LISTING_TIMEOUT)
        .map_err(|_| {
            AppError::WidgetRecoveryFailed("the webview did not list its processes".into())
        })?
        .map_err(AppError::WidgetRecoveryFailed)
}

/// Asks the environment of `controller` for its processes; the handler sends
/// the listing to `sender` once WebView2 answers. Runs on the webview's thread.
///
/// # Errors
/// WebView2 refused one of the calls, the request included.
fn request_listing(
    controller: &ICoreWebView2Controller,
    sender: Sender<Listing>,
) -> windows_core::Result<()> {
    let handler =
        GetProcessExtendedInfosCompletedHandler::create(Box::new(move |outcome, collection| {
            let listing = outcome.and_then(|()| read_listing(collection.as_ref()));
            let _ = sender.send(listing.map_err(|error| error.to_string()));
            Ok(())
        }));
    // SAFETY: called on the webview's thread, which owns `controller`; every
    // interface is a COM pointer returned by WebView2 and kept alive by its Drop.
    unsafe {
        controller
            .CoreWebView2()?
            .cast::<ICoreWebView2_2>()?
            .Environment()?
            .cast::<ICoreWebView2Environment13>()?
            .GetProcessExtendedInfos(&handler)
    }
}

/// Reads every process of `collection` with the addresses of its frames; no
/// collection reads as no process.
///
/// # Errors
/// WebView2 refused to give a property.
fn read_listing(
    collection: Option<&ICoreWebView2ProcessExtendedInfoCollection>,
) -> windows_core::Result<Vec<ProcessFrames>> {
    let Some(collection) = collection else {
        return Ok(Vec::new());
    };
    let mut processes = Vec::new();
    // SAFETY: every out pointer is a live local of the expected type; strings
    // WebView2 allocates are freed by `take_pwstr`. A frame collection stays
    // bound while its iterator is used: the iterator does not keep it alive,
    // and reading it after the collection is released crashes the app.
    unsafe {
        let mut count = 0u32;
        collection.Count(&mut count)?;
        for index in 0..count {
            let entry = collection.GetValueAtIndex(index)?;
            let info = entry.ProcessInfo()?;
            let mut pid = 0i32;
            info.ProcessId(&mut pid)?;
            let mut kind = COREWEBVIEW2_PROCESS_KIND::default();
            info.Kind(&mut kind)?;
            let mut frame_urls = Vec::new();
            let frame_infos = entry.AssociatedFrameInfos()?;
            let frames = frame_infos.GetIterator()?;
            let mut has_current = BOOL::default();
            frames.HasCurrent(&mut has_current)?;
            while has_current.as_bool() {
                let mut source = PWSTR::null();
                frames.GetCurrent()?.Source(&mut source)?;
                frame_urls.push(take_pwstr(source));
                frames.MoveNext(&mut has_current)?;
            }
            processes.push(ProcessFrames {
                pid: u32::try_from(pid).unwrap_or(0),
                kind: process_kind(kind),
                frame_urls,
            });
        }
    }
    Ok(processes)
}

/// Maps a WebView2 process kind to the kinds recovery tells apart.
fn process_kind(kind: COREWEBVIEW2_PROCESS_KIND) -> ProcessKind {
    if kind == COREWEBVIEW2_PROCESS_KIND_RENDERER {
        ProcessKind::Renderer
    } else {
        ProcessKind::Other
    }
}

/// Terminates process `pid`.
///
/// # Errors
/// [`AppError::WidgetRecoveryFailed`] when the process cannot be opened for
/// termination or refuses to be terminated.
pub fn terminate(pid: u32) -> Result<(), AppError> {
    // SAFETY: OpenProcess takes plain values; a null handle is checked below.
    let process = unsafe { OpenProcess(PROCESS_TERMINATE, 0, pid) };
    if process.is_null() {
        return Err(AppError::WidgetRecoveryFailed(format!(
            "process {pid} could not be opened: {}",
            std::io::Error::last_os_error()
        )));
    }
    // SAFETY: `process` is a handle this function opened and closes once, just after.
    let terminated = unsafe { TerminateProcess(process, TERMINATED_EXIT_CODE) } != 0;
    let error = std::io::Error::last_os_error();
    // SAFETY: `process` is open and not used after this call.
    unsafe { CloseHandle(process) };
    if terminated {
        Ok(())
    } else {
        Err(AppError::WidgetRecoveryFailed(format!(
            "process {pid} could not be terminated: {error}"
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PROCESS_KIND_BROWSER, COREWEBVIEW2_PROCESS_KIND_GPU,
    };

    #[test]
    fn only_the_renderer_kind_is_a_renderer() {
        assert_eq!(
            process_kind(COREWEBVIEW2_PROCESS_KIND_RENDERER),
            ProcessKind::Renderer
        );
        for kind in [
            COREWEBVIEW2_PROCESS_KIND_BROWSER,
            COREWEBVIEW2_PROCESS_KIND_GPU,
        ] {
            assert_eq!(process_kind(kind), ProcessKind::Other);
        }
    }

    #[test]
    fn no_collection_lists_no_process() {
        assert_eq!(read_listing(None).unwrap(), Vec::new());
    }

    #[test]
    fn the_frame_iterator_is_taken_from_a_bound_collection() {
        let source = include_str!("windows.rs").replace("\r\n", "\n");
        let start = source
            .find(concat!("fn read_", "listing("))
            .expect("read_listing is in the source");
        let length = source[start..]
            .find("\n}\n")
            .expect("read_listing has a closing brace");
        let body = &source[start..start + length];
        for temporary in [
            concat!(")?", ".GetIterator()"),
            concat!(")", ".GetIterator()"),
        ] {
            assert!(
                !body.contains(temporary),
                "GetIterator is called on a temporary collection in read_listing"
            );
        }
    }

    #[test]
    fn a_process_that_does_not_exist_cannot_be_terminated() {
        let refusal = terminate(u32::MAX - 3).unwrap_err();
        assert!(matches!(refusal, AppError::WidgetRecoveryFailed(_)));
    }
}
