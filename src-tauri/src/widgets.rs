//! Widget manifests and the check of what a widget asks Cloître to do.
//!
//! The known widgets are the manifests embedded in the binary: nothing is read
//! from the disk. The test widgets are embedded in development builds only.

use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};

use crate::error::AppError;

/// The only manifest version this build reads.
pub const MANIFEST_VERSION: u64 = 1;

/// The most Unicode scalar values a widget label may hold.
pub const MAX_LABEL_CHARS: usize = 8;

/// The manifests of the widgets bundled with every build, embedded in the binary.
pub const BUNDLED_MANIFESTS: &[&str] = &[
    include_str!("../widget-github/manifest.json"),
    include_str!("../widget-github-inbox/manifest.json"),
];

/// The manifests of the test widgets, embedded in development builds and test runs only.
#[cfg(any(debug_assertions, test))]
const TEST_MANIFESTS: &[&str] = &[
    include_str!("../widget-probe/probe-a.manifest.json"),
    include_str!("../widget-probe/probe-b.manifest.json"),
];

/// No test widget is embedded in a release build.
#[cfg(not(any(debug_assertions, test)))]
const TEST_MANIFESTS: &[&str] = &[];

/// Returns the manifests of the known widgets of this build: the bundled
/// widgets, then the test widgets.
fn embedded_manifests() -> Vec<&'static str> {
    BUNDLED_MANIFESTS
        .iter()
        .chain(TEST_MANIFESTS)
        .copied()
        .collect()
}

/// A widget manifest as written in its `manifest.json`, before validation.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RawManifest {
    manifest_version: u64,
    id: String,
    name: String,
    author: String,
    label: Option<String>,
    icon: Option<String>,
    scope: Option<String>,
    #[serde(default)]
    commands: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    links: BTreeMap<String, String>,
}

/// A validated widget manifest: what a widget is and the only commands and
/// links it may ask for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Manifest {
    /// Widget id: a DNS label (lowercase letters, digits, inner hyphens, 1 to 63 characters).
    pub id: String,
    /// Name shown to the user, never blank.
    pub name: String,
    /// Author shown to the user, never blank.
    pub author: String,
    /// Short name shown under the widget's icon: 1 to [`MAX_LABEL_CHARS`] Unicode scalar values, never blank.
    pub label: String,
    /// Path of the widget's icon among its served files, without the leading `/`; ends with `.svg`.
    pub icon: String,
    /// Where the widget lives: in each project, or once for every project.
    pub scope: WidgetScope,
    /// Declared command lines by command id: the program first, then its arguments, none empty.
    pub commands: BTreeMap<String, Vec<String>>,
    /// Declared address prefixes by link id: `https://`, a host, an optional port and a
    /// path ending with `/` and holding no encoded slash or backslash; no user info,
    /// query or fragment.
    pub links: BTreeMap<String, url::Url>,
}

/// Where a widget lives, read from the `scope` of its manifest.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum WidgetScope {
    /// `"project"`: the widget belongs to each project.
    Project,
    /// `"global"`: the widget is the same for every project.
    Global,
}

/// Why a manifest is refused.
#[derive(Debug, PartialEq, Eq)]
pub enum ManifestError {
    /// Not JSON, a field missing or of the wrong type, or a field the format does not know;
    /// carries the parser message.
    Malformed(String),
    /// `manifestVersion` is not a version this build reads.
    UnsupportedVersion(u64),
    /// The widget id is not a DNS label.
    InvalidId(String),
    /// A command id is not a DNS label.
    InvalidCommandId(String),
    /// A link id is not a DNS label.
    InvalidLinkId(String),
    /// `name` is empty or only whitespace.
    BlankName,
    /// `author` is empty or only whitespace.
    BlankAuthor,
    /// `label` is absent.
    MissingLabel,
    /// `label` is empty or only whitespace.
    BlankLabel,
    /// `label` holds more than [`MAX_LABEL_CHARS`] Unicode scalar values; carries the value found.
    LabelTooLong(String),
    /// `icon` is absent.
    MissingIcon,
    /// `icon` is not the path of an `.svg` file; carries the value found.
    IconNotSvg(String),
    /// `icon` holds a character outside lowercase ASCII letters, digits, `.`, `_`,
    /// `-` and `/`; carries the value found.
    IconInvalidCharacter(String),
    /// `icon` names no file served for the widget; carries the value found.
    IconNotServed(String),
    /// `scope` is absent.
    MissingScope,
    /// `scope` is neither `"project"` nor `"global"`; carries the value found.
    UnknownScope(String),
    /// The command line of this command id has no element.
    EmptyCommandLine(String),
    /// The command line of this command id holds an empty element.
    EmptyCommandArgument(String),
    /// The address of this link id is not a valid link prefix, for this reason.
    InvalidLink(String, LinkProblem),
}

/// Why the address of a link is not a valid link prefix.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkProblem {
    /// Not an `https://` address.
    NotHttps,
    /// No host.
    NoHost,
    /// A user name or a password.
    UserInfo,
    /// A query, even empty.
    Query,
    /// A fragment, even empty.
    Fragment,
    /// A path that does not end with `/`.
    PathNotEndingWithSlash,
    /// A path holding an encoded slash or backslash (`%2f`, `%5c`, any case).
    EncodedSeparator,
}

impl fmt::Display for LinkProblem {
    /// Writes what the link address must be or must not hold.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::NotHttps => "must be an https:// address",
            Self::NoHost => "must have a host",
            Self::UserInfo => "must not hold a user name or password",
            Self::Query => "must not hold a query",
            Self::Fragment => "must not hold a fragment",
            Self::PathNotEndingWithSlash => "must have a path ending with /",
            Self::EncodedSeparator => "must not hold an encoded / or \\ in its path",
        })
    }
}

impl fmt::Display for ManifestError {
    /// Writes the reason the manifest is refused, readable by a widget author.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        const LABEL: &str =
            "1 to 63 lowercase letters, digits or hyphens, not starting or ending with a hyphen";
        match self {
            Self::Malformed(message) => write!(f, "the manifest is malformed: {message}"),
            Self::UnsupportedVersion(version) => write!(
                f,
                "manifest version {version} is not supported: expected {MANIFEST_VERSION}"
            ),
            Self::InvalidId(id) => write!(f, "the widget id {id:?} must be {LABEL}"),
            Self::InvalidCommandId(id) => write!(f, "the command id {id:?} must be {LABEL}"),
            Self::InvalidLinkId(id) => write!(f, "the link id {id:?} must be {LABEL}"),
            Self::BlankName => write!(f, "the widget name must not be blank"),
            Self::BlankAuthor => write!(f, "the widget author must not be blank"),
            Self::MissingLabel => write!(f, "the widget label is missing"),
            Self::BlankLabel => write!(f, "the widget label must not be blank"),
            Self::LabelTooLong(label) => write!(
                f,
                "the widget label {label:?} must be at most {MAX_LABEL_CHARS} characters"
            ),
            Self::MissingIcon => write!(f, "the widget icon is missing"),
            Self::IconNotSvg(icon) => write!(f, "the widget icon {icon:?} must be an .svg file"),
            Self::IconInvalidCharacter(icon) => write!(
                f,
                "the widget icon {icon:?} may hold only lowercase letters, digits, \".\", \"_\", \"-\" and \"/\""
            ),
            Self::IconNotServed(icon) => {
                write!(f, "the widget icon {icon:?} is not a file of the widget")
            }
            Self::MissingScope => write!(f, "the widget scope is missing"),
            Self::UnknownScope(scope) => write!(
                f,
                "the widget scope {scope:?} must be \"project\" or \"global\""
            ),
            Self::EmptyCommandLine(id) => write!(f, "the command {id:?} has an empty command line"),
            Self::EmptyCommandArgument(id) => {
                write!(
                    f,
                    "the command {id:?} has an empty element in its command line"
                )
            }
            Self::InvalidLink(id, problem) => write!(f, "the link {id:?} {problem}"),
        }
    }
}

impl std::error::Error for ManifestError {}

/// Tells whether `id` is a DNS label: 1 to 63 lowercase ASCII letters, digits
/// or hyphens, neither starting nor ending with a hyphen.
fn is_label(id: &str) -> bool {
    let allowed = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-';
    (1..=63).contains(&id.len())
        && id.chars().all(allowed)
        && !id.starts_with('-')
        && !id.ends_with('-')
}

/// Parses `address` as a link prefix: `https://`, a host, an optional port and a
/// path ending with `/` holding no encoded slash or backslash, without user info,
/// query or fragment.
///
/// # Errors
/// The first rule `address` breaks, as a [`LinkProblem`].
fn parse_link(address: &str) -> Result<url::Url, LinkProblem> {
    let link = url::Url::parse(address).map_err(|error| match error {
        url::ParseError::EmptyHost => LinkProblem::NoHost,
        _ => LinkProblem::NotHttps,
    })?;
    if link.scheme() != "https" {
        return Err(LinkProblem::NotHttps);
    }
    if link.host_str().is_none_or(str::is_empty) {
        return Err(LinkProblem::NoHost);
    }
    if !link.username().is_empty() || link.password().is_some() {
        return Err(LinkProblem::UserInfo);
    }
    if link.query().is_some() {
        return Err(LinkProblem::Query);
    }
    if link.fragment().is_some() {
        return Err(LinkProblem::Fragment);
    }
    if !link.path().ends_with('/') {
        return Err(LinkProblem::PathNotEndingWithSlash);
    }
    if has_encoded_separator(link.path()) {
        return Err(LinkProblem::EncodedSeparator);
    }
    Ok(link)
}

/// Parses `address` and returns it when it is an `https://` URL on the host and
/// port of link prefix `link`, without user info, with a path under the path of
/// `link` and holding no encoded slash or backslash; `None` otherwise.
/// Both are compared after parsing, so `..` and `%2e` segments are resolved first.
fn under_link(address: &str, link: &url::Url) -> Option<url::Url> {
    url::Url::parse(address).ok().filter(|target| {
        target.scheme() == "https"
            && target.host_str().is_some()
            && target.host_str() == link.host_str()
            && target.port_or_known_default() == link.port_or_known_default()
            && target.username().is_empty()
            && target.password().is_none()
            && target.path().starts_with(link.path())
            && !has_encoded_separator(target.path())
    })
}

/// Tells whether `path` holds an encoded slash or backslash (`%2f`, `%5c`, any case).
fn has_encoded_separator(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.contains("%2f") || lower.contains("%5c")
}

/// Parses and validates the manifest JSON `source`.
///
/// # Errors
/// The first rule of the manifest format that `source` breaks, as a [`ManifestError`].
pub fn parse_manifest(source: &str) -> Result<Manifest, ManifestError> {
    let raw: RawManifest = serde_json::from_str(source)
        .map_err(|error| ManifestError::Malformed(error.to_string()))?;
    if raw.manifest_version != MANIFEST_VERSION {
        return Err(ManifestError::UnsupportedVersion(raw.manifest_version));
    }
    if !is_label(&raw.id) {
        return Err(ManifestError::InvalidId(raw.id));
    }
    if raw.name.trim().is_empty() {
        return Err(ManifestError::BlankName);
    }
    if raw.author.trim().is_empty() {
        return Err(ManifestError::BlankAuthor);
    }
    let label = raw.label.ok_or(ManifestError::MissingLabel)?;
    if label.trim().is_empty() {
        return Err(ManifestError::BlankLabel);
    }
    if label.chars().count() > MAX_LABEL_CHARS {
        return Err(ManifestError::LabelTooLong(label));
    }
    let icon = raw.icon.ok_or(ManifestError::MissingIcon)?;
    if icon.len() <= ".svg".len() || !icon.ends_with(".svg") {
        return Err(ManifestError::IconNotSvg(icon));
    }
    let icon_char_allowed = |c: char| {
        c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-' | '/')
    };
    if !icon.chars().all(icon_char_allowed) {
        return Err(ManifestError::IconInvalidCharacter(icon));
    }
    let scope = match raw.scope.as_deref() {
        None => return Err(ManifestError::MissingScope),
        Some("project") => WidgetScope::Project,
        Some("global") => WidgetScope::Global,
        Some(other) => return Err(ManifestError::UnknownScope(other.to_owned())),
    };
    for (id, line) in &raw.commands {
        if !is_label(id) {
            return Err(ManifestError::InvalidCommandId(id.clone()));
        }
        if line.is_empty() {
            return Err(ManifestError::EmptyCommandLine(id.clone()));
        }
        if line.iter().any(String::is_empty) {
            return Err(ManifestError::EmptyCommandArgument(id.clone()));
        }
    }
    let mut links = BTreeMap::new();
    for (id, address) in raw.links {
        if !is_label(&id) {
            return Err(ManifestError::InvalidLinkId(id));
        }
        match parse_link(&address) {
            Ok(link) => links.insert(id, link),
            Err(problem) => return Err(ManifestError::InvalidLink(id, problem)),
        };
    }
    Ok(Manifest {
        id: raw.id,
        name: raw.name,
        author: raw.author,
        label,
        icon,
        scope,
        commands: raw.commands,
        links,
    })
}

/// Gives the paths, without the leading `/`, of the files served for a widget id;
/// none for an id that has no files.
pub type FilesOf = fn(&str) -> Vec<&'static str>;

/// Parses and validates the manifest JSON `source` with [`parse_manifest`], then
/// checks that its icon is one of the files `files_of` gives for its widget id.
///
/// # Errors
/// The first rule `source` breaks, as a [`ManifestError`];
/// [`ManifestError::IconNotServed`] when the icon is not a served file.
pub fn check_manifest(source: &str, files_of: FilesOf) -> Result<Manifest, ManifestError> {
    let manifest = parse_manifest(source)?;
    if files_of(&manifest.id).contains(&manifest.icon.as_str()) {
        Ok(manifest)
    } else {
        Err(ManifestError::IconNotServed(manifest.icon))
    }
}

/// Returns the manifests of the known widgets, checked against the files the
/// `widget` protocol serves. An embedded manifest that does not validate is
/// left out; a test keeps every embedded manifest valid.
pub fn known_widgets() -> Vec<Manifest> {
    embedded_manifests()
        .iter()
        .filter_map(|source| check_manifest(source, crate::widget_frame::served_paths).ok())
        .collect()
}

/// Name given to a refused widget whose manifest holds no readable name.
pub const UNNAMED_WIDGET: &str = "Unnamed widget";

/// A known widget as the webview lists it, serialized with a `status` tag.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum WidgetEntry {
    /// The manifest validates: the widget can be shown.
    Ready {
        /// Widget id from the manifest.
        id: String,
        /// Name from the manifest.
        name: String,
        /// Label from the manifest, shown under the icon.
        label: String,
        /// Icon path from the manifest, a served `.svg` file without the leading `/`.
        icon: String,
        /// Scope from the manifest.
        scope: WidgetScope,
    },
    /// The manifest is refused: the widget cannot be shown.
    Refused {
        /// The `name` of the manifest when it is a non-blank string, otherwise [`UNNAMED_WIDGET`].
        name: String,
        /// Why the manifest is refused, as written by [`ManifestError`]'s `Display`.
        reason: String,
    },
}

/// Lists the widgets whose manifest JSON are `sources`, in the same order,
/// each ready or refused with its reason, their icons checked against `files_of`
/// as [`check_manifest`] does.
pub fn list_widgets(sources: &[&str], files_of: FilesOf) -> Vec<WidgetEntry> {
    sources
        .iter()
        .map(|source| match check_manifest(source, files_of) {
            Ok(manifest) => WidgetEntry::Ready {
                id: manifest.id,
                name: manifest.name,
                label: manifest.label,
                icon: manifest.icon,
                scope: manifest.scope,
            },
            Err(error) => WidgetEntry::Refused {
                name: readable_name(source),
                reason: error.to_string(),
            },
        })
        .collect()
}

/// Returns the `name` of manifest JSON `source` when it is a non-blank string,
/// otherwise [`UNNAMED_WIDGET`].
fn readable_name(source: &str) -> String {
    serde_json::from_str::<serde_json::Value>(source)
        .ok()
        .and_then(|value| value.get("name")?.as_str().map(str::to_owned))
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| UNNAMED_WIDGET.to_owned())
}

/// Lists the embedded widgets, each ready or refused with its reason.
pub fn embedded_widget_list() -> Vec<WidgetEntry> {
    list_widgets(&embedded_manifests(), crate::widget_frame::served_paths)
}

/// What a widget asks Cloître to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RequestKind {
    /// Run a declared command.
    Run,
    /// Open an address under a declared link.
    Open,
}

/// What an allowed widget request does.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Approved {
    /// Runs this command line of the manifest: the program, then its arguments.
    Run(Vec<String>),
    /// Opens this address: the parsed URL as it serializes, never the address received.
    Open(String),
}

/// Checks a request of widget `widget_id` to run command `id`, or to open
/// address `url` under link `id`, against the manifests in `widgets`, and
/// returns what to do. `url` is required for [`RequestKind::Open`] and ignored
/// for [`RequestKind::Run`]: the command line comes from the manifest alone.
///
/// # Errors
/// [`AppError::UnknownWidget`]; [`AppError::UndeclaredCommand`];
/// [`AppError::UndeclaredLink`]; [`AppError::AddressOutsideLink`] when `url` is
/// missing or not under the link.
pub fn check_request(
    widgets: &[Manifest],
    widget_id: &str,
    kind: RequestKind,
    id: &str,
    url: Option<&str>,
) -> Result<Approved, AppError> {
    let widget = widgets
        .iter()
        .find(|widget| widget.id == widget_id)
        .ok_or_else(|| AppError::UnknownWidget(widget_id.to_owned()))?;
    match kind {
        RequestKind::Run => {
            let line = widget
                .commands
                .get(id)
                .ok_or_else(|| AppError::UndeclaredCommand(id.to_owned()))?;
            Ok(Approved::Run(line.clone()))
        }
        RequestKind::Open => {
            let link = widget
                .links
                .get(id)
                .ok_or_else(|| AppError::UndeclaredLink(id.to_owned()))?;
            url.and_then(|address| under_link(address, link))
                .map(|target| Approved::Open(target.as_str().to_owned()))
                .ok_or_else(|| AppError::AddressOutsideLink(id.to_owned()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Returns a valid manifest JSON with `field` set to `value`, or removed when `value` is null.
    fn manifest_with(field: &str, value: serde_json::Value) -> String {
        let mut manifest = serde_json::json!({
            "manifestVersion": 1,
            "id": "sample",
            "name": "Sample widget",
            "author": "Example author",
            "label": "Sample",
            "icon": "icons/sample.svg",
            "scope": "project",
            "commands": { "build": ["tool", "build"] },
            "links": { "docs": "https://example.com/docs/" }
        });
        if value.is_null() {
            manifest.as_object_mut().unwrap().remove(field);
        } else {
            manifest[field] = value;
        }
        manifest.to_string()
    }

    /// Gives the files served for every widget id in these tests.
    fn sample_files(_widget_id: &str) -> Vec<&'static str> {
        vec!["index.html", "icons/sample.svg", "icons/other.svg"]
    }

    /// Returns the manifest of the first test widget, `probe-a`.
    fn probe() -> Manifest {
        parse_manifest(include_str!("../widget-probe/probe-a.manifest.json")).unwrap()
    }

    #[test]
    fn a_valid_manifest_is_accepted() {
        let manifest = parse_manifest(&manifest_with("id", "sample".into())).unwrap();
        assert_eq!(manifest.id, "sample");
        assert_eq!(manifest.name, "Sample widget");
        assert_eq!(manifest.author, "Example author");
        assert_eq!(manifest.label, "Sample");
        assert_eq!(manifest.icon, "icons/sample.svg");
        assert_eq!(manifest.scope, WidgetScope::Project);
        assert_eq!(manifest.commands["build"], ["tool", "build"]);
        assert_eq!(manifest.links["docs"].as_str(), "https://example.com/docs/");
    }

    #[test]
    fn commands_and_links_may_be_empty_or_absent() {
        let empty = manifest_with("commands", serde_json::json!({}));
        assert!(parse_manifest(&empty).unwrap().commands.is_empty());
        let absent = manifest_with("links", serde_json::Value::Null);
        assert!(parse_manifest(&absent).unwrap().links.is_empty());
    }

    #[test]
    fn every_embedded_manifest_is_valid_and_known() {
        for source in embedded_manifests() {
            check_manifest(source, crate::widget_frame::served_paths).unwrap();
        }
        assert_eq!(known_widgets().len(), embedded_manifests().len());
        let ids: Vec<String> = known_widgets()
            .into_iter()
            .map(|widget| widget.id)
            .collect();
        assert_eq!(ids, ["github", "github-inbox", "probe-a", "probe-b"]);
    }

    #[test]
    fn invalid_json_is_refused() {
        assert!(matches!(
            parse_manifest("{ not json"),
            Err(ManifestError::Malformed(_))
        ));
    }

    #[test]
    fn an_unknown_field_is_refused() {
        let source = manifest_with("permissions", serde_json::json!(["all"]));
        assert!(matches!(
            parse_manifest(&source),
            Err(ManifestError::Malformed(message)) if message.contains("permissions")
        ));
    }

    #[test]
    fn a_missing_field_is_refused() {
        let source = manifest_with("author", serde_json::Value::Null);
        assert!(matches!(
            parse_manifest(&source),
            Err(ManifestError::Malformed(_))
        ));
    }

    #[test]
    fn another_manifest_version_is_refused() {
        let source = manifest_with("manifestVersion", 2.into());
        assert_eq!(
            parse_manifest(&source),
            Err(ManifestError::UnsupportedVersion(2))
        );
        assert_eq!(
            ManifestError::UnsupportedVersion(2).to_string(),
            "manifest version 2 is not supported: expected 1"
        );
    }

    #[test]
    fn a_widget_id_that_is_not_a_dns_label_is_refused() {
        let too_long = "a".repeat(64);
        for id in [
            "",
            "Probe",
            "-probe",
            "probe-",
            "pro_be",
            "pro.be",
            too_long.as_str(),
        ] {
            let source = manifest_with("id", id.into());
            assert_eq!(
                parse_manifest(&source),
                Err(ManifestError::InvalidId(id.to_owned())),
                "{id}"
            );
        }
        let longest = "a".repeat(63);
        for id in ["a", "0", "my-widget-2", longest.as_str()] {
            assert!(
                parse_manifest(&manifest_with("id", id.into())).is_ok(),
                "{id}"
            );
        }
    }

    #[test]
    fn a_command_id_that_is_not_a_dns_label_is_refused() {
        let source = manifest_with("commands", serde_json::json!({ "Build": ["tool"] }));
        assert_eq!(
            parse_manifest(&source),
            Err(ManifestError::InvalidCommandId("Build".to_owned()))
        );
    }

    #[test]
    fn a_link_id_that_is_not_a_dns_label_is_refused() {
        let source = manifest_with(
            "links",
            serde_json::json!({ "my docs": "https://example.com/" }),
        );
        assert_eq!(
            parse_manifest(&source),
            Err(ManifestError::InvalidLinkId("my docs".to_owned()))
        );
    }

    #[test]
    fn a_blank_name_is_refused() {
        for name in ["", "   "] {
            let source = manifest_with("name", name.into());
            assert_eq!(parse_manifest(&source), Err(ManifestError::BlankName));
        }
    }

    #[test]
    fn a_blank_author_is_refused() {
        for author in ["", "\t "] {
            let source = manifest_with("author", author.into());
            assert_eq!(parse_manifest(&source), Err(ManifestError::BlankAuthor));
        }
    }

    #[test]
    fn an_empty_command_line_is_refused() {
        let source = manifest_with("commands", serde_json::json!({ "build": [] }));
        assert_eq!(
            parse_manifest(&source),
            Err(ManifestError::EmptyCommandLine("build".to_owned()))
        );
    }

    #[test]
    fn a_command_line_with_an_empty_element_is_refused() {
        let source = manifest_with("commands", serde_json::json!({ "build": ["tool", ""] }));
        assert_eq!(
            parse_manifest(&source),
            Err(ManifestError::EmptyCommandArgument("build".to_owned()))
        );
    }

    #[test]
    fn a_link_that_is_not_a_valid_prefix_is_refused_with_its_problem() {
        for (address, problem) in [
            ("http://example.com/", LinkProblem::NotHttps),
            ("file:///etc/hosts", LinkProblem::NotHttps),
            ("javascript:alert(1)", LinkProblem::NotHttps),
            ("example.com/", LinkProblem::NotHttps),
            ("https://", LinkProblem::NoHost),
            ("https://user@example.com/", LinkProblem::UserInfo),
            ("https://:secret@example.com/", LinkProblem::UserInfo),
            ("https://example.com/docs/?page=1", LinkProblem::Query),
            ("https://example.com/docs/?", LinkProblem::Query),
            ("https://example.com/docs/#top", LinkProblem::Fragment),
            ("https://example.com/docs/#", LinkProblem::Fragment),
            (
                "https://example.com/docs",
                LinkProblem::PathNotEndingWithSlash,
            ),
            (
                "https://example.com/docs/index.html",
                LinkProblem::PathNotEndingWithSlash,
            ),
            ("https://example.com/a%2fb/", LinkProblem::EncodedSeparator),
            ("https://example.com/a%2Fb/", LinkProblem::EncodedSeparator),
            ("https://example.com/a%5cb/", LinkProblem::EncodedSeparator),
            ("https://example.com/a%5Cb/", LinkProblem::EncodedSeparator),
        ] {
            let source = manifest_with("links", serde_json::json!({ "docs": address }));
            assert_eq!(
                parse_manifest(&source),
                Err(ManifestError::InvalidLink("docs".to_owned(), problem)),
                "{address}"
            );
        }
    }

    #[test]
    fn a_link_prefix_may_have_a_port_and_is_kept_parsed() {
        for (address, parsed) in [
            ("https://example.com", "https://example.com/"),
            (
                "https://example.com:8443/docs/",
                "https://example.com:8443/docs/",
            ),
            (
                "https://EXAMPLE.com:443/a/../docs/",
                "https://example.com/docs/",
            ),
        ] {
            let source = manifest_with("links", serde_json::json!({ "docs": address }));
            let manifest = parse_manifest(&source).unwrap();
            assert_eq!(manifest.links["docs"].as_str(), parsed, "{address}");
        }
    }

    #[test]
    fn the_scope_is_project_or_global() {
        let global = manifest_with("scope", "global".into());
        assert_eq!(parse_manifest(&global).unwrap().scope, WidgetScope::Global);
    }

    #[test]
    fn a_missing_or_null_label_is_refused() {
        let absent = manifest_with("label", serde_json::Value::Null);
        assert_eq!(parse_manifest(&absent), Err(ManifestError::MissingLabel));
        let mut null: serde_json::Value = serde_json::from_str(&absent).unwrap();
        null["label"] = serde_json::Value::Null;
        assert_eq!(
            parse_manifest(&null.to_string()),
            Err(ManifestError::MissingLabel)
        );
    }

    #[test]
    fn a_blank_label_is_refused() {
        for label in ["", "  ", "\t"] {
            let source = manifest_with("label", label.into());
            assert_eq!(
                parse_manifest(&source),
                Err(ManifestError::BlankLabel),
                "{label:?}"
            );
        }
    }

    #[test]
    fn a_label_longer_than_eight_characters_is_refused() {
        let nine_emoji = "\u{1F4CA}".repeat(9);
        for label in ["Dashboard", "abcdefghi", nine_emoji.as_str()] {
            let source = manifest_with("label", label.into());
            assert_eq!(
                parse_manifest(&source),
                Err(ManifestError::LabelTooLong(label.to_owned())),
                "{label}"
            );
        }
    }

    #[test]
    fn a_label_of_one_to_eight_characters_is_accepted_whatever_their_bytes() {
        let eight_emoji = "\u{1F4CA}".repeat(8);
        for label in ["A", "Probe AB", eight_emoji.as_str(), "\u{E9}l\u{E9}phant"] {
            let source = manifest_with("label", label.into());
            assert_eq!(parse_manifest(&source).unwrap().label, label, "{label}");
        }
    }

    #[test]
    fn a_missing_or_null_icon_is_refused() {
        let absent = manifest_with("icon", serde_json::Value::Null);
        assert_eq!(parse_manifest(&absent), Err(ManifestError::MissingIcon));
        let mut null: serde_json::Value = serde_json::from_str(&absent).unwrap();
        null["icon"] = serde_json::Value::Null;
        assert_eq!(
            parse_manifest(&null.to_string()),
            Err(ManifestError::MissingIcon)
        );
    }

    #[test]
    fn an_icon_that_is_not_an_svg_file_is_refused() {
        for icon in ["", "icon.png", "icon.SVG", "icon.svg.png", ".svg", "icons/"] {
            let source = manifest_with("icon", icon.into());
            assert_eq!(
                parse_manifest(&source),
                Err(ManifestError::IconNotSvg(icon.to_owned())),
                "{icon}"
            );
        }
    }

    #[test]
    fn an_icon_with_a_character_outside_lowercase_digits_and_path_marks_is_refused() {
        for icon in ["my icon.svg", "icône.svg", "Icon.svg", "icons/A.svg", "a%20b.svg"] {
            let source = manifest_with("icon", icon.into());
            let reason = parse_manifest(&source)
                .err()
                .unwrap_or_else(|| panic!("{icon:?} was accepted"))
                .to_string();
            assert_eq!(
                reason,
                format!(
                    "the widget icon \"{icon}\" may hold only lowercase letters, digits, \".\", \"_\", \"-\" and \"/\""
                ),
                "{icon}"
            );
        }
    }

    #[test]
    fn an_icon_of_lowercase_letters_digits_and_path_marks_is_accepted() {
        for icon in ["icon.svg", "icons/a-b_c.1.svg"] {
            let source = manifest_with("icon", icon.into());
            assert_eq!(parse_manifest(&source).unwrap().icon, icon);
        }
    }

    #[test]
    fn an_icon_that_is_not_a_served_file_of_the_widget_is_refused() {
        for icon in [
            "missing.svg",
            "/icons/sample.svg",
            "icons/../icons/sample.svg",
        ] {
            let source = manifest_with("icon", icon.into());
            assert!(parse_manifest(&source).is_ok(), "{icon}");
            assert_eq!(
                check_manifest(&source, sample_files),
                Err(ManifestError::IconNotServed(icon.to_owned())),
                "{icon}"
            );
        }
    }

    #[test]
    fn an_icon_among_the_served_files_is_accepted() {
        let source = manifest_with("icon", "icons/other.svg".into());
        assert_eq!(
            check_manifest(&source, sample_files).unwrap().icon,
            "icons/other.svg"
        );
    }

    #[test]
    fn an_icon_is_checked_against_the_files_of_its_own_widget() {
        /// Serves the sample icon for widget `other` only.
        fn other_files(widget_id: &str) -> Vec<&'static str> {
            if widget_id == "other" {
                vec!["icons/sample.svg"]
            } else {
                Vec::new()
            }
        }
        let source = manifest_with("id", "sample".into());
        assert_eq!(
            check_manifest(&source, other_files),
            Err(ManifestError::IconNotServed("icons/sample.svg".to_owned()))
        );
    }

    #[test]
    fn a_widget_whose_icon_is_not_served_is_listed_refused() {
        let source = manifest_with("icon", "missing.svg".into());
        assert_eq!(
            list_widgets(&[&source], sample_files),
            [WidgetEntry::Refused {
                name: "Sample widget".to_owned(),
                reason: "the widget icon \"missing.svg\" is not a file of the widget".to_owned(),
            }]
        );
    }

    #[test]
    fn every_embedded_widget_has_its_label_and_a_served_icon() {
        let labels: Vec<(String, String)> = known_widgets()
            .into_iter()
            .map(|widget| (widget.label, widget.icon))
            .collect();
        assert_eq!(
            labels,
            [
                ("PRs".to_owned(), "icon.svg".to_owned()),
                ("My PRs".to_owned(), "icon.svg".to_owned()),
                ("Probe A".to_owned(), "icon.svg".to_owned()),
                ("Probe B".to_owned(), "icon.svg".to_owned())
            ]
        );
    }

    #[test]
    fn a_manifest_without_scope_is_refused() {
        let source = manifest_with("scope", serde_json::Value::Null);
        assert_eq!(parse_manifest(&source), Err(ManifestError::MissingScope));
    }

    #[test]
    fn an_unknown_scope_is_refused() {
        let source = manifest_with("scope", "team".into());
        assert_eq!(
            parse_manifest(&source),
            Err(ManifestError::UnknownScope("team".to_owned()))
        );
    }

    #[test]
    fn a_scope_in_another_case_is_refused() {
        let source = manifest_with("scope", "Project".into());
        assert_eq!(
            parse_manifest(&source),
            Err(ManifestError::UnknownScope("Project".to_owned()))
        );
    }

    #[test]
    fn a_null_scope_is_refused_as_missing() {
        let source = manifest_with("scope", "project".into()).replace("\"project\"", "null");
        assert_eq!(parse_manifest(&source), Err(ManifestError::MissingScope));
    }

    #[test]
    fn a_scope_that_is_not_a_string_is_refused() {
        let source = manifest_with("scope", 1.into());
        assert!(matches!(
            parse_manifest(&source),
            Err(ManifestError::Malformed(_))
        ));
    }

    #[test]
    fn the_embedded_widgets_are_github_and_a_probe_in_projects_and_the_github_inbox_and_a_probe_global() {
        let scopes: Vec<(String, WidgetScope)> = known_widgets()
            .into_iter()
            .map(|widget| (widget.id, widget.scope))
            .collect();
        assert_eq!(
            scopes,
            [
                ("github".to_owned(), WidgetScope::Project),
                ("github-inbox".to_owned(), WidgetScope::Global),
                ("probe-a".to_owned(), WidgetScope::Project),
                ("probe-b".to_owned(), WidgetScope::Global)
            ]
        );
    }

    #[test]
    fn the_github_widget_runs_only_the_open_pull_request_list_and_opens_only_github() {
        let github = parse_manifest(include_str!("../widget-github/manifest.json")).unwrap();
        assert_eq!(github.id, "github");
        let commands: Vec<(&str, Vec<&str>)> = github
            .commands
            .iter()
            .map(|(id, line)| (id.as_str(), line.iter().map(String::as_str).collect()))
            .collect();
        assert_eq!(
            commands,
            [(
                "prs",
                vec![
                    "gh",
                    "pr",
                    "list",
                    "--state",
                    "open",
                    "--json",
                    "number,title,author,url,statusCheckRollup"
                ]
            )]
        );
        let links: Vec<(&str, &str)> = github
            .links
            .iter()
            .map(|(id, url)| (id.as_str(), url.as_str()))
            .collect();
        assert_eq!(links, [("github", "https://github.com/")]);
    }

    #[test]
    fn the_github_inbox_widget_runs_only_the_two_searches_and_the_login_and_opens_only_github() {
        let inbox = parse_manifest(include_str!("../widget-github-inbox/manifest.json")).unwrap();
        assert_eq!(inbox.id, "github-inbox");
        assert_eq!(inbox.name, "My pull requests");
        assert_eq!(inbox.label, "My PRs");
        assert_eq!(inbox.scope, WidgetScope::Global);
        let commands: Vec<(&str, Vec<&str>)> = inbox
            .commands
            .iter()
            .map(|(id, line)| (id.as_str(), line.iter().map(String::as_str).collect()))
            .collect();
        let search = |filter: &'static str| {
            vec![
                "gh",
                "search",
                "prs",
                filter,
                "@me",
                "--state",
                "open",
                "--limit",
                "100",
                "--json",
                "number,title,repository,author,assignees,url",
            ]
        };
        assert_eq!(
            commands,
            [
                ("inbox", search("--involves")),
                ("login", vec!["gh", "api", "user", "--jq", ".login"]),
                ("review", search("--review-requested")),
            ]
        );
        let links: Vec<(&str, &str)> = inbox
            .links
            .iter()
            .map(|(id, url)| (id.as_str(), url.as_str()))
            .collect();
        assert_eq!(links, [("github", "https://github.com/")]);
    }

    #[test]
    fn the_list_keeps_the_order_and_tells_ready_from_refused() {
        let ready = manifest_with("scope", "global".into());
        let refused = manifest_with("scope", "team".into());
        assert_eq!(
            list_widgets(&[&ready, &refused, "not json"], sample_files),
            [
                WidgetEntry::Ready {
                    id: "sample".to_owned(),
                    name: "Sample widget".to_owned(),
                    label: "Sample".to_owned(),
                    icon: "icons/sample.svg".to_owned(),
                    scope: WidgetScope::Global,
                },
                WidgetEntry::Refused {
                    name: "Sample widget".to_owned(),
                    reason: "the widget scope \"team\" must be \"project\" or \"global\""
                        .to_owned(),
                },
                WidgetEntry::Refused {
                    name: UNNAMED_WIDGET.to_owned(),
                    reason: ManifestError::Malformed(
                        serde_json::from_str::<serde_json::Value>("not json")
                            .unwrap_err()
                            .to_string()
                    )
                    .to_string(),
                },
            ]
        );
    }

    #[test]
    fn a_refused_widget_without_a_readable_name_is_unnamed() {
        for name in [
            serde_json::json!("  "),
            serde_json::json!(3),
            serde_json::Value::Null,
        ] {
            let mut source: serde_json::Value =
                serde_json::from_str(&manifest_with("name", name.clone())).unwrap();
            source["manifestVersion"] = 2.into();
            let listed = list_widgets(&[&source.to_string()], sample_files);
            assert!(
                matches!(&listed[..], [WidgetEntry::Refused { name, .. }] if name == UNNAMED_WIDGET),
                "{name}"
            );
        }
    }

    #[test]
    fn a_listed_widget_serializes_with_its_status() {
        let ready = WidgetEntry::Ready {
            id: "probe-a".to_owned(),
            name: "Widget probe A".to_owned(),
            label: "Probe A".to_owned(),
            icon: "icon.svg".to_owned(),
            scope: WidgetScope::Project,
        };
        assert_eq!(
            serde_json::to_value(ready).unwrap(),
            serde_json::json!({
                "status": "ready",
                "id": "probe-a",
                "name": "Widget probe A",
                "label": "Probe A",
                "icon": "icon.svg",
                "scope": "project"
            })
        );
        let refused = WidgetEntry::Refused {
            name: UNNAMED_WIDGET.to_owned(),
            reason: "the widget scope is missing".to_owned(),
        };
        assert_eq!(
            serde_json::to_value(refused).unwrap(),
            serde_json::json!({
                "status": "refused",
                "name": "Unnamed widget",
                "reason": "the widget scope is missing"
            })
        );
    }

    #[test]
    fn every_embedded_widget_is_listed_ready() {
        let ids: Vec<String> = embedded_widget_list()
            .into_iter()
            .filter_map(|entry| match entry {
                WidgetEntry::Ready { id, .. } => Some(id),
                WidgetEntry::Refused { .. } => None,
            })
            .collect();
        assert_eq!(ids, ["github", "github-inbox", "probe-a", "probe-b"]);
    }

    #[test]
    fn every_manifest_refusal_says_why_and_names_what_is_wrong() {
        let label =
            "1 to 63 lowercase letters, digits or hyphens, not starting or ending with a hyphen";
        for (refusal, reason) in [
            (
                ManifestError::Malformed("expected value".to_owned()),
                "the manifest is malformed: expected value".to_owned(),
            ),
            (
                ManifestError::InvalidId("Bad".to_owned()),
                format!("the widget id \"Bad\" must be {label}"),
            ),
            (
                ManifestError::InvalidCommandId("Run".to_owned()),
                format!("the command id \"Run\" must be {label}"),
            ),
            (
                ManifestError::InvalidLinkId("Doc".to_owned()),
                format!("the link id \"Doc\" must be {label}"),
            ),
            (
                ManifestError::BlankName,
                "the widget name must not be blank".to_owned(),
            ),
            (
                ManifestError::BlankAuthor,
                "the widget author must not be blank".to_owned(),
            ),
            (
                ManifestError::MissingLabel,
                "the widget label is missing".to_owned(),
            ),
            (
                ManifestError::BlankLabel,
                "the widget label must not be blank".to_owned(),
            ),
            (
                ManifestError::LabelTooLong("Dashboard".to_owned()),
                "the widget label \"Dashboard\" must be at most 8 characters".to_owned(),
            ),
            (
                ManifestError::MissingIcon,
                "the widget icon is missing".to_owned(),
            ),
            (
                ManifestError::IconNotSvg("icon.png".to_owned()),
                "the widget icon \"icon.png\" must be an .svg file".to_owned(),
            ),
            (
                ManifestError::IconInvalidCharacter("My icon.svg".to_owned()),
                "the widget icon \"My icon.svg\" may hold only lowercase letters, digits, \".\", \"_\", \"-\" and \"/\"".to_owned(),
            ),
            (
                ManifestError::IconNotServed("missing.svg".to_owned()),
                "the widget icon \"missing.svg\" is not a file of the widget".to_owned(),
            ),
            (
                ManifestError::MissingScope,
                "the widget scope is missing".to_owned(),
            ),
            (
                ManifestError::UnknownScope("team".to_owned()),
                "the widget scope \"team\" must be \"project\" or \"global\"".to_owned(),
            ),
            (
                ManifestError::EmptyCommandLine("build".to_owned()),
                "the command \"build\" has an empty command line".to_owned(),
            ),
            (
                ManifestError::EmptyCommandArgument("build".to_owned()),
                "the command \"build\" has an empty element in its command line".to_owned(),
            ),
            (
                ManifestError::InvalidLink("docs".to_owned(), LinkProblem::NotHttps),
                "the link \"docs\" must be an https:// address".to_owned(),
            ),
            (
                ManifestError::InvalidLink("docs".to_owned(), LinkProblem::NoHost),
                "the link \"docs\" must have a host".to_owned(),
            ),
            (
                ManifestError::InvalidLink("docs".to_owned(), LinkProblem::UserInfo),
                "the link \"docs\" must not hold a user name or password".to_owned(),
            ),
            (
                ManifestError::InvalidLink("docs".to_owned(), LinkProblem::Query),
                "the link \"docs\" must not hold a query".to_owned(),
            ),
            (
                ManifestError::InvalidLink("docs".to_owned(), LinkProblem::Fragment),
                "the link \"docs\" must not hold a fragment".to_owned(),
            ),
            (
                ManifestError::InvalidLink("docs".to_owned(), LinkProblem::PathNotEndingWithSlash),
                "the link \"docs\" must have a path ending with /".to_owned(),
            ),
            (
                ManifestError::InvalidLink("docs".to_owned(), LinkProblem::EncodedSeparator),
                "the link \"docs\" must not hold an encoded / or \\ in its path".to_owned(),
            ),
        ] {
            assert_eq!(refusal.to_string(), reason);
        }
    }

    #[test]
    fn a_request_from_an_unknown_widget_is_refused() {
        let refusal =
            check_request(&[probe()], "other", RequestKind::Run, "echo", None).unwrap_err();
        assert_eq!(refusal, AppError::UnknownWidget("other".to_owned()));
        assert_eq!(refusal.to_string(), "no widget with id \"other\"");
    }

    #[test]
    fn running_an_undeclared_command_is_refused() {
        let refusal =
            check_request(&[probe()], "probe-a", RequestKind::Run, "home", None).unwrap_err();
        assert_eq!(refusal, AppError::UndeclaredCommand("home".to_owned()));
        assert_eq!(
            refusal.to_string(),
            "the widget declares no command \"home\""
        );
    }

    #[test]
    fn opening_an_undeclared_link_is_refused() {
        let refusal = check_request(
            &[probe()],
            "probe-a",
            RequestKind::Open,
            "echo",
            Some("https://example.com/"),
        )
        .unwrap_err();
        assert_eq!(refusal, AppError::UndeclaredLink("echo".to_owned()));
        assert_eq!(refusal.to_string(), "the widget declares no link \"echo\"");
    }

    #[test]
    fn a_declared_command_runs_exactly_its_manifest_line() {
        assert_eq!(
            check_request(&[probe()], "probe-a", RequestKind::Run, "echo", None),
            Ok(Approved::Run(vec![
                "cmd".to_owned(),
                "/c".to_owned(),
                "echo".to_owned(),
                "hi".to_owned()
            ]))
        );
    }

    #[test]
    fn a_declared_command_of_a_global_widget_is_approved_like_one_of_a_project_widget() {
        let global = parse_manifest(include_str!("../widget-probe/probe-b.manifest.json")).unwrap();
        assert_eq!(global.scope, WidgetScope::Global);
        let line = global.commands["echo"].clone();
        assert_eq!(
            check_request(&[global], "probe-b", RequestKind::Run, "echo", None),
            Ok(Approved::Run(line))
        );
    }

    #[test]
    fn a_declared_link_opens_the_parsed_address() {
        for (url, opened) in [
            ("https://example.com/", "https://example.com/"),
            (
                "https://example.com/widgets/probe?tab=1#top",
                "https://example.com/widgets/probe?tab=1#top",
            ),
            ("https://EXAMPLE.com:443/a", "https://example.com/a"),
        ] {
            assert_eq!(
                check_request(&[probe()], "probe-a", RequestKind::Open, "home", Some(url)),
                Ok(Approved::Open(opened.to_owned())),
                "{url}"
            );
        }
    }

    #[test]
    fn the_address_opened_is_the_parsed_one_not_the_one_received() {
        assert_eq!(
            check_request(
                &[widget_with_link("https://github.com/")],
                "sample",
                RequestKind::Open,
                "code",
                Some("https://github.com/a/../b/"),
            ),
            Ok(Approved::Open("https://github.com/b/".to_owned()))
        );
    }

    /// Returns a widget whose link `code` is the prefix `prefix`.
    fn widget_with_link(prefix: &str) -> Manifest {
        let source = manifest_with("links", serde_json::json!({ "code": prefix }));
        parse_manifest(&source).unwrap()
    }

    /// Checks opening `url` under link `code` of a widget whose link `code` is
    /// `prefix`: the refusal, or `None` when the address is allowed.
    fn open(prefix: &str, url: Option<&str>) -> Option<AppError> {
        check_request(
            &[widget_with_link(prefix)],
            "sample",
            RequestKind::Open,
            "code",
            url,
        )
        .err()
    }

    #[test]
    fn an_address_under_the_link_is_allowed() {
        for url in [
            "https://github.com/org/",
            "https://github.com/org/repo/issues",
            "https://github.com/org/my%20repo/",
            "https://GitHub.com:443/org/repo",
            "https://github.com/org/a/../repo/",
            "https://github.com/org/repo?q=1#top",
        ] {
            assert_eq!(open("https://github.com/org/", Some(url)), None, "{url}");
        }
    }

    #[test]
    fn an_address_outside_the_link_is_refused() {
        for url in [
            "https://github.com/org-other/x",
            "https://github.com/org",
            "https://github.com/",
            "https://github.com.evil.com/org/",
            "https://evil.com/github.com/org/",
            "https://github.com:8443/org/",
            "https://user@github.com/org/",
            "https://user:secret@github.com/org/",
            "https://github.com/org/../other/",
            "https://github.com/org/%2e%2e/other/",
            "https://github.com/org/.%2E/other/",
            "https://github.com/org/..%2fx",
            "https://github.com/org/..%2Fx",
            "https://github.com/org/..%5Cx",
            "https://github.com/org/..%5cx",
            "http://github.com/org/",
            "javascript:alert(1)",
            "github.com/org/",
            "",
        ] {
            let refusal = open("https://github.com/org/", Some(url)).unwrap();
            assert_eq!(
                refusal,
                AppError::AddressOutsideLink("code".to_owned()),
                "{url}"
            );
            assert_eq!(
                refusal.to_string(),
                "the address is outside the link \"code\""
            );
        }
    }

    #[test]
    fn an_address_outside_a_link_with_a_port_is_refused() {
        let prefix = "https://example.com:8443/docs/";
        assert_eq!(open(prefix, Some("https://example.com:8443/docs/a")), None);
        for url in [
            "https://example.com/docs/a",
            "https://example.com:9443/docs/a",
        ] {
            assert_eq!(
                open(prefix, Some(url)),
                Some(AppError::AddressOutsideLink("code".to_owned())),
                "{url}"
            );
        }
    }

    #[test]
    fn opening_a_link_without_an_address_is_refused() {
        assert_eq!(
            open("https://github.com/org/", None),
            Some(AppError::AddressOutsideLink("code".to_owned()))
        );
    }

    #[test]
    fn a_backslash_is_read_as_a_slash_before_the_prefix_is_compared() {
        assert_eq!(
            open(
                "https://github.com/org/",
                Some("https://github.com\\org\\repo")
            ),
            None
        );
        for url in [
            "https://github.com/org\\..\\other/",
            "https://github.com/org/..\\other/",
        ] {
            assert_eq!(
                open("https://github.com/org/", Some(url)),
                Some(AppError::AddressOutsideLink("code".to_owned())),
                "{url}"
            );
        }
    }

    #[test]
    fn an_encoded_slash_outside_the_path_does_not_refuse_the_address() {
        for url in [
            "https://github.com/org/repo?next=%2Fother",
            "https://github.com/org/repo#%5Cother",
        ] {
            assert_eq!(open("https://github.com/org/", Some(url)), None, "{url}");
        }
    }

    #[test]
    fn a_link_on_the_root_path_allows_every_path_of_its_host_only() {
        for url in ["https://example.com/", "https://example.com/any/path"] {
            assert_eq!(open("https://example.com", Some(url)), None, "{url}");
        }
        assert_eq!(
            open("https://example.com", Some("https://other.example.com/")),
            Some(AppError::AddressOutsideLink("code".to_owned()))
        );
    }

    #[test]
    fn running_a_declared_command_ignores_an_address() {
        assert_eq!(
            check_request(
                &[probe()],
                "probe-a",
                RequestKind::Run,
                "echo",
                Some("https://evil.example/")
            ),
            check_request(&[probe()], "probe-a", RequestKind::Run, "echo", None)
        );
    }

    #[test]
    fn the_request_kind_is_read_from_its_lowercase_name() {
        let kinds: Vec<RequestKind> = serde_json::from_str(r#"["run", "open"]"#).unwrap();
        assert_eq!(kinds, [RequestKind::Run, RequestKind::Open]);
        assert!(serde_json::from_str::<RequestKind>(r#""exec""#).is_err());
    }

    #[test]
    fn every_build_compiles_the_widgets_and_their_commands_and_only_a_development_build_the_probes() {
        let lib = include_str!("lib.rs").replace("\r\n", "\n");
        assert!(lib.contains("\nmod widgets;"));
        assert!(!lib.contains("#[cfg(debug_assertions)]\nmod widgets;"));
        for command in ["widget_request", "widget_list"] {
            let registered = format!("\n            commands::{command},");
            assert!(lib.contains(&registered), "{command}");
            assert!(
                !lib.contains(&format!("#[cfg(debug_assertions)]{registered}")),
                "{command}"
            );
        }
        let commands = include_str!("commands.rs").replace("\r\n", "\n");
        assert!(commands.contains("\n#[tauri::command]\npub async fn widget_request("));
        assert!(commands.contains("\n#[tauri::command]\npub fn widget_list("));
        assert!(!commands.contains("#[cfg(debug_assertions)]\n#[tauri::command]\npub async fn widget_request("));
        assert!(!commands.contains("#[cfg(debug_assertions)]\n#[tauri::command]\npub fn widget_list("));
        let widgets = include_str!("widgets.rs").replace("\r\n", "\n");
        assert!(widgets.contains(
            "#[cfg(any(debug_assertions, test))]\nconst TEST_MANIFESTS: &[&str] = &[\n    include_str!(\"../widget-probe/probe-a"
        ));
        assert!(widgets.contains(
            "#[cfg(not(any(debug_assertions, test)))]\nconst TEST_MANIFESTS: &[&str] = &[];"
        ));
        let ids: Vec<String> = BUNDLED_MANIFESTS
            .iter()
            .map(|source| parse_manifest(source).unwrap().id)
            .collect();
        assert_eq!(ids, ["github", "github-inbox"]);
    }
}
