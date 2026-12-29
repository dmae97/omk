//! Credential and catalog-header resolution shared by every dispatch path: the catalog model,
//! the API key (runtime, store, environment, provider config, in that order) and the
//! headers models.json layers on top of a request. Never reads ambient credentials: the
//! environment arrives through `env` and `KeySources`.
use crate::{
    auth::{KeySources, Secret, Snapshot},
    catalog::Catalog,
    dispatch::Error,
};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde_json::Value;

/// What a request needs from the catalog and the credential store. Not `Debug`: it holds
/// the key and resolved header values.
pub struct Access<'a> {
    model: &'a Value,
    key: Secret,
    /// Catalog headers in override order, `authorization` last when the provider config
    /// asks for it. A header that fails to resolve is reported by `apply`, so the caller can
    /// refuse a request whose target disagrees with the catalog first.
    headers: Result<Vec<(String, Secret)>, Error>,
}

impl<'a> Access<'a> {
    /// Resolves the catalog model, key and headers for `route`.
    pub fn resolve(
        catalog: &'a Catalog,
        route: Route<'_>,
        snapshot: &Snapshot,
        sources: KeySources<'_>,
        env: impl Fn(&str) -> Option<String>,
    ) -> Result<Self, Error> {
        if catalog.is_invalid() {
            return Err(Error::InvalidCatalog);
        }
        let Route {
            provider,
            model: model_id,
            api,
            unsupported,
        } = route;
        let model = catalog
            .find(provider, model_id)
            .ok_or(Error::UnknownModel)?;
        if model["api"] != api || unsupported.contains(&provider) {
            return Err(Error::UnsupportedProvider);
        }
        let config = catalog.provider_config(provider);
        let sources = KeySources {
            fallback: sources.fallback.or_else(|| config["apiKey"].as_str()),
            ..sources
        };
        let key = snapshot
            .resolve(provider, sources, &env)
            .map_err(|_| Error::Authentication)?
            .filter(|key| !key.expose().is_empty())
            .ok_or(Error::MissingCredential)?;
        let layers = [
            model.get("headers"),
            config.get("headers"),
            catalog.model_headers(provider, model_id),
        ];
        let headers =
            resolve_headers(snapshot, layers.into_iter().flatten(), &env).map(|mut headers| {
                if config["authHeader"] == true {
                    let bearer = Secret(format!("Bearer {}", key.expose()));
                    headers.push(("authorization".into(), bearer));
                }
                headers
            });
        Ok(Self {
            model,
            key,
            headers,
        })
    }

    pub fn model(&self) -> &'a Value {
        self.model
    }

    /// Refuses a request whose own target disagrees with the catalog model: the key must
    /// only reach the catalog's base URL, for the catalog's model.
    pub(crate) fn admit(&self, provider: &str, target: Target<'_>) -> Result<(), Error> {
        let vision = self.model["input"]
            .as_array()
            .is_some_and(|types| types.iter().any(|t| t == "image"));
        let agrees = target.base_url == self.base_url()?
            && self.model["id"] == target.model
            && target.api.is_none_or(|api| self.model["api"] == api)
            && target.provider.is_none_or(|p| p == provider)
            && target.vision.is_none_or(|v| v == vision);
        agrees.then_some(()).ok_or(Error::InvalidRequest)
    }

    pub fn key(&self) -> &str {
        self.key.expose()
    }

    /// The catalog base URL: the only origin and path prefix the key may be sent to.
    pub fn base_url(&self) -> Result<&'a str, Error> {
        self.model["baseUrl"].as_str().ok_or(Error::InvalidRequest)
    }

    /// Writes the catalog headers over `headers`, overriding same-named ones.
    pub(crate) fn apply(&self, headers: &mut HeaderMap) -> Result<(), Error> {
        for (name, value) in self.headers.as_ref().map_err(|e| *e)? {
            insert(headers, name, value.expose())?;
        }
        Ok(())
    }
}

/// Which catalog model a request is for, and which API serves it. `unsupported` lists
/// providers whose requests need state this crate does not have (per-request headers,
/// templated endpoints).
#[derive(Clone, Copy)]
pub struct Route<'a> {
    pub provider: &'a str,
    pub model: &'a str,
    pub api: &'a str,
    pub unsupported: &'a [&'a str],
}

/// What a built request says about where it goes.
pub(crate) struct Target<'a> {
    pub base_url: &'a str,
    pub model: &'a str,
    pub api: Option<&'a str>,
    pub provider: Option<&'a str>,
    pub vision: Option<bool>,
}

fn resolve_headers<'v>(
    snapshot: &Snapshot,
    layers: impl Iterator<Item = &'v Value>,
    env: &impl Fn(&str) -> Option<String>,
) -> Result<Vec<(String, Secret)>, Error> {
    let mut out = Vec::new();
    for layer in layers {
        for (name, value) in layer.as_object().ok_or(Error::Headers)? {
            let value = snapshot
                .resolve_config(value.as_str().ok_or(Error::Headers)?, env)
                .map_err(|_| Error::Headers)?
                .ok_or(Error::Headers)?;
            out.push((name.clone(), value));
        }
    }
    Ok(out)
}

/// Inserts one header, marked sensitive so it never reaches a log.
pub(crate) fn insert(headers: &mut HeaderMap, name: &str, value: &str) -> Result<(), Error> {
    let name = HeaderName::from_bytes(name.as_bytes()).map_err(|_| Error::Headers)?;
    let mut value = HeaderValue::from_str(value).map_err(|_| Error::Headers)?;
    value.set_sensitive(true);
    headers.insert(name, value);
    Ok(())
}
