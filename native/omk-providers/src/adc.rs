//! Google Application Default Credentials. Every kind of credential becomes the same thing: a
//! chain of HTTP hops, each trading the token before it, whose last token authorizes the call.
//! Discovery and request bytes follow google-auth-library 10.6.2 and gcp-metadata 8.1.2
//! (Apache-2.0; behavior only, no code copied) as recorded in
//! `tests/fixtures/google-vertex-adc.json`. The environment arrives through `env`. The files read
//! are those it leads to and the machine's BIOS vendor name.
mod hop;
mod tokens;
mod wire;

pub(crate) use hop::Token;
pub use tokens::Tokens;
pub(crate) use wire::Wire;
#[cfg(test)]
pub(crate) use {
    hop::{Answer, Request},
    tokens::BACKOFF_MS,
    wire::Fetch,
};

use crate::{auth::Secret, transport};
use hop::{Hop, SCOPE, basic, subject_token};
use reqwest::Url;
use serde_json::Value;
use std::{
    fmt,
    path::{Path, PathBuf},
};

const MAX_FILE_BYTES: u64 = 1024 * 1024;
const BIOS_VENDOR: &str = "/sys/class/dmi/id/bios_vendor";
const IAM: &str = "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts";
const DEFAULT_LIFETIME_S: u64 = 3600;

/// Carries no file content, path or server text: only what went wrong.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    MissingProject,
    MissingLocation,
    /// No credential file, and no metadata server answered.
    NotFound,
    /// The file is absent, not a regular file or over 1 MiB.
    Unreadable,
    /// A setting that is absent, empty, of the wrong type or unsafe to put in a request.
    Invalid(&'static str),
    /// A credential google-auth-library supports and this crate does not.
    Unsupported(&'static str),
    /// Something other than Google's metadata server answered.
    Impostor,
    /// The endpoint refused; `code` is a known OAuth or Google API error name.
    Rejected {
        status: u16,
        code: Option<&'static str>,
    },
    /// A successful answer without a usable token.
    NoToken,
    Transport(transport::Error),
}
impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingProject => f.write_str(
                "Vertex AI requires a project ID. Set GOOGLE_CLOUD_PROJECT/GCLOUD_PROJECT or pass project in options.",
            ),
            Self::MissingLocation => f.write_str(
                "Vertex AI requires a location. Set GOOGLE_CLOUD_LOCATION or pass location in options.",
            ),
            Self::NotFound => f.write_str(
                "Could not load the default credentials. Set GOOGLE_APPLICATION_CREDENTIALS or run `gcloud auth application-default login`.",
            ),
            Self::Unreadable => {
                f.write_str("a Google credential file is missing, not a regular file or over 1 MiB")
            }
            Self::Invalid(name) => write!(f, "missing or invalid Google credential setting: {name}"),
            Self::Unsupported(kind) => write!(f, "unsupported Google credential: {kind}"),
            Self::Impostor => f.write_str("the metadata server did not identify itself as Google"),
            Self::Rejected { status, code } => {
                write!(f, "Google credential request failed with status code {status}")?;
                match code {
                    Some("invalid_rapt") => f.write_str(
                        " (invalid_rapt). Log in again with `gcloud auth application-default login`.",
                    ),
                    Some(code) => write!(f, " ({code})"),
                    None => Ok(()),
                }
            }
            Self::NoToken => f.write_str("the Google credential response had no usable token"),
            Self::Transport(transport::Error::Cancelled) => f.write_str("Request was aborted"),
            Self::Transport(transport::Error::Deadline) => {
                f.write_str("Google credential request timed out")
            }
            Self::Transport(transport::Error::Network | transport::Error::Idle) => {
                f.write_str("Google credential request failed: network error")
            }
            Self::Transport(error) => write!(f, "Google credential request failed: {error}"),
        }
    }
}
impl std::error::Error for Error {}
impl From<transport::Error> for Error {
    fn from(error: transport::Error) -> Self {
        Self::Transport(error)
    }
}

/// A discovered credential. Equality is what lets `Tokens` reuse a token: another login, key or
/// quota project is another credential.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Credentials {
    hops: Vec<Hop>,
    /// Billed for quota instead of the project that owns the credential.
    pub(crate) quota_project: Option<String>,
}

impl Credentials {
    /// `GOOGLE_APPLICATION_CREDENTIALS`, then the file `gcloud auth application-default login`
    /// writes, then the metadata server. A variable naming a bad file never falls through.
    pub(crate) fn discover(env: impl Fn(&str) -> Option<String>) -> Result<Self, Error> {
        let set = |name: &str| env(name).filter(|value| !value.is_empty());
        let file = set("GOOGLE_APPLICATION_CREDENTIALS")
            .or_else(|| set("google_application_credentials"))
            .map(PathBuf::from)
            .or_else(|| gcloud_file(&set, cfg!(windows)).filter(|path| path.exists()));
        let mut found = match file {
            Some(path) => {
                let json: Value =
                    serde_json::from_str(&read(&path)?).map_err(|_| Error::Invalid("JSON"))?;
                Self {
                    hops: chain(&json)?,
                    quota_project: text(&json, "quota_project_id")?,
                }
            }
            None => Self {
                hops: vec![metadata(&set, std::fs::read_to_string(BIOS_VENDOR).ok())?],
                quota_project: None,
            },
        };
        if let Some(project) = set("GOOGLE_CLOUD_QUOTA_PROJECT") {
            found.quota_project = Some(project);
        }
        Ok(found)
    }
}

fn gcloud_file(set: &impl Fn(&str) -> Option<String>, windows: bool) -> Option<PathBuf> {
    let root = if windows {
        PathBuf::from(set("APPDATA")?)
    } else {
        Path::new(&set("HOME")?).join(".config")
    };
    Some(
        root.join("gcloud")
            .join("application_default_credentials.json"),
    )
}

/// UTF-8 with replacement, as Node's stream decoder reads it.
fn read(path: &Path) -> Result<String, Error> {
    let unreadable = |_| Error::Unreadable;
    let metadata = std::fs::metadata(path).map_err(unreadable)?;
    if !metadata.is_file() || metadata.len() > MAX_FILE_BYTES {
        return Err(Error::Unreadable);
    }
    let bytes = std::fs::read(path).map_err(unreadable)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// The attached service account. gcp-metadata asks the server whether it exists before asking it
/// for a token; here the token request is that question.
fn metadata(
    set: &impl Fn(&str) -> Option<String>,
    bios_vendor: Option<String>,
) -> Result<Hop, Error> {
    let detection = set("METADATA_SERVER_DETECTION").map(|v| v.trim().to_lowercase());
    let resident = ["CLOUD_RUN_JOB", "FUNCTION_NAME", "K_SERVICE"]
        .iter()
        .any(|name| set(name).is_some())
        || bios_vendor.is_some_and(|vendor| vendor.contains("Google"))
        || match detection.as_deref() {
            None | Some("ping-only") => false,
            Some("assume-present") => true,
            Some("none" | "bios-only") => return Err(Error::NotFound),
            Some(_) => return Err(Error::Invalid("METADATA_SERVER_DETECTION")),
        };
    let host = set("GCE_METADATA_IP")
        .or_else(|| set("GCE_METADATA_HOST"))
        .unwrap_or_else(|| "169.254.169.254".into());
    let base = if host.starts_with("http://") || host.starts_with("https://") {
        host
    } else {
        format!("http://{host}")
    };
    let mut url = Url::parse(&base)
        .and_then(|url| url.join("/computeMetadata/v1/instance/service-accounts/default/token"))
        .map_err(|_| Error::Invalid("GCE_METADATA_HOST"))?;
    url.query_pairs_mut().append_pair("scopes", SCOPE);
    Ok(Hop::Metadata {
        url: url.into(),
        resident,
    })
}

/// The hops a credential file stands for. As in google-auth-library, an unknown or missing type
/// is a service account key.
fn chain(json: &Value) -> Result<Vec<Hop>, Error> {
    if text(json, "universe_domain")?.is_some_and(|domain| domain != "googleapis.com") {
        return Err(Error::Unsupported("universe_domain"));
    }
    match json["type"].as_str() {
        Some("authorized_user") => Ok(vec![Hop::User {
            client_id: need(json, "client_id")?,
            client_secret: Secret(need(json, "client_secret")?),
            refresh_token: Secret(need(json, "refresh_token")?),
        }]),
        Some("impersonated_service_account") => {
            let source = &json["source_credentials"];
            if !source.is_object() {
                return Err(Error::Invalid("source_credentials"));
            }
            let url = need(json, "service_account_impersonation_url")?;
            let account =
                principal(&url).ok_or(Error::Invalid("service_account_impersonation_url"))?;
            let mut hops = chain(source)?;
            hops.push(Hop::Impersonate {
                url: format!("{IAM}/{account}:generateAccessToken"),
                delegates: Some(delegates(json)?),
                lifetime_s: DEFAULT_LIFETIME_S,
                quota_project: text(source, "quota_project_id")?,
            });
            Ok(hops)
        }
        Some("external_account") => federated(json),
        Some("external_account_authorized_user") => Ok(vec![Hop::Workforce {
            url: google_url(
                json,
                "token_url",
                "https://sts.googleapis.com/v1/oauthtoken",
            )?,
            client: basic(&need(json, "client_id")?, &need(json, "client_secret")?),
            refresh_token: Secret(need(json, "refresh_token")?),
        }]),
        _ => Ok(vec![Hop::Key {
            email: need(json, "client_email")?,
            pem: Secret(need(json, "private_key")?),
        }]),
    }
}

/// Workload and workforce identity: another provider's token, from a file or a URL.
fn federated(json: &Value) -> Result<Vec<Hop>, Error> {
    let source = &json["credential_source"];
    for (key, kind) in [
        ("environment_id", "AWS workload identity"),
        ("executable", "executable credential source"),
        ("certificate", "X.509 credential source"),
    ] {
        if !source[key].is_null() {
            return Err(Error::Unsupported(kind));
        }
    }
    let format = &source["format"];
    let field = match text(format, "type")?.as_deref() {
        None | Some("text") => None,
        Some("json") => Some(need(format, "subject_token_field_name")?),
        Some(_) => return Err(Error::Invalid("credential_source.format")),
    };
    let mut hops = Vec::new();
    let subject = match (text(source, "file")?, text(source, "url")?) {
        (Some(path), None) => Some(subject_token(&read(Path::new(&path))?, field.as_deref())?),
        (None, Some(url)) => {
            hops.push(Hop::Subject {
                url,
                headers: headers(&source["headers"])?,
                field,
            });
            None
        }
        _ => return Err(Error::Invalid("credential_source")),
    };
    let audience = need(json, "audience")?;
    let billing = text(json, "workforce_pool_user_project")?;
    let workforce = audience.starts_with("//iam.googleapis.com/locations/")
        && audience.contains("/workforcePools/");
    if billing.is_some() && !workforce {
        return Err(Error::Invalid("workforce_pool_user_project"));
    }
    let client = match text(json, "client_id")? {
        Some(id) => Some(basic(
            &id,
            &text(json, "client_secret")?.unwrap_or_default(),
        )),
        None => None,
    };
    hops.push(Hop::Federate {
        url: google_url(json, "token_url", "https://sts.googleapis.com/v1/token")?,
        audience,
        subject_type: need(json, "subject_token_type")?,
        subject,
        billing: billing.filter(|_| client.is_none()),
        client,
    });
    let impersonation = "service_account_impersonation_url";
    if text(json, impersonation)?.is_some() {
        let lifetime = "token_lifetime_seconds";
        let lifetime_s = match &json["service_account_impersonation"][lifetime] {
            Value::Null => DEFAULT_LIFETIME_S,
            seconds => seconds
                .as_u64()
                .filter(|seconds| *seconds > 0)
                .ok_or(Error::Invalid(lifetime))?,
        };
        hops.push(Hop::Impersonate {
            url: google_url(json, impersonation, "")?,
            delegates: None,
            lifetime_s,
            quota_project: None,
        });
    }
    Ok(hops)
}

/// A string setting; null and empty count as absent, as they are falsy in Node.
fn text(json: &Value, key: &'static str) -> Result<Option<String>, Error> {
    match &json[key] {
        Value::Null => Ok(None),
        Value::String(value) => Ok(Some(value.clone()).filter(|value| !value.is_empty())),
        _ => Err(Error::Invalid(key)),
    }
}

fn need(json: &Value, key: &'static str) -> Result<String, Error> {
    text(json, key)?.ok_or(Error::Invalid(key))
}

/// An endpoint the file may override. google-auth-library follows it anywhere; a token only goes
/// to Google here, so a planted credential file cannot collect one.
fn google_url(json: &Value, key: &'static str, default: &str) -> Result<String, Error> {
    let url = text(json, key)?.unwrap_or_else(|| default.into());
    let google = Url::parse(&url).is_ok_and(|url| {
        url.scheme() == "https"
            && url
                .host_str()
                .is_some_and(|host| host.ends_with(".googleapis.com"))
    });
    google.then_some(url).ok_or(Error::Invalid(key))
}

/// The account in `…/<account>:generateAccessToken`.
fn principal(url: &str) -> Option<&str> {
    let url = url
        .strip_suffix(":generateAccessToken")
        .or_else(|| url.strip_suffix(":generateIdToken"))?;
    let (_, account) = url.rsplit_once('/')?;
    let plain = |b: u8| b.is_ascii_alphanumeric() || b"@.-_:%".contains(&b);
    (!account.is_empty() && account.len() <= 256 && account.bytes().all(plain)).then_some(account)
}

fn delegates(json: &Value) -> Result<Vec<String>, Error> {
    match &json["delegates"] {
        Value::Null => Ok(Vec::new()),
        list => serde_json::from_value(list.clone()).map_err(|_| Error::Invalid("delegates")),
    }
}

fn headers(json: &Value) -> Result<Vec<(String, Secret)>, Error> {
    let invalid = Error::Invalid("credential_source.headers");
    match json {
        Value::Null => Ok(Vec::new()),
        Value::Object(headers) => headers
            .iter()
            .map(|(name, value)| {
                let value = value.as_str().ok_or(invalid)?;
                Ok((name.clone(), Secret(value.into())))
            })
            .collect(),
        _ => Err(invalid),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn gcloud_keeps_its_file_under_appdata_on_windows_and_home_elsewhere() {
        let set = |name: &str| Some(format!("/{name}"));
        let tail = ["gcloud", "application_default_credentials.json"];
        let windows = tail
            .iter()
            .fold(PathBuf::from("/APPDATA"), |p, s| p.join(s));
        let unix = tail
            .iter()
            .fold(PathBuf::from("/HOME/.config"), |p, s| p.join(s));
        assert_eq!(gcloud_file(&set, true), Some(windows));
        assert_eq!(gcloud_file(&set, false), Some(unix));
        assert_eq!(gcloud_file(&|_| None, true), None);
        assert_eq!(gcloud_file(&|_| None, false), None);
    }

    #[test]
    fn a_credential_file_is_bounded_and_need_not_be_utf_8() {
        let path = std::env::temp_dir().join(format!("omk-adc-read-{}", std::process::id()));
        let discover = |bytes: &[u8]| {
            std::fs::write(&path, bytes).unwrap();
            let named = |name: &str| name == "GOOGLE_APPLICATION_CREDENTIALS";
            Credentials::discover(|name| named(name).then(|| path.to_str().unwrap().into())).err()
        };
        let over = discover(&vec![b' '; 1024 * 1024 + 1]);
        let utf16 = discover(b"\xff\xfe{\0}\0");
        std::fs::remove_file(&path).unwrap();
        assert_eq!(over, Some(Error::Unreadable));
        assert_eq!(utf16, Some(Error::Invalid("JSON")));
    }

    #[test]
    fn a_login_that_needs_a_new_sign_in_says_how() {
        let refused = |code| {
            let error = Error::Rejected { status: 400, code };
            error.to_string()
        };
        let login = "gcloud auth application-default login";
        assert!(refused(Some("invalid_rapt")).contains(login));
        assert!(!refused(Some("invalid_grant")).contains(login));
    }

    #[test]
    fn a_google_bios_marks_the_machine_as_google_cloud() {
        let resident = |vendor: &str| match metadata(&|_| None, Some(vendor.into())) {
            Ok(Hop::Metadata { resident, .. }) => resident,
            other => panic!("{other:?}"),
        };
        assert!(resident("Google\n"));
        assert!(!resident("Microsoft Corporation\n"));
    }

    fn workload() -> Value {
        json!({
            "type": "external_account",
            "audience": "//iam.googleapis.com/projects/1/x",
            "subject_token_type": "jwt",
            "credential_source": { "url": "https://identity.invalid" },
        })
    }

    #[test]
    fn a_token_never_goes_to_an_endpoint_outside_google() {
        let login = json!({
            "type": "external_account_authorized_user",
            "client_id": "c", "client_secret": "s", "refresh_token": "r",
        });
        let regional = "https://sts.us-east1.rep.googleapis.com/v1/token";
        for (json, key) in [
            (workload(), "token_url"),
            (workload(), "service_account_impersonation_url"),
            (login, "token_url"),
        ] {
            let with = |url: &str| {
                let mut json = json.clone();
                json[key] = url.into();
                chain(&json)
            };
            assert!(with(regional).is_ok(), "{key}");
            for url in [
                "https://attacker.invalid/v1/token",
                "https://googleapis.com.attacker.invalid/v1/token",
                "https://notgoogleapis.com/v1/token",
                "http://sts.googleapis.com/v1/token",
                "sts.googleapis.com",
            ] {
                assert_eq!(with(url), Err(Error::Invalid(key)), "{url}");
            }
        }
    }

    #[test]
    fn a_malformed_setting_is_named() {
        for (pointer, value, name) in [
            ("/audience", json!(1), "audience"),
            ("/subject_token_type", json!(""), "subject_token_type"),
            (
                "/credential_source",
                json!({"url": "u", "headers": []}),
                "credential_source.headers",
            ),
            (
                "/credential_source",
                json!({"url": "u", "headers": {"a": 1}}),
                "credential_source.headers",
            ),
        ] {
            let mut json = workload();
            *json.pointer_mut(pointer).unwrap() = value;
            assert_eq!(chain(&json), Err(Error::Invalid(name)));
        }
        for lifetime in [json!(0), json!(-1), json!("900")] {
            let mut json = workload();
            json["service_account_impersonation_url"] =
                format!("{IAM}/a:generateAccessToken").into();
            json["service_account_impersonation"] = json!({ "token_lifetime_seconds": lifetime });
            assert_eq!(chain(&json), Err(Error::Invalid("token_lifetime_seconds")));
        }
        let delegates = json!({ "delegates": ["a", 1] });
        assert_eq!(
            super::delegates(&delegates),
            Err(Error::Invalid("delegates"))
        );
    }

    #[test]
    fn an_impersonated_account_cannot_rewrite_the_request_path() {
        let url = |account: &str| format!("https://x.invalid/{account}:generateAccessToken");
        assert_eq!(principal(&url("a@p.iam")), Some("a@p.iam"));
        for account in ["", "a?b", "a#b", "a b", &"a".repeat(257)] {
            assert_eq!(principal(&url(account)), None, "{account}");
        }
    }

    #[test]
    fn unsupported_credentials_are_named() {
        let source = |key: &str| {
            let mut json = workload();
            json["credential_source"][key] = json!({});
            json
        };
        for (json, kind) in [
            (source("environment_id"), "AWS workload identity"),
            (source("executable"), "executable credential source"),
            (source("certificate"), "X.509 credential source"),
            (
                json!({"universe_domain": "example.goog"}),
                "universe_domain",
            ),
        ] {
            assert_eq!(chain(&json), Err(Error::Unsupported(kind)));
        }
    }
}
