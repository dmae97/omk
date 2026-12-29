//! Sends credential requests. A trait rather than a closure, so the futures built on it are `Send`
//! and a host can run calls on any thread.
use super::hop::{Answer, Request};
use crate::{
    access::insert,
    transport::{Cancellation, Error, Limits, Response, Transport},
};
use reqwest::header::HeaderMap;
use tokio::time::Instant;

const MAX_ANSWER_BYTES: usize = 1024 * 1024;

pub(crate) trait Fetch: Sync {
    /// One attempt: any answer, or why there was none.
    fn fetch(&self, request: &Request) -> impl Future<Output = Result<Answer, Error>> + Send;
}

/// The shared transport, bounded by the call that needs the token.
pub(crate) struct Wire<'a> {
    pub transport: &'a Transport,
    pub deadline: Instant,
    pub cancellation: &'a Cancellation,
}

impl Fetch for Wire<'_> {
    async fn fetch(&self, request: &Request) -> Result<Answer, Error> {
        let mut headers = HeaderMap::new();
        for (name, value) in &request.headers {
            insert(&mut headers, name, value.expose()).map_err(|_| Error::InvalidRequest)?;
        }
        let limits = Limits {
            deadline: self.deadline.min(Instant::now() + request.patience),
            max_response_bytes: MAX_ANSWER_BYTES,
        };
        let mut answer = Vec::new();
        let collect = |_: &Response, bytes: &[u8]| {
            answer.extend_from_slice(bytes);
            Ok(())
        };
        let (url, cancellation) = (&request.url, self.cancellation);
        let response = match &request.body {
            Some(body) => {
                let body = body.clone().into_bytes();
                self.transport
                    .post(url, headers, body, limits, cancellation, collect)
                    .await?
            }
            None => {
                self.transport
                    .get(url, headers, limits, cancellation, collect)
                    .await?
            }
        };
        Ok(Answer {
            status: response.status,
            headers: response.headers,
            body: answer,
        })
    }
}
