//! One HTTP request on the way to an access token: what it says and what its answer means. Pure,
//! so the bytes compare with a recording and nothing here can send them.
use super::Error;
use crate::{auth::Secret, transport};
use reqwest::{Url, header::HeaderMap};
use rustls::{
    SignatureScheme,
    crypto::ring::sign::any_supported_type,
    pki_types::{PrivateKeyDer, pem::PemObject},
};
use serde::Serialize;
use serde_json::Value;
use std::time::Duration;

pub(super) const SCOPE: &str = "https://www.googleapis.com/auth/cloud-platform";
/// google-auth-library posts here whatever a key file's `token_uri` says.
const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const ASSERTION_LIFETIME_S: u64 = 3600;
/// How long one attempt may take. google-auth-library waits forever; here the call that fetches a
/// token holds up the others, so a silent server must not.
const PATIENCE: Duration = Duration::from_secs(30);
/// How long a machine that may not be on Google Cloud waits for the metadata server.
const PROBE: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, PartialEq)]
pub(super) enum Hop {
    /// A gcloud user login.
    User {
        client_id: String,
        client_secret: Secret,
        refresh_token: Secret,
    },
    /// A service account key, as an RS256 assertion.
    Key { email: String, pem: Secret },
    /// The account attached to this machine. `resident` means the machine is known to be Google's.
    Metadata { url: String, resident: bool },
    /// An identity provider's token behind a URL.
    Subject {
        url: String,
        headers: Vec<(String, Secret)>,
        field: Option<String>,
    },
    /// Trades an identity provider's token at STS; without `subject`, the one from the last hop.
    Federate {
        url: String,
        audience: String,
        subject_type: String,
        subject: Option<Secret>,
        client: Option<Secret>,
        billing: Option<String>,
    },
    /// A workforce login.
    Workforce {
        url: String,
        client: Secret,
        refresh_token: Secret,
    },
    /// Mints a token for another service account.
    Impersonate {
        url: String,
        delegates: Option<Vec<String>>,
        lifetime_s: u64,
        quota_project: Option<String>,
    },
}

pub(crate) struct Request {
    pub url: String,
    pub headers: Vec<(String, Secret)>,
    /// Absent for GET.
    pub body: Option<String>,
    /// Bounds one attempt; the caller's deadline bounds them all.
    pub patience: Duration,
}

pub(crate) struct Answer {
    pub status: u16,
    pub headers: HeaderMap,
    pub body: Vec<u8>,
}
impl Answer {
    /// Google's metadata server signs every answer with this header.
    fn is_metadata(&self) -> bool {
        self.headers
            .get("metadata-flavor")
            .is_some_and(|flavor| flavor == "Google")
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Token {
    pub secret: Secret,
    /// Absent when the server did not say.
    pub expires_at_ms: Option<u64>,
}

impl Hop {
    pub(super) fn request(&self, last: Option<&Token>, now_ms: u64) -> Result<Request, Error> {
        let last = last.map_or("", |token| token.secret.expose());
        Ok(match self {
            Self::User {
                client_id,
                client_secret,
                refresh_token,
            } => form(
                TOKEN_URL,
                None,
                &[
                    ("refresh_token", refresh_token.expose()),
                    ("client_id", client_id),
                    ("client_secret", client_secret.expose()),
                    ("grant_type", "refresh_token"),
                ],
            ),
            Self::Key { email, pem } => form(
                TOKEN_URL,
                None,
                &[
                    ("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer"),
                    ("assertion", &assertion(email, pem, now_ms / 1000)?),
                ],
            ),
            Self::Metadata { url, resident } => Request {
                url: url.clone(),
                headers: vec![("metadata-flavor".into(), Secret("Google".into()))],
                body: None,
                patience: if *resident { PATIENCE } else { PROBE },
            },
            Self::Subject { url, headers, .. } => Request {
                url: url.clone(),
                headers: headers.clone(),
                body: None,
                patience: PATIENCE,
            },
            Self::Federate {
                url,
                audience,
                subject_type,
                subject,
                client,
                billing,
            } => {
                let subject = subject.as_ref().map_or(last, Secret::expose);
                let mut pairs = vec![
                    (
                        "grant_type",
                        "urn:ietf:params:oauth:grant-type:token-exchange",
                    ),
                    ("audience", audience),
                    ("scope", SCOPE),
                    (
                        "requested_token_type",
                        "urn:ietf:params:oauth:token-type:access_token",
                    ),
                    ("subject_token", subject),
                    ("subject_token_type", subject_type),
                ];
                let options = billing
                    .as_ref()
                    .map(|project| serde_json::json!({ "userProject": project }).to_string());
                if let Some(options) = &options {
                    pairs.push(("options", options));
                }
                form(url, client.as_ref(), &pairs)
            }
            Self::Workforce {
                url,
                client,
                refresh_token,
            } => form(
                url,
                Some(client),
                &[
                    ("grant_type", "refresh_token"),
                    ("refresh_token", refresh_token.expose()),
                ],
            ),
            Self::Impersonate {
                url,
                delegates,
                lifetime_s,
                quota_project,
            } => {
                let mint = Mint {
                    delegates: delegates.as_deref(),
                    scope: [SCOPE],
                    lifetime: format!("{lifetime_s}s"),
                };
                let mut headers = vec![
                    ("content-type".into(), Secret("application/json".into())),
                    ("authorization".into(), Secret(format!("Bearer {last}"))),
                ];
                if let Some(project) = quota_project {
                    headers.push(("x-goog-user-project".into(), Secret(project.clone())));
                }
                Request {
                    url: url.clone(),
                    headers,
                    body: Some(
                        serde_json::to_string(&mint).map_err(|_| Error::Invalid("delegates"))?,
                    ),
                    patience: PATIENCE,
                }
            }
        })
    }

    /// Reads the token out of a successful answer.
    pub(super) fn accept(&self, answer: &Answer, now_ms: u64) -> Result<Token, Error> {
        match self {
            Self::Subject { field, .. } => {
                let secret =
                    subject_token(&String::from_utf8_lossy(&answer.body), field.as_deref())?;
                return Ok(Token {
                    secret,
                    expires_at_ms: None,
                });
            }
            Self::Metadata { .. } if !answer.is_metadata() => return Err(Error::Impostor),
            _ => {}
        }
        let json: Value = serde_json::from_slice(&answer.body).map_err(|_| Error::NoToken)?;
        // A minted token lives as long as it was asked to; its `expireTime` is on Google's clock.
        let (name, seconds) = match self {
            Self::Impersonate { lifetime_s, .. } => ("accessToken", Some(*lifetime_s)),
            _ => ("access_token", json["expires_in"].as_u64()),
        };
        let token = json[name]
            .as_str()
            .filter(|token| !token.is_empty())
            .ok_or(Error::NoToken)?;
        Ok(Token {
            secret: Secret(token.into()),
            expires_at_ms: seconds.map(|s| now_ms.saturating_add(s.saturating_mul(1000))),
        })
    }

    /// google-auth-library's retries of a request nobody answered. A machine that may not be on
    /// Google Cloud asks its metadata server once.
    pub(super) fn silent_retries(&self) -> usize {
        match self {
            Self::Metadata {
                resident: false, ..
            } => 0,
            Self::Metadata { resident: true, .. } => 3,
            _ => 2,
        }
    }

    /// Whether there is no Google metadata server here, which was the last place to look. Other
    /// clouds answer at the same address, and refuse in their own ways.
    pub(super) fn is_absent(&self, outcome: &Result<Answer, transport::Error>) -> bool {
        let unsure = matches!(
            self,
            Self::Metadata {
                resident: false,
                ..
            }
        );
        unsure && !outcome.as_ref().is_ok_and(Answer::is_metadata)
    }
}

#[derive(Serialize)]
struct Mint<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    delegates: Option<&'a [String]>,
    scope: [&'static str; 1],
    lifetime: String,
}

/// A form body serialized as `URLSearchParams` does.
fn form(url: &str, client: Option<&Secret>, pairs: &[(&str, &str)]) -> Request {
    let mut form = Url::parse("https://form.invalid").expect("constant URL");
    form.query_pairs_mut().extend_pairs(pairs);
    let content_type = "application/x-www-form-urlencoded;charset=UTF-8";
    let mut headers = vec![("content-type".into(), Secret(content_type.into()))];
    if let Some(client) = client {
        headers.push(("authorization".into(), client.clone()));
    }
    Request {
        url: url.into(),
        headers,
        body: Some(form.query().unwrap_or_default().into()),
        patience: PATIENCE,
    }
}

/// The identity provider's token: the whole text, or one field of a JSON document.
pub(super) fn subject_token(text: &str, field: Option<&str>) -> Result<Secret, Error> {
    let token = match field {
        None => Some(text.to_owned()),
        Some(field) => serde_json::from_str::<Value>(text)
            .ok()
            .and_then(|json| json[field].as_str().map(str::to_owned)),
    };
    token
        .filter(|token| !token.is_empty())
        .map(Secret)
        .ok_or(Error::Invalid("subject token"))
}

/// HTTP Basic client authentication.
pub(super) fn basic(id: &str, secret: &str) -> Secret {
    let pair = format!("{id}:{secret}");
    Secret(format!("Basic {}", base64(pair.as_bytes(), Alphabet::Mime)))
}

/// The self-signed JWT a service account key is exchanged with. RS256 is deterministic, and the
/// TLS stack this crate already uses signs it.
fn assertion(email: &str, pem: &Secret, now_s: u64) -> Result<String, Error> {
    #[derive(Serialize)]
    struct Claims<'a> {
        iss: &'a str,
        scope: &'static str,
        aud: &'static str,
        exp: u64,
        iat: u64,
    }
    let claims = Claims {
        iss: email,
        scope: SCOPE,
        aud: TOKEN_URL,
        exp: now_s.saturating_add(ASSERTION_LIFETIME_S),
        iat: now_s,
    };
    let claims = serde_json::to_vec(&claims).map_err(|_| Error::Invalid("client_email"))?;
    let mut jwt = base64(br#"{"alg":"RS256"}"#, Alphabet::Url);
    jwt.push('.');
    jwt.push_str(&base64(&claims, Alphabet::Url));
    let signature = PrivateKeyDer::from_pem_slice(pem.expose().as_bytes())
        .ok()
        .and_then(|key| any_supported_type(&key).ok())
        .and_then(|key| key.choose_scheme(&[SignatureScheme::RSA_PKCS1_SHA256]))
        .and_then(|signer| signer.sign(jwt.as_bytes()).ok())
        .ok_or(Error::Invalid("private_key"))?;
    jwt.push('.');
    jwt.push_str(&base64(&signature, Alphabet::Url));
    Ok(jwt)
}

#[derive(Clone, Copy, PartialEq)]
enum Alphabet {
    /// `+/`, padded.
    Mime,
    /// `-_`, unpadded.
    Url,
}

fn base64(bytes: &[u8], alphabet: Alphabet) -> String {
    let digit = |six: u8| match (six, alphabet) {
        (0..26, _) => b'A' + six,
        (26..52, _) => b'a' + six - 26,
        (52..62, _) => b'0' + six - 52,
        (62, Alphabet::Mime) => b'+',
        (62, Alphabet::Url) => b'-',
        (_, Alphabet::Mime) => b'/',
        (_, Alphabet::Url) => b'_',
    };
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let word = chunk
            .iter()
            .fold(0u32, |word, byte| word << 8 | u32::from(*byte))
            << (8 * (3 - chunk.len()));
        for index in 0..4 {
            if index <= chunk.len() {
                out.push(char::from(digit((word >> (18 - 6 * index)) as u8 & 63)));
            } else if alphabet == Alphabet::Mime {
                out.push('=');
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_rfc_4648_and_the_url_alphabet() {
        for (text, mime) in [
            ("", ""),
            ("f", "Zg=="),
            ("fo", "Zm8="),
            ("foo", "Zm9v"),
            ("foob", "Zm9vYg=="),
        ] {
            assert_eq!(base64(text.as_bytes(), Alphabet::Mime), mime);
            assert_eq!(
                base64(text.as_bytes(), Alphabet::Url),
                mime.trim_end_matches('=')
            );
        }
        assert_eq!(base64(&[0xfb, 0xef, 0xff], Alphabet::Mime), "++//");
        assert_eq!(base64(&[0xfb, 0xef, 0xff], Alphabet::Url), "--__");
    }

    #[test]
    fn an_answer_without_a_usable_token_is_refused() {
        let hop = Hop::User {
            client_id: "id".into(),
            client_secret: Secret("s".into()),
            refresh_token: Secret("r".into()),
        };
        for body in [
            "",
            "<html>",
            "{}",
            r#"{"access_token":""}"#,
            r#"{"access_token":1}"#,
        ] {
            let answer = Answer {
                status: 200,
                headers: HeaderMap::new(),
                body: body.into(),
            };
            assert_eq!(hop.accept(&answer, 0), Err(Error::NoToken), "{body}");
        }
    }

    #[test]
    fn an_unusable_private_key_is_refused_without_its_text() {
        let pem = Secret("not a key".into());
        assert_eq!(
            assertion("a@b", &pem, 0),
            Err(Error::Invalid("private_key"))
        );
        assert!(
            !format!(
                "{:?}",
                Hop::Key {
                    email: "a@b".into(),
                    pem
                }
            )
            .contains("not a key")
        );
    }
}
