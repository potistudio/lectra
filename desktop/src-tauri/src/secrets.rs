//! Cloud API keys in the OS secure store (macOS Keychain / Windows Credential Manager).
//!
//! Keys never touch app settings, SQLite, logs or the UI: the UI can only set, delete, or ask
//! whether a key is configured. The key is read only right before a cloud request is sent.

use crate::settings::CLOUD_PROVIDERS;

const SERVICE: &str = "Lectra";

fn entry(provider: &str) -> Result<keyring::Entry, String> {
    if !CLOUD_PROVIDERS.contains(&provider) {
        return Err(format!("unknown cloud provider: {provider}"));
    }
    keyring::Entry::new(SERVICE, &format!("cloud-api:{provider}")).map_err(|e| e.to_string())
}

pub fn set_api_key(provider: &str, key: &str) -> Result<(), String> {
    set_api_key_localized(provider, key, "ja")
}

pub fn set_api_key_localized(provider: &str, key: &str, locale: &str) -> Result<(), String> {
    let en = locale == "en";
    let key = key.trim();
    if key.is_empty() {
        return Err(if en { "API key is empty".into() } else { "API キーが空です".into() });
    }
    if key.len() > 512 || key.chars().any(char::is_whitespace) {
        return Err(if en { "Invalid API key format".into() } else { "API キーの形式が正しくありません".into() });
    }
    entry(provider)?.set_password(key).map_err(|e| if en {
        format!("Failed to save to the OS key store: {e}")
    } else {
        format!("OS のキーストアに保存できませんでした: {e}")
    })
}

pub fn get_api_key(provider: &str) -> Result<Option<String>, String> {
    get_api_key_localized(provider, "ja")
}

pub fn get_api_key_localized(provider: &str, locale: &str) -> Result<Option<String>, String> {
    match entry(provider)?.get_password() {
        Ok(k) => Ok(Some(k)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(if locale == "en" {
            format!("Failed to read from the OS key store: {e}")
        } else {
            format!("OS のキーストアを読めませんでした: {e}")
        }),
    }
}

pub fn delete_api_key(provider: &str) -> Result<(), String> {
    delete_api_key_localized(provider, "ja")
}

pub fn delete_api_key_localized(provider: &str, locale: &str) -> Result<(), String> {
    match entry(provider)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(if locale == "en" {
            format!("Failed to delete from the OS key store: {e}")
        } else {
            format!("OS のキーストアから削除できませんでした: {e}")
        }),
    }
}

pub fn has_api_key(provider: &str) -> bool {
    matches!(get_api_key(provider), Ok(Some(_)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unknown_provider_and_malformed_keys() {
        assert!(set_api_key("evilcorp", "k").is_err());
        assert!(set_api_key("openai", "  ").is_err());
        assert!(set_api_key("openai", "two words").is_err());
    }

    /// Touches the real OS store; run with `cargo test -- --ignored secure_store_roundtrip`.
    #[test]
    #[ignore]
    fn secure_store_roundtrip() {
        let p = "openrouter";
        let before = get_api_key(p).unwrap();
        set_api_key(p, "test-key-123").unwrap();
        assert_eq!(get_api_key(p).unwrap().as_deref(), Some("test-key-123"));
        delete_api_key(p).unwrap();
        assert_eq!(get_api_key(p).unwrap(), None);
        if let Some(k) = before {
            set_api_key(p, &k).unwrap();
        }
    }
}
