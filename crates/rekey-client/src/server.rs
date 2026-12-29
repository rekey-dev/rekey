use std::time::Duration;

use serde::Deserialize;
use serde_json::{Value, json};

use crate::error::Error;

// Activation is the existing verify call, which answers with the licence file.
pub(crate) const ISSUE_PATH: &str = "/api/v1/licenses/verify";
pub(crate) const REFRESH_PATH: &str = "/api/v1/licenses/refresh";
pub(crate) const TRIAL_PATH: &str = "/api/v1/licenses/trial";
pub(crate) const RELEASE_PATH: &str = "/api/v1/licenses/deactivate";

pub(crate) const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

/// An agent that reports HTTP error statuses as responses. `timeout` bounds
/// the whole call; without one, connecting, waiting for the response head and
/// each read of the body are bounded, so a long body can finish but a stalled
/// one cannot hang.
pub(crate) fn agent(timeout: Option<Duration>) -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(timeout)
        .timeout_connect(Some(REQUEST_TIMEOUT))
        .timeout_recv_response(Some(REQUEST_TIMEOUT))
        .timeout_per_read(Some(REQUEST_TIMEOUT))
        .http_status_as_error(false)
        .build()
        .into()
}

/// The calls the client makes to the server. Each returns the licence
/// file as JSON text, or nothing for a release. Issue may succeed without a
/// file: the seat is taken, but the machine is blocked or the server could not sign.
pub(crate) trait LicenceServer: Send + Sync {
    fn issue(
        &self,
        key: &str,
        fingerprint: &str,
        label: Option<&str>,
        app_version: Option<&str>,
    ) -> Result<Option<String>, Error>;
    fn refresh(
        &self,
        key: &str,
        fingerprint: &str,
        app_version: Option<&str>,
    ) -> Result<String, Error>;
    fn start_trial(&self, plan_slug: &str, fingerprint: &str) -> Result<String, Error>;
    fn release(&self, key: &str, fingerprint: &str) -> Result<(), Error>;
}

pub(crate) struct HttpLicenceServer {
    api_url: String,
    publishable_key: String,
    agent: ureq::Agent,
}

#[derive(Deserialize)]
struct Envelope {
    data: Option<Outcome>,
    error: Option<ServerError>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Outcome {
    ok: bool,
    reason: Option<String>,
    license_file: Option<Value>,
}

#[derive(Deserialize)]
struct ServerError {
    code: String,
    message: String,
}

fn key_and_machine(key: &str, fingerprint: &str) -> Value {
    json!({ "key": key, "machineFingerprint": fingerprint })
}

/// The app's version and OS, which the operator sees beside this machine.
fn with_app_details(mut body: Value, app_version: Option<&str>) -> Value {
    body["os"] = std::env::consts::OS.into();
    if let Some(version) = app_version {
        body["appVersion"] = version.into();
    }
    body
}

impl HttpLicenceServer {
    pub(crate) fn new(api_url: &str, publishable_key: &str) -> Self {
        HttpLicenceServer {
            api_url: api_url.trim_end_matches('/').to_string(),
            publishable_key: publishable_key.to_string(),
            agent: agent(Some(REQUEST_TIMEOUT)),
        }
    }

    fn post(&self, path: &str, body: &Value) -> Result<Outcome, Error> {
        let network = |err: ureq::Error| Error::Network {
            detail: err.to_string(),
        };
        let mut response = self
            .agent
            .post(format!("{}{path}", self.api_url))
            .header("Authorization", format!("Bearer {}", self.publishable_key))
            .header("Content-Type", "application/json")
            .send(body.to_string())
            .map_err(network)?;
        let status = response.status().as_u16();
        let text = response.body_mut().read_to_string().map_err(network)?;
        let envelope: Option<Envelope> = serde_json::from_str(&text).ok();

        match envelope {
            Some(Envelope {
                data: Some(outcome),
                ..
            }) if (200..300).contains(&status) => {
                if outcome.ok {
                    Ok(outcome)
                } else {
                    Err(Error::Rejected {
                        reason: outcome.reason.unwrap_or_else(|| "unknown".to_string()),
                    })
                }
            }
            Some(Envelope {
                error: Some(error), ..
            }) => Err(Error::Server {
                status,
                code: error.code,
                message: error.message,
            }),
            _ => Err(Error::Server {
                status,
                code: "UNEXPECTED_RESPONSE".to_string(),
                message: text.chars().take(200).collect(),
            }),
        }
    }

    fn post_for_file(&self, path: &str, body: &Value) -> Result<Option<String>, Error> {
        Ok(self
            .post(path, body)?
            .license_file
            .map(|file| file.to_string()))
    }

    fn post_for_required_file(&self, path: &str, body: &Value) -> Result<String, Error> {
        self.post_for_file(path, body)?
            .ok_or_else(|| Error::MalformedLicence {
                detail: "the server answered ok without a file".to_string(),
            })
    }
}

impl LicenceServer for HttpLicenceServer {
    fn issue(
        &self,
        key: &str,
        fingerprint: &str,
        label: Option<&str>,
        app_version: Option<&str>,
    ) -> Result<Option<String>, Error> {
        let mut body = with_app_details(key_and_machine(key, fingerprint), app_version);
        if let Some(label) = label {
            body["label"] = label.into();
        }
        self.post_for_file(ISSUE_PATH, &body)
    }

    fn refresh(
        &self,
        key: &str,
        fingerprint: &str,
        app_version: Option<&str>,
    ) -> Result<String, Error> {
        let body = with_app_details(key_and_machine(key, fingerprint), app_version);
        self.post_for_required_file(REFRESH_PATH, &body)
    }

    fn start_trial(&self, plan_slug: &str, fingerprint: &str) -> Result<String, Error> {
        let body = json!({ "planSlug": plan_slug, "fingerprint": fingerprint });
        self.post_for_required_file(TRIAL_PATH, &body)
    }

    fn release(&self, key: &str, fingerprint: &str) -> Result<(), Error> {
        self.post(RELEASE_PATH, &key_and_machine(key, fingerprint))
            .map(|_| ())
    }
}
