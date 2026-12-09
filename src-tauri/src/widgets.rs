//! Widget manifests and the check of what a widget asks Cloître to do.
//!
//! Compiled into development builds only. The known widgets are the manifests
//! embedded in the binary: nothing is read from the disk.

use std::collections::BTreeMap;
use std::fmt;

use serde::Deserialize;

use crate::error::AppError;

/// The only manifest version this build reads.
pub const MANIFEST_VERSION: u64 = 1;

/// The manifests of the known widgets, embedded in the binary.
const EMBEDDED_MANIFESTS: &[&str] = &[
    include_str!("../widget-probe/probe-a.manifest.json"),
    include_str!("../widget-probe/probe-b.manifest.json"),
];

/// A widget manifest as written in its `manifest.json`, before validation.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RawManifest {
    manifest_version: u64,
    id: String,
    name: String,
    author: String,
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
    /// Declared command lines by command id: the program first, then its arguments, none empty.
    pub commands: BTreeMap<String, Vec<String>>,
    /// Declared `https://` addresses by link id.
    pub links: BTreeMap<String, String>,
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
    /// The command line of this command id has no element.
    EmptyCommandLine(String),
    /// The command line of this command id holds an empty element.
    EmptyCommandArgument(String),
    /// The address of this link id is not `https://` or has no host.
    InvalidLink(String),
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
            Self::EmptyCommandLine(id) => write!(f, "the command {id:?} has an empty command line"),
            Self::EmptyCommandArgument(id) => {
                write!(
                    f,
                    "the command {id:?} has an empty element in its command line"
                )
            }
            Self::InvalidLink(id) => {
                write!(f, "the link {id:?} must be an https:// address with a host")
            }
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

/// Tells whether `address` parses as an `https://` URL with a non-empty host.
fn is_https_with_host(address: &str) -> bool {
    url::Url::parse(address)
        .is_ok_and(|url| url.scheme() == "https" && url.host_str().is_some_and(|h| !h.is_empty()))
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
    for (id, address) in &raw.links {
        if !is_label(id) {
            return Err(ManifestError::InvalidLinkId(id.clone()));
        }
        if !is_https_with_host(address) {
            return Err(ManifestError::InvalidLink(id.clone()));
        }
    }
    Ok(Manifest {
        id: raw.id,
        name: raw.name,
        author: raw.author,
        commands: raw.commands,
        links: raw.links,
    })
}

/// Returns the manifests of the known widgets. An embedded manifest that does
/// not validate is left out; a test keeps every embedded manifest valid.
pub fn known_widgets() -> Vec<Manifest> {
    EMBEDDED_MANIFESTS
        .iter()
        .filter_map(|source| parse_manifest(source).ok())
        .collect()
}

/// What a widget asks Cloître to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RequestKind {
    /// Run a declared command.
    Run,
    /// Open a declared link.
    Open,
}

/// Checks a request of widget `widget_id` to run command `id` or open link `id`
/// against the manifests in `widgets`.
///
/// # Errors
/// Always refuses: [`AppError::UnknownWidget`], [`AppError::UndeclaredCommand`] or
/// [`AppError::UndeclaredLink`] when the manifest does not allow the request,
/// [`AppError::WidgetRequestNotAvailable`] when it does, since nothing is run nor
/// opened yet.
pub fn check_request(
    widgets: &[Manifest],
    widget_id: &str,
    kind: RequestKind,
    id: &str,
) -> Result<(), AppError> {
    let widget = widgets
        .iter()
        .find(|widget| widget.id == widget_id)
        .ok_or_else(|| AppError::UnknownWidget(widget_id.to_owned()))?;
    match kind {
        RequestKind::Run if !widget.commands.contains_key(id) => {
            Err(AppError::UndeclaredCommand(id.to_owned()))
        }
        RequestKind::Open if !widget.links.contains_key(id) => {
            Err(AppError::UndeclaredLink(id.to_owned()))
        }
        RequestKind::Run | RequestKind::Open => Err(AppError::WidgetRequestNotAvailable),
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
            "commands": { "build": ["tool", "build"] },
            "links": { "docs": "https://example.com/docs" }
        });
        if value.is_null() {
            manifest.as_object_mut().unwrap().remove(field);
        } else {
            manifest[field] = value;
        }
        manifest.to_string()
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
        assert_eq!(manifest.commands["build"], ["tool", "build"]);
        assert_eq!(manifest.links["docs"], "https://example.com/docs");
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
        for source in EMBEDDED_MANIFESTS {
            parse_manifest(source).unwrap();
        }
        assert_eq!(known_widgets().len(), EMBEDDED_MANIFESTS.len());
        let ids: Vec<String> = known_widgets()
            .into_iter()
            .map(|widget| widget.id)
            .collect();
        assert_eq!(ids, ["probe-a", "probe-b"]);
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
    fn a_link_that_is_not_https_with_a_host_is_refused() {
        for address in [
            "http://example.com/",
            "file:///etc/hosts",
            "javascript:alert(1)",
            "https://",
            "example.com",
        ] {
            let source = manifest_with("links", serde_json::json!({ "docs": address }));
            assert_eq!(
                parse_manifest(&source),
                Err(ManifestError::InvalidLink("docs".to_owned())),
                "{address}"
            );
        }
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
                ManifestError::EmptyCommandLine("build".to_owned()),
                "the command \"build\" has an empty command line".to_owned(),
            ),
            (
                ManifestError::EmptyCommandArgument("build".to_owned()),
                "the command \"build\" has an empty element in its command line".to_owned(),
            ),
            (
                ManifestError::InvalidLink("docs".to_owned()),
                "the link \"docs\" must be an https:// address with a host".to_owned(),
            ),
        ] {
            assert_eq!(refusal.to_string(), reason);
        }
    }

    #[test]
    fn a_request_from_an_unknown_widget_is_refused() {
        let refusal = check_request(&[probe()], "other", RequestKind::Run, "echo").unwrap_err();
        assert_eq!(refusal, AppError::UnknownWidget("other".to_owned()));
        assert_eq!(refusal.to_string(), "no widget with id \"other\"");
    }

    #[test]
    fn running_an_undeclared_command_is_refused() {
        let refusal = check_request(&[probe()], "probe-a", RequestKind::Run, "home").unwrap_err();
        assert_eq!(refusal, AppError::UndeclaredCommand("home".to_owned()));
        assert_eq!(
            refusal.to_string(),
            "the widget declares no command \"home\""
        );
    }

    #[test]
    fn opening_an_undeclared_link_is_refused() {
        let refusal = check_request(&[probe()], "probe-a", RequestKind::Open, "echo").unwrap_err();
        assert_eq!(refusal, AppError::UndeclaredLink("echo".to_owned()));
        assert_eq!(refusal.to_string(), "the widget declares no link \"echo\"");
    }

    #[test]
    fn a_declared_command_or_link_is_refused_as_not_available_yet() {
        for (kind, id) in [(RequestKind::Run, "echo"), (RequestKind::Open, "home")] {
            let refusal = check_request(&[probe()], "probe-a", kind, id).unwrap_err();
            assert_eq!(refusal, AppError::WidgetRequestNotAvailable);
            assert_eq!(refusal.to_string(), "not available yet");
        }
    }

    #[test]
    fn the_request_kind_is_read_from_its_lowercase_name() {
        let kinds: Vec<RequestKind> = serde_json::from_str(r#"["run", "open"]"#).unwrap();
        assert_eq!(kinds, [RequestKind::Run, RequestKind::Open]);
        assert!(serde_json::from_str::<RequestKind>(r#""exec""#).is_err());
    }

    #[test]
    fn only_a_development_build_compiles_the_widgets_and_their_request_command() {
        let lib = include_str!("lib.rs").replace("\r\n", "\n");
        assert!(lib.contains("#[cfg(debug_assertions)]\nmod widgets;"));
        assert!(lib.contains("#[cfg(debug_assertions)]\n            commands::widget_request,"));
        let commands = include_str!("commands.rs").replace("\r\n", "\n");
        assert!(
            commands
                .contains("#[cfg(debug_assertions)]\n#[tauri::command]\npub fn widget_request(")
        );
    }
}
