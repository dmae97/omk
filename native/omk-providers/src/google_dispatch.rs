//! Sends a Google request built by `google::build_request` and parses the response with
//! `GoogleStream`. Credential and catalog resolution stay with the caller; this is the I/O
//! boundary only. Like the Anthropic dispatch, error text from the provider is never exposed:
//! an echoed body can carry secrets.
use crate::{
    dispatch::Error,
    google_stream::GoogleStream,
    transport::{self, Cancellation, Limits, Transport},
};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde_json::Value;

/// A validated request, ready to send.
pub struct Prepared {
    endpoint: String,
    headers: HeaderMap,
    body: Vec<u8>,
    provider: String,
    model: String,
}

impl Prepared {
    /// Accepts the `{url, method, headers, body}` value of `google::build_request`.
    pub fn new(request: &Value, provider: &str, model: &str) -> Result<Self, Error> {
        if request["method"] != "POST" {
            return Err(Error::InvalidRequest);
        }
        // Scheme, host and userinfo are checked once, by the transport.
        let endpoint = request["url"].as_str().ok_or(Error::InvalidRequest)?;
        let body = request["body"].as_str().ok_or(Error::InvalidRequest)?;
        if body.len() > 8 * 1024 * 1024 {
            return Err(Error::InvalidRequest);
        }
        let mut headers = HeaderMap::new();
        for (name, value) in request["headers"].as_object().ok_or(Error::Headers)? {
            let name = HeaderName::from_bytes(name.as_bytes()).map_err(|_| Error::Headers)?;
            let value = value.as_str().ok_or(Error::Headers)?;
            let mut value = HeaderValue::from_str(value).map_err(|_| Error::Headers)?;
            value.set_sensitive(true);
            headers.insert(name, value);
        }
        if ["host", "content-length", "transfer-encoding"]
            .iter()
            .any(|name| headers.contains_key(*name))
        {
            return Err(Error::Headers);
        }
        Ok(Self {
            endpoint: endpoint.into(),
            headers,
            body: body.as_bytes().to_vec(),
            provider: provider.into(),
            model: model.into(),
        })
    }

    /// Streams the response through `on_event` and returns the final assistant message (the
    /// `done` message or the `error` payload). `now_ms` is the clock generated tool-call ids use.
    pub async fn send(
        self,
        transport: &Transport,
        limits: Limits,
        cancellation: &Cancellation,
        now_ms: u64,
        mut on_event: impl FnMut(Value),
    ) -> Value {
        let mut stream = GoogleStream::new(&self.provider, &self.model, now_ms);
        let mut last = Value::Null;
        let mut emit = |events: Vec<Value>| {
            for event in events {
                if let Some(message) = event.get("message").or_else(|| event.get("error")) {
                    last = message.clone();
                }
                on_event(event);
            }
        };
        let mut rejected = false;
        let response = transport
            .post(
                &self.endpoint,
                self.headers,
                self.body,
                limits,
                cancellation,
                |response, bytes| {
                    if !(200..300).contains(&response.status) {
                        rejected = true;
                        return Err(());
                    }
                    emit(stream.feed(bytes));
                    Ok(())
                },
            )
            .await;
        // A non-2xx body is the SDK's `ApiError`; its text is not echoed (it can carry secrets).
        rejected |= response
            .as_ref()
            .is_ok_and(|r| !(200..300).contains(&r.status));
        let aborted = matches!(response, Err(transport::Error::Cancelled));
        let failure = if aborted {
            Some("Request was aborted".to_owned())
        } else {
            (rejected || response.is_err()).then(|| "provider response failed".to_owned())
        };
        emit(stream.finish(failure, aborted));
        last
    }
}
