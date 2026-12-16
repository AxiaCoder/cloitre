//! The `widget` protocol: serves each known widget under its own host, from a
//! closed list of files embedded in the binary. The test widgets are served by
//! development builds only.

use tauri::http::{Response, StatusCode, header};

use crate::widgets;

/// The name of the URI scheme the widget frames are served from.
pub const SCHEME: &str = "widget";

/// A served file: its path without the leading `/`, its content type and its content.
type File = (&'static str, &'static str, &'static str);

/// The files of the test widget of `widget-probe/`.
#[cfg(any(debug_assertions, test))]
const PROBE_FILES: &[File] = &[
    (
        "index.html",
        "text/html; charset=utf-8",
        include_str!("../widget-probe/index.html"),
    ),
    (
        "probe.js",
        "text/javascript; charset=utf-8",
        include_str!("../widget-probe/probe.js"),
    ),
    (
        "icon.svg",
        SVG_CONTENT_TYPE,
        include_str!("../widget-probe/icon.svg"),
    ),
];

/// The files of the GitHub widget of `widget-github/`, which lists the open
/// pull requests of the shown project.
const GITHUB_FILES: &[File] = &[
    (
        "index.html",
        "text/html; charset=utf-8",
        include_str!("../widget-github/index.html"),
    ),
    (
        "style.css",
        "text/css; charset=utf-8",
        include_str!("../widget-github/style.css"),
    ),
    (
        "logic.js",
        "text/javascript; charset=utf-8",
        include_str!("../widget-github/logic.js"),
    ),
    (
        "widget.js",
        "text/javascript; charset=utf-8",
        include_str!("../widget-github/widget.js"),
    ),
    (
        "icon.svg",
        SVG_CONTENT_TYPE,
        include_str!("../widget-github/icon.svg"),
    ),
];

/// The files of the GitHub inbox widget of `widget-github-inbox/`, which lists
/// the open pull requests waiting on the signed-in user, in every repository.
const GITHUB_INBOX_FILES: &[File] = &[
    (
        "index.html",
        "text/html; charset=utf-8",
        include_str!("../widget-github-inbox/index.html"),
    ),
    (
        "style.css",
        "text/css; charset=utf-8",
        include_str!("../widget-github-inbox/style.css"),
    ),
    (
        "logic.js",
        "text/javascript; charset=utf-8",
        include_str!("../widget-github-inbox/logic.js"),
    ),
    (
        "widget.js",
        "text/javascript; charset=utf-8",
        include_str!("../widget-github-inbox/widget.js"),
    ),
    (
        "icon.svg",
        SVG_CONTENT_TYPE,
        include_str!("../widget-github-inbox/icon.svg"),
    ),
];

/// The content type of a served `.svg` file.
const SVG_CONTENT_TYPE: &str = "image/svg+xml";

/// The files served for each widget bundled with every build.
const BUNDLED_WIDGET_FILES: &[(&str, &[File])] = &[
    ("github", GITHUB_FILES),
    ("github-inbox", GITHUB_INBOX_FILES),
];

/// The files served for each test widget, in development builds and test runs only.
#[cfg(any(debug_assertions, test))]
const TEST_WIDGET_FILES: &[(&str, &[File])] = &[("probe-a", PROBE_FILES), ("probe-b", PROBE_FILES)];

/// No test widget is served by a release build.
#[cfg(not(any(debug_assertions, test)))]
const TEST_WIDGET_FILES: &[(&str, &[File])] = &[];

/// Returns the files served for each widget id: the bundled widgets, then the
/// test widgets of this build. Only an id that is also a known widget is served.
fn widget_files() -> impl Iterator<Item = &'static (&'static str, &'static [File])> {
    BUNDLED_WIDGET_FILES.iter().chain(TEST_WIDGET_FILES)
}

/// Returns the paths, without the leading `/`, of the files served for widget
/// `widget_id`; none for an id that has no files. Whether the id is a known
/// widget is not checked.
pub fn served_paths(widget_id: &str) -> Vec<&'static str> {
    widget_files()
        .find(|(id, _)| *id == widget_id)
        .map(|(_, files)| files.iter().map(|(name, _, _)| *name).collect())
        .unwrap_or_default()
}

/// The host suffix every widget host ends with, after the widget id.
const HOST_SUFFIX: &str = ".localhost";

/// The `Content-Security-Policy` of an answer for widget `widget_id`, or for
/// a host that names no known widget when `None`.
///
/// Scripts and styles may come from the widget's own host only: its Windows
/// address `http://widget.<id>.localhost` and its macOS address
/// `widget://<id>.localhost`. Without a widget, no script nor style source is
/// allowed: `default-src 'none'` refuses them. The ancestors are the app page
/// in `pnpm tauri dev`, then a built app's page on Windows and on macOS.
pub fn csp(widget_id: Option<&str>) -> String {
    let sources = widget_id.map_or_else(String::new, |id| {
        let own = format!("http://widget.{id}.localhost {SCHEME}://{id}.localhost");
        format!("script-src {own}; style-src {own}; ")
    });
    format!(
        "default-src 'none'; {sources}connect-src 'none'; img-src data:; \
frame-ancestors http://localhost:1420 http://tauri.localhost tauri://localhost; \
base-uri 'none'; form-action 'none'"
    )
}

/// The id of the known widget that `host` names, `<id>.localhost`, with the
/// files it serves; `None` for no host, a host without id, or an id that is
/// not a known widget with files.
fn widget_of_host(host: Option<&str>) -> Option<(&'static str, &'static [File])> {
    let id = host?.strip_suffix(HOST_SUFFIX)?;
    let (id, files) = widget_files().find(|(known, _)| *known == id)?;
    widgets::known_widgets()
        .iter()
        .any(|widget| widget.id == *id)
        .then_some((*id, *files))
}

/// Answers a request for `path` (the URI path, leading `/` included) on
/// `host` (the URI host, `<id>.localhost` on Windows as on macOS).
///
/// Only the files of the widget the host names are served; another path,
/// `..` included, an unknown host or no host gets a `404` with an empty body.
/// Nothing is read from the disk. Every answer carries
/// `X-Content-Type-Options: nosniff` and the [`csp`] of its widget, or the
/// one without script nor style source when the host names no known widget.
/// A served `.svg` file also carries `Access-Control-Allow-Origin: *`, so the
/// app page may load it as a CSS mask. The query is never read.
pub fn respond(host: Option<&str>, path: &str) -> Response<Vec<u8>> {
    let widget = widget_of_host(host);
    let builder = Response::builder()
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(
            header::CONTENT_SECURITY_POLICY,
            csp(widget.map(|(id, _)| id)),
        );
    let name = path.strip_prefix('/').unwrap_or(path);
    let file = widget.and_then(|(_, files)| files.iter().find(|(file, _, _)| *file == name));
    let response = match file {
        Some((_, content_type, body)) => {
            let builder = builder
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, *content_type);
            let builder = if *content_type == SVG_CONTENT_TYPE {
                builder.header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            } else {
                builder
            };
            builder.body(body.as_bytes().to_vec())
        }
        None => builder.status(StatusCode::NOT_FOUND).body(Vec::new()),
    };
    response.expect("a response built from valid headers is valid")
}

/// Registers the `widget` protocol on `builder`, answering each request with
/// [`respond`].
pub fn register<R: tauri::Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    builder.register_uri_scheme_protocol(SCHEME, |_ctx, request| {
        respond(request.uri().host(), request.uri().path())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The value of header `name` of `response`, if it has one.
    fn header_of(response: &Response<Vec<u8>>, name: header::HeaderName) -> Option<&str> {
        response.headers().get(name).map(|v| v.to_str().unwrap())
    }

    /// The CSP expected for widget `id`, written out in full.
    fn expected_csp(id: &str) -> String {
        format!(
            "default-src 'none'; script-src http://widget.{id}.localhost widget://{id}.localhost; \
style-src http://widget.{id}.localhost widget://{id}.localhost; connect-src 'none'; img-src data:; \
frame-ancestors http://localhost:1420 http://tauri.localhost tauri://localhost; \
base-uri 'none'; form-action 'none'"
        )
    }

    /// The CSP expected for a host that names no known widget, written out in full.
    const NO_WIDGET_CSP: &str = "default-src 'none'; connect-src 'none'; img-src data:; \
frame-ancestors http://localhost:1420 http://tauri.localhost tauri://localhost; \
base-uri 'none'; form-action 'none'";

    #[test]
    fn serves_each_widget_page_with_its_own_csp_and_nosniff() {
        for id in ["probe-a", "probe-b"] {
            let response = respond(Some(&format!("{id}.localhost")), "/index.html");
            assert_eq!(response.status(), StatusCode::OK, "{id}");
            assert_eq!(
                header_of(&response, header::CONTENT_TYPE),
                Some("text/html; charset=utf-8")
            );
            assert_eq!(
                header_of(&response, header::CONTENT_SECURITY_POLICY),
                Some(expected_csp(id).as_str())
            );
            assert_eq!(
                header_of(&response, header::X_CONTENT_TYPE_OPTIONS),
                Some("nosniff")
            );
            assert_eq!(
                response.body(),
                include_str!("../widget-probe/index.html").as_bytes()
            );
        }
    }

    #[test]
    fn serves_the_script_as_javascript() {
        let response = respond(Some("probe-b.localhost"), "/probe.js");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            header_of(&response, header::CONTENT_TYPE),
            Some("text/javascript; charset=utf-8")
        );
        assert_eq!(
            response.body(),
            include_str!("../widget-probe/probe.js").as_bytes()
        );
    }

    #[test]
    fn a_widget_csp_does_not_allow_another_widget() {
        let csp_a = csp(Some("probe-a"));
        assert!(!csp_a.contains("probe-b"));
        for source in csp_a
            .split([' ', ';'])
            .filter(|token| token.contains("widget"))
        {
            assert!(
                source.contains(".probe-a.localhost") || source.contains("//probe-a.localhost"),
                "{source}"
            );
        }
    }

    #[test]
    fn every_served_widget_is_a_known_widget_and_every_known_widget_is_served() {
        let mut served: Vec<&str> = widget_files().map(|(id, _)| *id).collect();
        served.sort_unstable();
        let known = widgets::known_widgets();
        let mut known: Vec<&str> = known.iter().map(|widget| widget.id.as_str()).collect();
        known.sort_unstable();
        assert_eq!(served, known);
        let names: Vec<&str> = PROBE_FILES.iter().map(|(name, _, _)| *name).collect();
        assert_eq!(names, ["index.html", "probe.js", "icon.svg"]);
        for id in ["github", "github-inbox"] {
            assert_eq!(
                served_paths(id),
                [
                    "index.html",
                    "style.css",
                    "logic.js",
                    "widget.js",
                    "icon.svg"
                ],
                "{id}"
            );
        }
    }

    #[test]
    fn serves_each_file_of_the_github_widget_with_its_type_and_csp() {
        for (path, content_type, body) in [
            (
                "/index.html",
                "text/html; charset=utf-8",
                include_str!("../widget-github/index.html"),
            ),
            (
                "/style.css",
                "text/css; charset=utf-8",
                include_str!("../widget-github/style.css"),
            ),
            (
                "/logic.js",
                "text/javascript; charset=utf-8",
                include_str!("../widget-github/logic.js"),
            ),
            (
                "/widget.js",
                "text/javascript; charset=utf-8",
                include_str!("../widget-github/widget.js"),
            ),
            (
                "/icon.svg",
                "image/svg+xml",
                include_str!("../widget-github/icon.svg"),
            ),
        ] {
            let response = respond(Some("github.localhost"), path);
            assert_eq!(response.status(), StatusCode::OK, "{path}");
            assert_eq!(
                header_of(&response, header::CONTENT_TYPE),
                Some(content_type)
            );
            assert_eq!(
                header_of(&response, header::CONTENT_SECURITY_POLICY),
                Some(expected_csp("github").as_str())
            );
            assert_eq!(
                header_of(&response, header::X_CONTENT_TYPE_OPTIONS),
                Some("nosniff")
            );
            assert_eq!(response.body(), body.as_bytes(), "{path}");
        }
        for path in ["/probe.js", "/manifest.json"] {
            let response = respond(Some("github.localhost"), path);
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
        }
    }

    #[test]
    fn serves_each_file_of_the_github_inbox_widget_with_its_type_and_csp() {
        for (path, content_type, body) in [
            (
                "/index.html",
                "text/html; charset=utf-8",
                include_str!("../widget-github-inbox/index.html"),
            ),
            (
                "/style.css",
                "text/css; charset=utf-8",
                include_str!("../widget-github-inbox/style.css"),
            ),
            (
                "/logic.js",
                "text/javascript; charset=utf-8",
                include_str!("../widget-github-inbox/logic.js"),
            ),
            (
                "/widget.js",
                "text/javascript; charset=utf-8",
                include_str!("../widget-github-inbox/widget.js"),
            ),
            (
                "/icon.svg",
                "image/svg+xml",
                include_str!("../widget-github-inbox/icon.svg"),
            ),
        ] {
            let response = respond(Some("github-inbox.localhost"), path);
            assert_eq!(response.status(), StatusCode::OK, "{path}");
            assert_eq!(
                header_of(&response, header::CONTENT_TYPE),
                Some(content_type)
            );
            assert_eq!(
                header_of(&response, header::CONTENT_SECURITY_POLICY),
                Some(expected_csp("github-inbox").as_str())
            );
            assert_eq!(response.body(), body.as_bytes(), "{path}");
        }
        for path in ["/probe.js", "/manifest.json"] {
            let response = respond(Some("github-inbox.localhost"), path);
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
        }
    }

    #[test]
    fn serves_the_icon_as_svg_readable_from_another_origin() {
        for id in ["probe-a", "probe-b"] {
            let response = respond(Some(&format!("{id}.localhost")), "/icon.svg");
            assert_eq!(response.status(), StatusCode::OK, "{id}");
            assert_eq!(
                header_of(&response, header::CONTENT_TYPE),
                Some("image/svg+xml")
            );
            assert_eq!(
                header_of(&response, header::ACCESS_CONTROL_ALLOW_ORIGIN),
                Some("*")
            );
            assert_eq!(
                header_of(&response, header::X_CONTENT_TYPE_OPTIONS),
                Some("nosniff")
            );
            assert_eq!(
                response.body(),
                include_str!("../widget-probe/icon.svg").as_bytes()
            );
        }
    }

    #[test]
    fn only_a_served_svg_is_readable_from_another_origin() {
        for (host, path) in [
            ("probe-a.localhost", "/index.html"),
            ("probe-a.localhost", "/probe.js"),
            ("probe-a.localhost", "/missing.svg"),
            ("probe-c.localhost", "/icon.svg"),
        ] {
            let response = respond(Some(host), path);
            assert!(
                header_of(&response, header::ACCESS_CONTROL_ALLOW_ORIGIN).is_none(),
                "{host} {path}"
            );
        }
    }

    #[test]
    fn the_served_paths_are_the_files_of_the_widget() {
        assert_eq!(
            served_paths("probe-a"),
            ["index.html", "probe.js", "icon.svg"]
        );
        assert!(served_paths("probe-c").is_empty());
    }

    #[test]
    fn an_unknown_host_or_no_host_gets_an_empty_404_with_the_csp_without_sources() {
        for host in [
            None,
            Some(""),
            Some("localhost"),
            Some(".localhost"),
            Some("probe.localhost"),
            Some("probe-c.localhost"),
            Some("PROBE-A.localhost"),
            Some("probe-a"),
            Some("probe-a.localhost.example.com"),
            Some("widget.probe-a.localhost"),
            Some("x.probe-a.localhost"),
            Some("probe-a.localhost."),
            Some("widget.localhost"),
            Some("ipc.localhost"),
        ] {
            let response = respond(host, "/index.html");
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{host:?}");
            assert!(response.body().is_empty(), "{host:?}");
            assert_eq!(
                header_of(&response, header::CONTENT_SECURITY_POLICY),
                Some(NO_WIDGET_CSP),
                "{host:?}"
            );
            assert_eq!(
                header_of(&response, header::X_CONTENT_TYPE_OPTIONS),
                Some("nosniff"),
                "{host:?}"
            );
        }
    }

    #[test]
    fn unknown_paths_get_an_empty_404_with_the_widget_csp() {
        for path in [
            "/",
            "",
            "/missing.html",
            "/../Cargo.toml",
            "/..%2FCargo.toml",
            "/widget-probe/index.html",
            "/./index.html",
            "//index.html",
            "/INDEX.HTML",
            "/%2e%2e/Cargo.toml",
            "/%69ndex.html",
            "/index.html%00",
            "/index.html/",
            "/index.html ",
            "\\index.html",
            "/src/lib.rs",
            "/manifest.json",
            "/../src-tauri/widget-probe/index.html",
        ] {
            let response = respond(Some("probe-a.localhost"), path);
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
            assert!(response.body().is_empty(), "{path}");
            assert_eq!(
                header_of(&response, header::CONTENT_SECURITY_POLICY),
                Some(expected_csp("probe-a").as_str()),
                "{path}"
            );
            assert_eq!(
                header_of(&response, header::X_CONTENT_TYPE_OPTIONS),
                Some("nosniff"),
                "{path}"
            );
        }
    }

    #[test]
    fn no_answer_is_without_csp_and_nosniff() {
        let hosts = [
            None,
            Some("probe-a.localhost"),
            Some("probe-b.localhost"),
            Some("other.localhost"),
        ];
        let paths = [
            "/index.html",
            "/probe.js",
            "/",
            "/missing",
            "/index.html?csp=off",
        ];
        for host in hosts {
            for path in paths {
                let response = respond(host, path);
                assert!(
                    header_of(&response, header::CONTENT_SECURITY_POLICY)
                        .is_some_and(|policy| policy.starts_with("default-src 'none'; ")),
                    "{host:?} {path}"
                );
                assert_eq!(
                    header_of(&response, header::X_CONTENT_TYPE_OPTIONS),
                    Some("nosniff"),
                    "{host:?} {path}"
                );
            }
        }
    }

    #[test]
    fn the_query_cannot_remove_the_csp() {
        let source = include_str!("widget_frame.rs");
        let register_body = source
            .split("pub fn register")
            .nth(1)
            .and_then(|rest| rest.split("#[cfg(test)]").next())
            .unwrap();
        assert!(!register_body.contains("query"));
        assert!(!source.contains(concat!("csp", "=off\")")));
    }
}
