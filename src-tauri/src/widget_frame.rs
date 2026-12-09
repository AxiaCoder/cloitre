//! The `widget` protocol of development builds: serves the test widget of
//! `widget-probe/` from a closed list of files embedded in the binary. A
//! release build does not compile this module.

use tauri::http::{Response, StatusCode, header};

/// The name of the URI scheme the widget frame is served from.
pub const SCHEME: &str = "widget";

/// The `Content-Security-Policy` sent with every file unless the query asks
/// for `csp=off`. `widget:` matches the scheme on macOS and Linux,
/// `http://widget.localhost` the address the scheme takes on Windows; the
/// ancestors are the app page in `pnpm tauri dev`, then a built app's page on
/// Windows and on macOS.
pub const CSP: &str = "default-src 'none'; \
script-src widget: http://widget.localhost; \
style-src widget: http://widget.localhost; \
connect-src 'none'; \
img-src data:; \
frame-ancestors http://localhost:1420 http://tauri.localhost tauri://localhost; \
base-uri 'none'; \
form-action 'none'";

/// The files served, by path without the leading `/`, with their content type.
const FILES: &[(&str, &str, &str)] = &[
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
];

/// Answers a request for `path` (the URI path, leading `/` included) with
/// query `query` (without the `?`).
///
/// Only the paths of [`FILES`] are served; any other path, `..` included,
/// gets a `404` with an empty body. Nothing is read from the disk. Every
/// answer carries `X-Content-Type-Options: nosniff`, and [`CSP`] unless a
/// `&`-separated pair of the query is exactly `csp=off`.
pub fn respond(path: &str, query: Option<&str>) -> Response<Vec<u8>> {
    let csp_off = query.is_some_and(|q| q.split('&').any(|pair| pair == "csp=off"));
    let mut builder = Response::builder().header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    if !csp_off {
        builder = builder.header(header::CONTENT_SECURITY_POLICY, CSP);
    }
    let name = path.strip_prefix('/').unwrap_or(path);
    let response = match FILES.iter().find(|(file, _, _)| *file == name) {
        Some((_, content_type, body)) => builder
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, *content_type)
            .body(body.as_bytes().to_vec()),
        None => builder.status(StatusCode::NOT_FOUND).body(Vec::new()),
    };
    response.expect("a response built from constant headers is valid")
}

/// Registers the `widget` protocol on `builder`, answering each request with
/// [`respond`]. Only a development build compiles this module.
pub fn register<R: tauri::Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    builder.register_uri_scheme_protocol(SCHEME, |_ctx, request| {
        respond(request.uri().path(), request.uri().query())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The value of header `name` of `response`, if it has one.
    fn header_of(response: &Response<Vec<u8>>, name: header::HeaderName) -> Option<&str> {
        response.headers().get(name).map(|v| v.to_str().unwrap())
    }

    #[test]
    fn serves_the_page_with_its_type_the_exact_csp_and_nosniff() {
        let response = respond("/index.html", None);
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            header_of(&response, header::CONTENT_TYPE),
            Some("text/html; charset=utf-8")
        );
        assert_eq!(
            header_of(&response, header::CONTENT_SECURITY_POLICY),
            Some(
                "default-src 'none'; script-src widget: http://widget.localhost; \
style-src widget: http://widget.localhost; connect-src 'none'; img-src data:; \
frame-ancestors http://localhost:1420 http://tauri.localhost tauri://localhost; \
base-uri 'none'; form-action 'none'"
            )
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

    #[test]
    fn serves_the_script_as_javascript() {
        let response = respond("/probe.js", Some("x=1"));
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            header_of(&response, header::CONTENT_TYPE),
            Some("text/javascript; charset=utf-8")
        );
        assert_eq!(
            header_of(&response, header::CONTENT_SECURITY_POLICY),
            Some(CSP)
        );
    }

    #[test]
    fn csp_off_serves_the_same_file_without_csp_but_with_nosniff() {
        let response = respond("/index.html", Some("a=b&csp=off"));
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(header_of(&response, header::CONTENT_SECURITY_POLICY), None);
        assert_eq!(
            header_of(&response, header::X_CONTENT_TYPE_OPTIONS),
            Some("nosniff")
        );
        assert_eq!(response.body(), respond("/index.html", None).body());
    }

    #[test]
    fn serves_exactly_the_two_probe_files() {
        let names: Vec<&str> = FILES.iter().map(|(name, _, _)| *name).collect();
        assert_eq!(names, ["index.html", "probe.js"]);
        assert_eq!(
            respond("/probe.js", None).body(),
            include_str!("../widget-probe/probe.js").as_bytes()
        );
    }

    #[test]
    fn a_query_close_to_csp_off_keeps_the_csp() {
        for query in [
            "csp=offx",
            "xcsp=off",
            "csp=OFF",
            "CSP=OFF",
            "csp",
            "",
            "csp=of",
            "csp=off=1",
            "csp%3Doff",
            "csp= off",
            "csp=off;x=1",
        ] {
            let response = respond("/index.html", Some(query));
            assert_eq!(
                header_of(&response, header::CONTENT_SECURITY_POLICY),
                Some(CSP),
                "{query}"
            );
        }
    }

    #[test]
    fn unknown_paths_get_an_empty_404() {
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
            "/../src-tauri/widget-probe/index.html",
        ] {
            let response = respond(path, None);
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
            assert!(response.body().is_empty(), "{path}");
            assert_eq!(
                header_of(&response, header::CONTENT_SECURITY_POLICY),
                Some(CSP),
                "{path}"
            );
            assert_eq!(
                header_of(&response, header::X_CONTENT_TYPE_OPTIONS),
                Some("nosniff"),
                "{path}"
            );
        }
    }
}
