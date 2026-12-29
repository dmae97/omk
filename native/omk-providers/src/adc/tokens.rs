//! Walks a credential's hops and keeps the token between calls.
use super::{
    Credentials, Error,
    hop::{Answer, Hop, Request, Token},
    wire::Fetch,
};
use crate::transport;
use serde_json::Value;
use std::time::Duration;
use tokio::{sync::Mutex, time::Instant};

/// gaxios's delays before the second, third and fourth attempt.
pub(crate) const BACKOFF_MS: [u64; 3] = [100, 500, 1500];
/// google-auth-library replaces a token this long before it expires.
const EAGER_REFRESH_MS: u64 = 5 * 60 * 1000;
/// Error names safe to repeat; any other server text could echo a secret.
const CODES: [&str; 17] = [
    "invalid_request",
    "invalid_client",
    "invalid_grant",
    "invalid_rapt",
    "invalid_scope",
    "invalid_target",
    "unauthorized_client",
    "unsupported_grant_type",
    "access_denied",
    "INVALID_ARGUMENT",
    "FAILED_PRECONDITION",
    "UNAUTHENTICATED",
    "PERMISSION_DENIED",
    "NOT_FOUND",
    "RESOURCE_EXHAUSTED",
    "UNAVAILABLE",
    "INTERNAL",
];

/// The last access token, shared by every call of a process. The Node provider exchanges its
/// credential again for every call; here a conversation does so once per token lifetime.
#[derive(Default)]
pub struct Tokens(Mutex<Option<Exchange>>);

struct Exchange {
    credentials: Credentials,
    outcome: Result<Token, Error>,
    ended: Instant,
}

impl Tokens {
    /// A token with at least five minutes left that is not `refused`, and whether this call
    /// fetched it. Concurrent calls wait for one exchange and share how it ended.
    pub(crate) async fn get(
        &self,
        credentials: &Credentials,
        now_ms: u64,
        refused: Option<&Token>,
        fetch: &impl Fetch,
    ) -> Result<(Token, bool), Error> {
        let asked = Instant::now();
        let mut last = self.0.lock().await;
        if let Some(exchange) = &*last
            && exchange.credentials == *credentials
        {
            match &exchange.outcome {
                Ok(token) if Some(token) != refused && token.outlives(now_ms) => {
                    return Ok((token.clone(), false));
                }
                // It failed while this call waited. Trying alone would only repeat its retries.
                Err(error) if exchange.ended > asked => return Err(*error),
                _ => {}
            }
        }
        *last = None;
        let outcome = credentials.exchange(now_ms, fetch).await;
        // A deadline or a cancellation belongs to this call and says nothing to the others.
        let own = matches!(
            outcome,
            Err(Error::Transport(
                transport::Error::Deadline | transport::Error::Cancelled
            ))
        );
        *last = (!own).then(|| Exchange {
            credentials: credentials.clone(),
            outcome: outcome.clone(),
            ended: Instant::now(),
        });
        outcome.map(|token| (token, true))
    }
}

impl Token {
    fn outlives(&self, now_ms: u64) -> bool {
        let soon = now_ms.saturating_add(EAGER_REFRESH_MS);
        self.expires_at_ms.is_some_and(|at| at > soon)
    }
}

impl Credentials {
    pub(crate) async fn exchange(&self, now_ms: u64, fetch: &impl Fetch) -> Result<Token, Error> {
        let mut token = None;
        for hop in &self.hops {
            let request = hop.request(token.as_ref(), now_ms)?;
            let answer = answered(hop, &request, fetch).await?;
            token = Some(hop.accept(&answer, now_ms)?);
        }
        token.ok_or(Error::NotFound)
    }
}

/// Sends a request until it succeeds, is refused for good or runs out of attempts.
async fn answered(hop: &Hop, request: &Request, fetch: &impl Fetch) -> Result<Answer, Error> {
    let mut attempt = 0;
    loop {
        let outcome = fetch.fetch(request).await;
        let again = match &outcome {
            Ok(answer) => matches!(answer.status, 408 | 429 | 500..=599),
            Err(
                transport::Error::Network | transport::Error::Idle | transport::Error::Deadline,
            ) => attempt < hop.silent_retries(),
            Err(_) => false,
        };
        if again && let Some(delay) = BACKOFF_MS.get(attempt) {
            tokio::time::sleep(Duration::from_millis(*delay)).await;
            attempt += 1;
            continue;
        }
        return match outcome {
            Err(transport::Error::Cancelled) => Err(Error::Transport(transport::Error::Cancelled)),
            outcome if hop.is_absent(&outcome) => Err(Error::NotFound),
            Ok(answer) if (200..300).contains(&answer.status) => Ok(answer),
            Ok(answer) => Err(Error::Rejected {
                status: answer.status,
                code: code(&answer.body),
            }),
            Err(error) => Err(Error::Transport(error)),
        };
    }
}

/// `{"error": "invalid_grant"}` from OAuth, `{"error": {"status": "NOT_FOUND"}}` from an API. A
/// subtype comes first, because it says why.
fn code(body: &[u8]) -> Option<&'static str> {
    let json: Value = serde_json::from_slice(body).ok()?;
    let error = &json["error"];
    [&json["error_subtype"], error, &error["status"]]
        .into_iter()
        .find_map(|name| CODES.into_iter().find(|code| name == code))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{auth::Secret, transport::Error as Transport};
    use reqwest::header::HeaderMap;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// Fails the same way until `failures` attempts have been made, then answers.
    struct Flaky {
        failure: Transport,
        failures: usize,
        attempts: AtomicUsize,
    }
    impl Fetch for Flaky {
        async fn fetch(&self, _: &Request) -> Result<Answer, Transport> {
            if self.attempts.fetch_add(1, Ordering::Relaxed) < self.failures {
                return Err(self.failure);
            }
            Ok(Answer {
                status: 200,
                headers: HeaderMap::from_iter([(
                    "metadata-flavor".parse().unwrap(),
                    "Google".parse().unwrap(),
                )]),
                body: br#"{"access_token":"t"}"#.to_vec(),
            })
        }
    }

    fn attempts(hop: &Hop, failure: Transport, failures: usize) -> (usize, Option<Error>) {
        let credentials = Credentials {
            hops: vec![hop.clone()],
            quota_project: None,
        };
        let flaky = Flaky {
            failure,
            failures,
            attempts: AtomicUsize::new(0),
        };
        let outcome = run(credentials.exchange(0, &flaky));
        (flaky.attempts.into_inner(), outcome.err())
    }

    fn run<T>(future: impl Future<Output = T>) -> T {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(future)
    }

    fn user() -> Hop {
        Hop::User {
            client_id: "id".into(),
            client_secret: Secret("s".into()),
            refresh_token: Secret("r".into()),
        }
    }

    #[test]
    fn a_waiting_call_does_not_inherit_the_deadline_of_another() {
        let credentials = Credentials {
            hops: vec![user()],
            quota_project: None,
        };
        let flaky = Flaky {
            failure: Transport::Deadline,
            failures: 3,
            attempts: AtomicUsize::new(0),
        };
        let tokens = Tokens::default();
        let get = || run(tokens.get(&credentials, 0, None, &flaky));
        std::thread::scope(|scope| {
            let first = scope.spawn(get);
            while flaky.attempts.load(Ordering::Relaxed) == 0 {
                std::thread::yield_now();
            }
            let second = scope.spawn(get);
            let deadline = Some(Error::Transport(Transport::Deadline));
            assert_eq!(first.join().unwrap().err(), deadline);
            assert_eq!(second.join().unwrap().err(), None);
        });
    }

    #[test]
    fn silence_is_retried_as_often_as_google_auth_library_does() {
        let user = user();
        let metadata = |resident| Hop::Metadata {
            url: "http://192.0.2.1/".into(),
            resident,
        };
        let failed = |error| Some(Error::Transport(error));
        let table = [
            (user.clone(), Transport::Network, 1, (2, None)),
            (user.clone(), Transport::Deadline, 1, (2, None)),
            (user.clone(), Transport::Idle, 2, (3, None)),
            (
                user.clone(),
                Transport::Network,
                9,
                (3, failed(Transport::Network)),
            ),
            (
                user,
                Transport::InvalidRequest,
                1,
                (1, failed(Transport::InvalidRequest)),
            ),
            (metadata(true), Transport::Network, 3, (4, None)),
            (
                metadata(false),
                Transport::Network,
                1,
                (1, Some(Error::NotFound)),
            ),
            (
                metadata(false),
                Transport::Deadline,
                1,
                (1, Some(Error::NotFound)),
            ),
        ];
        std::thread::scope(|scope| {
            for (hop, failure, failures, expected) in &table {
                scope.spawn(move || {
                    let label = format!("{hop:?} {failure:?} x{failures}");
                    assert_eq!(attempts(hop, *failure, *failures), *expected, "{label}");
                });
            }
        });
    }
}
