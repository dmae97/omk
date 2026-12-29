pub(crate) use crate::transport_send::bounded;
pub use crate::transport_send::{Cancellation, Error, Limits, Response, Transport};
use std::{sync::OnceLock, time::Duration};

/// Explicit client policy: no implicit redirects, retries or inherited proxies.
/// Only the TCP/TLS connect is bounded here (30 s). The response is bounded by the caller's
/// `Limits::deadline` and the transport's optional idle timeout, never by a client-wide
/// total, so a long local prefill or silent reasoning phase is not cut at 30 s. The connect
/// bound and native trust roots are not claimed Node transport parity.
pub fn build_client() -> Result<reqwest::Client, String> {
    static CRYPTO: OnceLock<Result<(), &'static str>> = OnceLock::new();
    CRYPTO
        .get_or_init(|| {
            rustls::crypto::ring::default_provider()
                .install_default()
                .map_err(
                    |_| "a process TLS provider already exists; refusing implicit crypto selection",
                )
        })
        .as_ref()
        .map_err(|e| (*e).to_owned())?;
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .no_proxy()
        .connect_timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    #[test]
    fn explicit_crypto_and_native_roots_construct_without_dispatch() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let _guard = runtime.enter();
        assert!(super::build_client().is_ok());
        assert!(super::build_client().is_ok());
    }
}
