use reqwest::{Client, Url, header::HeaderMap};
use std::{
    fmt,
    future::{Future, poll_fn},
    net::IpAddr,
    task::Poll,
    time::Duration,
};
use tokio::{
    sync::watch,
    time::{Instant, timeout, timeout_at},
};

/// Irreversible cancellation shared by a request owner and its caller.
#[derive(Clone)]
pub struct Cancellation(watch::Sender<bool>);
impl Default for Cancellation {
    fn default() -> Self {
        Self(watch::channel(false).0)
    }
}
impl Cancellation {
    pub fn cancel(&self) {
        self.0.send_replace(true);
    }
    async fn cancelled(&self) {
        let mut receiver = self.0.subscribe();
        while !*receiver.borrow_and_update() {
            if receiver.changed().await.is_err() {
                break;
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    InvalidRequest,
    Cancelled,
    Deadline,
    /// No bytes arrived within the transport's idle timeout.
    Idle,
    Network,
    ResponseTooLarge,
    Sink,
}
impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::InvalidRequest => "invalid HTTP request",
            Self::Cancelled => "HTTP request cancelled",
            Self::Deadline => "HTTP request deadline exceeded",
            Self::Idle => "HTTP stream idle timeout exceeded",
            Self::Network => "HTTP connection or body failed",
            Self::ResponseTooLarge => "HTTP response byte limit exceeded",
            Self::Sink => "HTTP response consumer failed",
        })
    }
}
impl std::error::Error for Error {}

#[derive(Clone, Copy)]
pub struct Limits {
    pub deadline: Instant,
    pub max_response_bytes: usize,
}
#[derive(Debug)]
pub struct Response {
    pub status: u16,
    pub headers: HeaderMap,
}

/// Runs `operation` until it ends, the deadline passes or the caller cancels, whichever is first.
pub(crate) async fn bounded<T, E: From<Error>>(
    deadline: Instant,
    cancellation: &Cancellation,
    operation: impl Future<Output = Result<T, E>>,
) -> Result<T, E> {
    let mut operation = std::pin::pin!(timeout_at(deadline, operation));
    let mut cancelled = std::pin::pin!(cancellation.cancelled());
    poll_fn(|cx| {
        if cancelled.as_mut().poll(cx).is_ready() {
            return Poll::Ready(Err(Error::Cancelled.into()));
        }
        operation
            .as_mut()
            .poll(cx)
            .map(|outcome| outcome.unwrap_or(Err(Error::Deadline.into())))
    })
    .await
}

fn host_is(url: &Url, admitted: impl Fn(IpAddr) -> bool) -> bool {
    url.host_str()
        .and_then(|host| host.trim_matches(['[', ']']).parse().ok())
        .is_some_and(admitted)
}

/// Whether a GET may use plain HTTP: on this machine, to a link-local address, where clouds serve
/// identity, or anywhere when `metadata-flavor` is its only header. Google's metadata server has a
/// host name and no TLS, and such a request carries no secret.
pub(crate) fn plain_get(url: &Url, headers: &HeaderMap) -> bool {
    let metadata = headers.len() == 1 && headers.contains_key("metadata-flavor");
    metadata
        || url.host_str() == Some("localhost")
        || host_is(url, |ip| match ip {
            IpAddr::V4(ip) => ip.is_loopback() || ip.is_link_local(),
            IpAddr::V6(ip) => ip.is_loopback() || ip.is_unicast_link_local(),
        })
}

/// Explicit single-attempt transport. It neither resolves auth nor owns provider retry policy.
/// The only time bounds are the caller's absolute `Limits::deadline` and, when configured, an
/// idle timeout on silence; a long local prefill or a silent reasoning phase is not cut early.
pub struct Transport {
    client: Client,
    idle: Option<Duration>,
}
impl Transport {
    pub fn new() -> Result<Self, String> {
        Ok(Self {
            client: super::transport::build_client()?,
            idle: None,
        })
    }

    /// Fail with `Error::Idle` when no bytes arrive for `idle`, while waiting for response
    /// headers or between body chunks. Any bytes, including SSE comments, re-arm it.
    pub fn with_idle_timeout(idle: Duration) -> Result<Self, String> {
        if idle.is_zero() {
            return Err("idle timeout must be positive; use Transport::new for none".into());
        }
        Ok(Self {
            client: super::transport::build_client()?,
            idle: Some(idle),
        })
    }

    async fn within_idle<T>(&self, step: impl Future<Output = T>) -> Result<T, Error> {
        match self.idle {
            None => Ok(step.await),
            Some(idle) => timeout(idle, step).await.map_err(|_| Error::Idle),
        }
    }

    /// Streams bytes synchronously to the consumer without collecting the response.
    /// Dropping this future cancels local I/O, not server-side work already accepted.
    pub async fn post(
        &self,
        endpoint: &str,
        headers: HeaderMap,
        body: Vec<u8>,
        limits: Limits,
        cancellation: &Cancellation,
        on_chunk: impl FnMut(&Response, &[u8]) -> Result<(), ()>,
    ) -> Result<Response, Error> {
        let url = admit(endpoint, &headers, &limits, cancellation, |url| {
            host_is(url, |ip| ip.is_loopback())
        })?;
        if body.len() > 8 * 1024 * 1024 {
            return Err(Error::InvalidRequest);
        }
        let request = self.client.post(url).headers(headers).body(body);
        self.run(request, limits, cancellation, on_chunk).await
    }

    /// Reads one URL, over plain HTTP where `plain_get` allows it.
    pub(crate) async fn get(
        &self,
        endpoint: &str,
        headers: HeaderMap,
        limits: Limits,
        cancellation: &Cancellation,
        on_chunk: impl FnMut(&Response, &[u8]) -> Result<(), ()>,
    ) -> Result<Response, Error> {
        let url = admit(endpoint, &headers, &limits, cancellation, |url| {
            plain_get(url, &headers)
        })?;
        let request = self.client.get(url).headers(headers);
        self.run(request, limits, cancellation, on_chunk).await
    }

    async fn run(
        &self,
        request: reqwest::RequestBuilder,
        limits: Limits,
        cancellation: &Cancellation,
        mut on_chunk: impl FnMut(&Response, &[u8]) -> Result<(), ()>,
    ) -> Result<Response, Error> {
        let request = request.build().map_err(|_| Error::InvalidRequest)?;
        let operation = async {
            let mut response = self
                .within_idle(self.client.execute(request))
                .await?
                .map_err(|e| {
                    if e.is_timeout() {
                        Error::Deadline
                    } else {
                        Error::Network
                    }
                })?;
            let metadata = Response {
                status: response.status().as_u16(),
                headers: response.headers().clone(),
            };
            if response
                .content_length()
                .is_some_and(|n| n > limits.max_response_bytes as u64)
            {
                return Err(Error::ResponseTooLarge);
            }
            let mut total = 0usize;
            while let Some(chunk) = self.within_idle(response.chunk()).await?.map_err(|e| {
                if e.is_timeout() {
                    Error::Deadline
                } else {
                    Error::Network
                }
            })? {
                if *cancellation.0.borrow() {
                    return Err(Error::Cancelled);
                }
                if Instant::now() >= limits.deadline {
                    return Err(Error::Deadline);
                }
                total = total
                    .checked_add(chunk.len())
                    .filter(|n| *n <= limits.max_response_bytes)
                    .ok_or(Error::ResponseTooLarge)?;
                on_chunk(&metadata, &chunk).map_err(|_| Error::Sink)?;
            }
            if *cancellation.0.borrow() {
                return Err(Error::Cancelled);
            }
            if Instant::now() >= limits.deadline {
                return Err(Error::Deadline);
            }
            Ok(metadata)
        };
        bounded(limits.deadline, cancellation, operation).await
    }
}

/// The checks every request passes before it is built.
fn admit(
    endpoint: &str,
    headers: &HeaderMap,
    limits: &Limits,
    cancellation: &Cancellation,
    plain_http: impl Fn(&Url) -> bool,
) -> Result<Url, Error> {
    if *cancellation.0.borrow() {
        return Err(Error::Cancelled);
    }
    if Instant::now() >= limits.deadline {
        return Err(Error::Deadline);
    }
    let url = Url::parse(endpoint).map_err(|_| Error::InvalidRequest)?;
    if !(url.scheme() == "https" || url.scheme() == "http" && plain_http(&url))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || limits.max_response_bytes > 8 * 1024 * 1024
        || headers.contains_key(reqwest::header::CONTENT_LENGTH)
        || headers.contains_key(reqwest::header::TRANSFER_ENCODING)
    {
        return Err(Error::InvalidRequest);
    }
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::task::{Context, Waker};

    #[test]
    fn a_plain_http_read_stays_on_the_machine_or_carries_no_secret() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let _guard = runtime.enter();
        let transport = Transport::new().unwrap();
        let flavor = ("metadata-flavor", "Google");
        let secret = ("authorization", "Bearer synthetic");
        for (url, headers, admitted) in [
            ("http://127.0.0.1:1/", vec![secret], true),
            ("http://[::1]:1/", vec![secret], true),
            ("http://localhost:8000/", vec![secret], true),
            ("http://169.254.169.254/", vec![("metadata", "True")], true),
            ("http://[fe80::1]/", vec![secret], true),
            ("http://192.0.2.1/", vec![flavor], true),
            ("http://192.0.2.1/", vec![], false),
            ("http://192.0.2.1/", vec![secret], false),
            ("http://192.0.2.1/", vec![flavor, secret], false),
            ("http://localhost.invalid/", vec![secret], false),
            ("http://127.0.0.1.invalid/", vec![secret], false),
        ] {
            let map = headers
                .iter()
                .map(|(name, value)| (name.parse().unwrap(), value.parse().unwrap()))
                .collect::<HeaderMap>();
            let parsed = Url::parse(url).unwrap();
            assert_eq!(plain_get(&parsed, &map), admitted, "{url} {headers:?}");
            // One poll decides: a refusal is ready at once, an admitted read waits for a socket.
            let limits = Limits {
                deadline: Instant::now() + Duration::from_secs(60),
                max_response_bytes: 0,
            };
            let cancellation = Cancellation::default();
            let read = transport.get(url, map, limits, &cancellation, |_, _| Ok(()));
            let first = std::pin::pin!(read).poll(&mut Context::from_waker(Waker::noop()));
            let refused = matches!(first, Poll::Ready(Err(Error::InvalidRequest)));
            assert_eq!(refused, !admitted, "{url} {headers:?}");
        }
    }
}
