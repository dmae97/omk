//! The HTTP boundary shared by the streaming providers whose request builders return a
//! `{url, method, headers, body}` value (Google, OpenAI-compatible Chat Completions): validate
//! it, send it through the shared transport and parse the body with a `ResponseStream`.
//! Credential and catalog resolution stay with the caller. Like the Anthropic dispatch, the
//! provider's error text is never exposed: a rejected body can echo secrets.
use crate::{
    dispatch::Error,
    google_stream::GoogleStream,
    openai_completions_stream::CompletionsStream,
    transport::{self, Cancellation, Limits, Transport},
};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde_json::Value;

/// Largest request body sent; matches the other dispatch paths.
const MAX_BODY_BYTES: usize = 8 * 1024 * 1024;
/// Headers the transport owns; a request that sets them is refused.
const RESERVED_HEADERS: [&str; 3] = ["host", "content-length", "transfer-encoding"];
/// What the caller sees for a non-2xx status or a failed read.
const FAILED: &str = "provider response failed";
const ABORTED: &str = "Request was aborted";

/// An incremental response parser: raw reads in, OMK stream events out.
pub trait ResponseStream {
    fn feed(&mut self, bytes: &[u8]) -> Vec<Value>;
    /// The last event is `done` or `error`.
    fn finish(self, error: Option<String>, aborted: bool) -> Vec<Value>;
}

impl ResponseStream for GoogleStream {
    fn feed(&mut self, bytes: &[u8]) -> Vec<Value> {
        GoogleStream::feed(self, bytes)
    }
    fn finish(self, error: Option<String>, aborted: bool) -> Vec<Value> {
        GoogleStream::finish(self, error, aborted)
    }
}

impl ResponseStream for CompletionsStream {
    fn feed(&mut self, bytes: &[u8]) -> Vec<Value> {
        CompletionsStream::feed(self, bytes)
    }
    fn finish(self, error: Option<String>, aborted: bool) -> Vec<Value> {
        CompletionsStream::finish(self, error, aborted)
    }
}

/// A validated request, ready to send.
pub struct Prepared {
    endpoint: String,
    headers: HeaderMap,
    body: Vec<u8>,
}

impl Prepared {
    /// Accepts a request builder's `{url, method?, headers, body}` value. Chat Completions
    /// omits `method` (it is always POST); any method other than POST is refused. Scheme,
    /// host and userinfo are checked once, by the transport.
    pub fn new(request: &Value) -> Result<Self, Error> {
        if request.get("method").is_some_and(|method| method != "POST") {
            return Err(Error::InvalidRequest);
        }
        let endpoint = request["url"].as_str().ok_or(Error::InvalidRequest)?;
        let body = request["body"].as_str().ok_or(Error::InvalidRequest)?;
        if body.len() > MAX_BODY_BYTES {
            return Err(Error::InvalidRequest);
        }
        let mut headers = HeaderMap::new();
        for (name, value) in request["headers"].as_object().ok_or(Error::Headers)? {
            let name = HeaderName::from_bytes(name.as_bytes()).map_err(|_| Error::Headers)?;
            if RESERVED_HEADERS.contains(&name.as_str()) {
                return Err(Error::Headers);
            }
            let value = value.as_str().ok_or(Error::Headers)?;
            let mut value = HeaderValue::from_str(value).map_err(|_| Error::Headers)?;
            value.set_sensitive(true);
            headers.insert(name, value);
        }
        Ok(Self {
            endpoint: endpoint.into(),
            headers,
            body: body.as_bytes().to_vec(),
        })
    }

    /// Streams the response through `parser` and `on_event`; returns the final assistant
    /// message (the `done` message or the `error` payload).
    pub async fn send(
        self,
        mut parser: impl ResponseStream,
        transport: &Transport,
        limits: Limits,
        cancellation: &Cancellation,
        mut on_event: impl FnMut(Value),
    ) -> Value {
        let mut last = Value::Null;
        let mut emit = |events: Vec<Value>| {
            for event in events {
                if let Some(message) = event.get("message").or_else(|| event.get("error")) {
                    last = message.clone();
                }
                on_event(event);
            }
        };
        let ok = |status: u16| (200..300).contains(&status);
        let mut rejected = false;
        let response = transport
            .post(
                &self.endpoint,
                self.headers,
                self.body,
                limits,
                cancellation,
                |response, bytes| {
                    // A rejected body is never parsed: stop at its first byte.
                    if !ok(response.status) {
                        rejected = true;
                        return Err(());
                    }
                    emit(parser.feed(bytes));
                    Ok(())
                },
            )
            .await;
        rejected |= response.as_ref().is_ok_and(|r| !ok(r.status));
        let aborted = matches!(response, Err(transport::Error::Cancelled));
        let failure = match (aborted, rejected || response.is_err()) {
            (true, _) => Some(ABORTED.to_owned()),
            (false, true) => Some(FAILED.to_owned()),
            (false, false) => None,
        };
        emit(parser.finish(failure, aborted));
        last
    }
}
