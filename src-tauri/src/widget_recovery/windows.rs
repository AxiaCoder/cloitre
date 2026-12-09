//! WebView2 side of widget recovery: listing the webview's processes with their
//! frames, and terminating one.

use std::sync::mpsc::{self, Sender};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use webview2_com::GetProcessExtendedInfosCompletedHandler;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    COREWEBVIEW2_PROCESS_KIND, COREWEBVIEW2_PROCESS_KIND_RENDERER, ICoreWebView2_2,
    ICoreWebView2Controller, ICoreWebView2Environment13,
    ICoreWebView2ProcessExtendedInfoCollection,
};
use webview2_com::take_pwstr;
use windows_core::{BOOL, Interface, PWSTR};
use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, HANDLE};
use windows_sys::Win32::System::Threading::{
    GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
    TerminateProcess,
};

use super::{ProcessFrames, ProcessKind};
use crate::error::AppError;

/// How long the webview has to list its processes.
const LISTING_TIMEOUT: Duration = Duration::from_secs(5);

/// Exit code given to a terminated renderer process.
const TERMINATED_EXIT_CODE: u32 = 1;

/// 100-nanosecond intervals between 1601-01-01 (the `FILETIME` epoch) and
/// 1970-01-01 (the Unix epoch).
const FILETIME_TICKS_TO_UNIX_EPOCH: u64 = 116_444_736_000_000_000;

/// An instant of the system clock, in `FILETIME` ticks: 100-nanosecond
/// intervals since 1601-01-01 UTC.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Instant(u64);

impl Instant {
    /// The current instant of the system clock; an instant before 1970 reads
    /// as the Unix epoch.
    pub fn now() -> Self {
        let since_unix_epoch = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        let ticks = u64::try_from(since_unix_epoch.as_nanos() / 100).unwrap_or(u64::MAX);
        Self(FILETIME_TICKS_TO_UNIX_EPOCH.saturating_add(ticks))
    }

    /// The instant a `FILETIME` holds.
    fn from_filetime(time: FILETIME) -> Self {
        Self((u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime))
    }
}

/// How long before the listing a process must have been created to be the
/// listed one, in `FILETIME` ticks: 1 second. A frozen renderer has run for at
/// least the 5 seconds of the heartbeat before it is listed.
const CREATION_MARGIN: u64 = 10_000_000;

/// Whether a process created at `created` may be the one listed at `listed`:
/// only a process created at least [`CREATION_MARGIN`] before the listing may.
/// A process created later may hold a pid reused since the listing, the
/// creation time being rounded down to the clock tick (about 15.6 ms).
fn created_by_listing(created: Instant, listed: Instant) -> bool {
    created.0.saturating_add(CREATION_MARGIN) <= listed.0
}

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

/// Terminates process `pid`, listed by [`list_processes`] called at or after
/// `listed`. A process created less than [`CREATION_MARGIN`] before `listed`,
/// or after it, is refused: its pid may have been reused since the listing.
///
/// # Errors
/// [`AppError::WidgetRecoveryFailed`] when the process cannot be opened, its
/// creation time cannot be read, it was created less than [`CREATION_MARGIN`]
/// before `listed`, or it refuses to be terminated.
pub fn terminate(pid: u32, listed: Instant) -> Result<(), AppError> {
    // SAFETY: OpenProcess takes plain values; a null handle is checked below.
    let process = unsafe {
        OpenProcess(
            PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION,
            0,
            pid,
        )
    };
    if process.is_null() {
        return Err(AppError::WidgetRecoveryFailed(format!(
            "process {pid} could not be opened: {}",
            std::io::Error::last_os_error()
        )));
    }
    let outcome = terminate_open(process, pid, listed);
    // SAFETY: `process` is open and not used after this call.
    unsafe { CloseHandle(process) };
    outcome
}

/// Terminates the open process `process` of pid `pid` if it was created at
/// least [`CREATION_MARGIN`] before `listed`. The open handle keeps `pid` bound to that process from
/// the check to the termination. Does not close `process`.
///
/// # Errors
/// As [`terminate`], except for the opening.
fn terminate_open(process: HANDLE, pid: u32, listed: Instant) -> Result<(), AppError> {
    let empty = FILETIME {
        dwLowDateTime: 0,
        dwHighDateTime: 0,
    };
    let (mut created, mut exited, mut kernel, mut user) = (empty, empty, empty, empty);
    // SAFETY: `process` is an open handle with query rights; every out pointer
    // is a live local FILETIME.
    let read =
        unsafe { GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user) } != 0;
    if !read {
        return Err(AppError::WidgetRecoveryFailed(format!(
            "the creation time of process {pid} could not be read: {}",
            std::io::Error::last_os_error()
        )));
    }
    if !created_by_listing(Instant::from_filetime(created), listed) {
        return Err(AppError::WidgetRecoveryFailed(format!(
            "process {pid} was created less than 1 second before the listing: its pid may have been reused"
        )));
    }
    // SAFETY: `process` is an open handle with termination rights.
    if unsafe { TerminateProcess(process, TERMINATED_EXIT_CODE) } != 0 {
        Ok(())
    } else {
        Err(AppError::WidgetRecoveryFailed(format!(
            "process {pid} could not be terminated: {}",
            std::io::Error::last_os_error()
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
        let refusal = terminate(u32::MAX - 3, Instant::now()).unwrap_err();
        assert!(matches!(refusal, AppError::WidgetRecoveryFailed(_)));
    }

    #[test]
    fn only_a_process_created_the_margin_before_the_listing_may_be_terminated() {
        let listed = Instant(100_000_000);
        let margin_before = listed.0 - CREATION_MARGIN;
        assert!(created_by_listing(Instant(margin_before - 1), listed));
        assert!(created_by_listing(Instant(margin_before), listed));
        assert!(!created_by_listing(Instant(margin_before + 1), listed));
        assert!(!created_by_listing(listed, listed));
    }

    #[test]
    fn a_process_created_within_the_margin_before_the_listing_is_not_terminated() {
        let listed = Instant(Instant::now().0 + CREATION_MARGIN / 2);
        let mut child = std::process::Command::new("cmd")
            .args(["/C", "ping -n 30 127.0.0.1 >NUL"])
            .spawn()
            .expect("cmd starts");
        let refusal = terminate(child.id(), listed);
        let still_running = child.try_wait().expect("child is readable").is_none();
        let _ = child.kill();
        let _ = child.wait();
        assert!(matches!(refusal, Err(AppError::WidgetRecoveryFailed(_))));
        assert!(still_running);
    }

    #[test]
    fn a_process_created_after_the_listing_is_not_terminated() {
        let listed = Instant::now();
        std::thread::sleep(Duration::from_millis(20));
        let mut child = std::process::Command::new("cmd")
            .args(["/C", "ping -n 30 127.0.0.1 >NUL"])
            .spawn()
            .expect("cmd starts");
        let refusal = terminate(child.id(), listed);
        let still_running = child.try_wait().expect("child is readable").is_none();
        let _ = child.kill();
        let _ = child.wait();
        assert!(matches!(refusal, Err(AppError::WidgetRecoveryFailed(_))));
        assert!(still_running);
    }

    #[test]
    fn a_process_created_before_the_listing_is_terminated() {
        let mut child = std::process::Command::new("cmd")
            .args(["/C", "ping -n 30 127.0.0.1 >NUL"])
            .spawn()
            .expect("cmd starts");
        let outcome = terminate(child.id(), Instant(Instant::now().0 + CREATION_MARGIN));
        let status = child.wait().expect("child ends");
        assert!(outcome.is_ok(), "{outcome:?}");
        assert_eq!(status.code(), Some(TERMINATED_EXIT_CODE as i32));
    }

    #[test]
    fn now_reads_the_system_clock_in_filetime_ticks() {
        let unix_epoch = FILETIME_TICKS_TO_UNIX_EPOCH;
        let now = Instant::now().0;
        assert!(now > unix_epoch);
        let filetime = FILETIME {
            dwLowDateTime: 0x8765_4321,
            dwHighDateTime: 0x0123_4567,
        };
        assert_eq!(
            Instant::from_filetime(filetime),
            Instant(0x0123_4567_8765_4321)
        );
    }
}
