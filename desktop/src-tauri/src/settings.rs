//! Local, non-secret application settings stored as key/value JSON in SQLite `app_settings`.
//!
//! Secrets (API keys, OAuth tokens, server credentials, passwords) are NEVER stored here:
//! they belong in the OS secure store (Keychain / Credential Manager, SPEC-01 §9, §11).
//! `set_setting` rejects keys and values that look like credentials.

use crate::models::AppSettings;
use crate::storage::{LocalStore, StorageError, StorageResult};

const APP_SETTINGS_KEY: &str = "app";

const FORBIDDEN_KEY_FRAGMENTS: &[&str] = &[
    "secret",
    "token",
    "password",
    "passwd",
    "api_key",
    "apikey",
    "credential",
    "private_key",
    "client_secret",
    "refresh",
];

/// Returns true when a key name suggests that its value is a credential.
pub fn is_secret_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    FORBIDDEN_KEY_FRAGMENTS.iter().any(|f| lower.contains(f))
}

/// Heuristic secret detection on string values (provider key prefixes, bearer tokens, URL userinfo).
pub fn looks_like_secret(value: &str) -> bool {
    let v = value.trim();
    let lower = v.to_ascii_lowercase();
    let prefixed = ["sk-", "sk_", "lct_", "aiza", "ya29.", "ghp_", "xoxb-", "bearer "]
        .iter()
        .any(|p| lower.starts_with(p));
    let has_inline = lower.contains("api_key=")
        || lower.contains("token=")
        || lower.contains("password=")
        || lower.contains("secret=");
    // https://user:pass@host style credentials embedded in URLs
    let url_userinfo = (lower.starts_with("http://") || lower.starts_with("https://"))
        && v.split("//").nth(1).map(|rest| {
            let authority = rest.split('/').next().unwrap_or("");
            authority.contains('@')
        }) == Some(true);
    prefixed || has_inline || url_userinfo
}

fn contains_secret(value: &serde_json::Value) -> bool {
    match value {
        serde_json::Value::String(s) => looks_like_secret(s),
        serde_json::Value::Array(items) => items.iter().any(contains_secret),
        serde_json::Value::Object(map) => map.iter().any(|(k, v)| {
            let secret_named_string = is_secret_key(k) && v.as_str().is_some_and(|s| !s.is_empty());
            secret_named_string || contains_secret(v)
        }),
        _ => false,
    }
}

fn reject_secret() -> StorageError {
    StorageError::Invalid(
        "secrets (API keys / tokens / passwords) must be stored in the OS secure store, not in app settings"
            .into(),
    )
}

/// Store an arbitrary non-secret setting.
pub fn set_setting(store: &LocalStore, key: &str, value: &serde_json::Value) -> StorageResult<()> {
    if key.trim().is_empty() {
        return Err(StorageError::Invalid("setting key must not be empty".into()));
    }
    if is_secret_key(key) || contains_secret(value) {
        return Err(reject_secret());
    }
    store.set_setting_raw(key, value)
}

pub fn get_setting(store: &LocalStore, key: &str) -> StorageResult<Option<serde_json::Value>> {
    store.get_setting_raw(key)
}

fn validate(settings: &AppSettings) -> StorageResult<()> {
    if !matches!(settings.language.as_str(), "ja" | "en" | "auto") {
        return Err(StorageError::Invalid("language must be ja, en or auto".into()));
    }
    if !matches!(settings.theme.as_str(), "light" | "dark" | "system") {
        return Err(StorageError::Invalid("theme must be light, dark or system".into()));
    }
    if !(0..=600_000).contains(&settings.reconnect_grace_ms) {
        return Err(StorageError::Invalid("reconnect_grace_ms must be 0..=600000".into()));
    }
    if !(5_000..=120_000).contains(&settings.chunk_duration_ms) {
        return Err(StorageError::Invalid("chunk_duration_ms must be 5000..=120000".into()));
    }
    if let Some(url) = &settings.server_url {
        let lower = url.to_ascii_lowercase();
        if !(lower.starts_with("http://") || lower.starts_with("https://")) {
            return Err(StorageError::Invalid("server_url must start with http:// or https://".into()));
        }
        if looks_like_secret(url) {
            return Err(reject_secret());
        }
    }
    if let Some(dir) = &settings.models_dir_override {
        let trimmed = dir.trim();
        if trimmed.is_empty() || !std::path::Path::new(trimmed).is_absolute() {
            return Err(StorageError::Invalid("models_dir_override must be an absolute path".into()));
        }
        if looks_like_secret(trimmed) {
            return Err(reject_secret());
        }
    }
    Ok(())
}

/// Mark first-run onboarding as completed (idempotent) and persist it.
pub fn complete_onboarding(store: &LocalStore) -> StorageResult<AppSettings> {
    let mut s = load_app_settings(store)?;
    s.onboarding_completed = true;
    save_app_settings(store, &s)
}

/// Effective models directory: the validated override, or `<data_dir>/models`.
pub fn effective_models_dir(store: &LocalStore, settings: &AppSettings) -> std::path::PathBuf {
    settings
        .models_dir_override
        .as_deref()
        .map(str::trim)
        .filter(|d| !d.is_empty() && std::path::Path::new(d).is_absolute())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| store.data_dir().join("models"))
}

/// Load typed settings, filling missing fields with defaults (forward compatible).
pub fn load_app_settings(store: &LocalStore) -> StorageResult<AppSettings> {
    let Some(raw) = store.get_setting_raw(APP_SETTINGS_KEY)? else {
        return Ok(AppSettings::default());
    };
    let mut merged = serde_json::to_value(AppSettings::default())?;
    if let (Some(base), Some(over)) = (merged.as_object_mut(), raw.as_object()) {
        for (k, v) in over {
            if base.contains_key(k) {
                base.insert(k.clone(), v.clone());
            }
        }
    }
    Ok(serde_json::from_value(merged).unwrap_or_default())
}

pub fn save_app_settings(store: &LocalStore, settings: &AppSettings) -> StorageResult<AppSettings> {
    validate(settings)?;
    let value = serde_json::to_value(settings)?;
    if contains_secret(&value) {
        return Err(reject_secret());
    }
    store.set_setting_raw(APP_SETTINGS_KEY, &value)?;
    Ok(settings.clone())
}
