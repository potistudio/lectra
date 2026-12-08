use crate::models::SessionPolicy;
use thiserror::Error;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PolicyAction {
    ServerSync,
    RemoteAudio,
    RemoteTranscript,
    RemoteSummary,
    CloudAi,
    CloudStorage,
    McpExpose,
}

#[derive(Debug, Error)]
pub enum PolicyError {
    #[error("Policy denied external action '{action}': {reason}")]
    Denied { action: &'static str, reason: &'static str },
}

pub fn assert_allowed(policy: &SessionPolicy, action: PolicyAction) -> Result<(), PolicyError> {
    match action {
        PolicyAction::ServerSync if !policy.server_sync_allowed => Err(PolicyError::Denied {
            action: "server_sync",
            reason: "server_sync_allowed is false",
        }),
        PolicyAction::RemoteAudio if !(policy.server_sync_allowed && policy.remote_audio_allowed) => {
            Err(PolicyError::Denied {
                action: "remote_audio",
                reason: "remote_audio_allowed or server_sync_allowed is false",
            })
        }
        PolicyAction::RemoteTranscript
            if !(policy.server_sync_allowed && policy.remote_transcript_allowed) =>
        {
            Err(PolicyError::Denied {
                action: "remote_transcript",
                reason: "remote_transcript_allowed or server_sync_allowed is false",
            })
        }
        PolicyAction::RemoteSummary
            if !(policy.server_sync_allowed && policy.remote_summary_allowed) =>
        {
            Err(PolicyError::Denied {
                action: "remote_summary",
                reason: "remote_summary_allowed or server_sync_allowed is false",
            })
        }
        PolicyAction::CloudAi if !policy.cloud_ai_allowed => Err(PolicyError::Denied {
            action: "cloud_ai",
            reason: "cloud_ai_allowed is false; unpermitted cloud fallback is forbidden",
        }),
        PolicyAction::CloudStorage if !policy.cloud_storage_allowed => Err(PolicyError::Denied {
            action: "cloud_storage",
            reason: "cloud_storage_allowed is false",
        }),
        PolicyAction::McpExpose if !policy.mcp_allowed => Err(PolicyError::Denied {
            action: "mcp_expose",
            reason: "mcp_allowed is false",
        }),
        _ => Ok(()),
    }
}

const REDACTED: &str = "[REDACTED_SECRET]";

/// Token prefixes that are secrets on their own (GitHub, OpenAI-style, Lectra, Google API keys,
/// Slack). Matched at a word boundary.
const SECRET_PREFIXES: &[(&str, bool)] = &[
    // (prefix, case_sensitive)
    ("ghp_", false),
    ("gho_", false),
    ("ghu_", false),
    ("ghs_", false),
    ("ghr_", false),
    ("github_pat_", false),
    ("sk-", false),
    ("lct_", false),
    ("AIza", true),
    ("xoxb-", false),
    ("xoxp-", false),
    ("xoxa-", false),
];

fn is_ident_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '-'
}

/// Characters that may appear inside a bare token/credential value.
fn is_token_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | '~' | '+' | '/' | '=' | '%')
}

fn is_secret_key(key: &str) -> bool {
    let k = key.to_ascii_lowercase();
    k == "authorization"
        || k == "auth"
        || k == "cookie"
        || k.ends_with("token")
        || k.ends_with("key")
        || k.ends_with("password")
        || k.ends_with("passwd")
        || k.ends_with("secret")
        || k.ends_with("credential")
        || k.ends_with("credentials")
}

fn starts_with_ci(chars: &[char], i: usize, lit: &str, case_sensitive: bool) -> bool {
    let mut k = i;
    for c in lit.chars() {
        match chars.get(k) {
            Some(x) if (case_sensitive && *x == c) || (!case_sensitive && x.eq_ignore_ascii_case(&c)) => k += 1,
            _ => return false,
        }
    }
    true
}

/// Redact secrets from diagnostic/log strings (M3). Handles:
/// `Bearer <token>` / `Basic <creds>`, `Authorization: ...` (rest of line),
/// `ghp_/gho_/ghu_/ghs_/ghr_/github_pat_`, `sk-...`, `lct_...`, `AIza...`, Slack `xox?-`,
/// `?access_token=...` / `api_key=...` / `password=...` style pairs, and JSON string values of
/// secret-like keys (`"token":"..."`, `"api_key":"..."`, `"password":"..."`).
/// Whitespace and all non-secret text are preserved.
pub fn redact_log_message(message: &str) -> String {
    let chars: Vec<char> = message.chars().collect();
    let n = chars.len();
    let mut out = String::with_capacity(message.len());
    let mut i = 0;
    while i < n {
        let c = chars[i];
        let at_boundary = i == 0 || !is_ident_char(chars[i - 1]);

        // 1. JSON: "secret_key" : "value"
        if c == '"' {
            let mut k = i + 1;
            while k < n && chars[k] != '"' && k - i <= 64 {
                k += 1;
            }
            if k < n && chars[k] == '"' {
                let key: String = chars[i + 1..k].iter().collect();
                let mut v = k + 1;
                while v < n && chars[v].is_whitespace() {
                    v += 1;
                }
                if is_secret_key(&key) && v < n && chars[v] == ':' {
                    v += 1;
                    while v < n && chars[v].is_whitespace() {
                        v += 1;
                    }
                    if v < n && chars[v] == '"' {
                        out.extend(&chars[i..=v]);
                        out.push_str(REDACTED);
                        let mut e = v + 1;
                        while e < n && chars[e] != '"' {
                            if chars[e] == '\\' {
                                e += 1;
                            }
                            e += 1;
                        }
                        i = e.min(n);
                        continue;
                    }
                }
            }
        }

        if at_boundary && c.is_ascii_alphabetic() {
            // 2. Authorization header: redact the rest of the line / quoted value.
            if starts_with_ci(&chars, i, "authorization", false) {
                let mut v = i + "authorization".len();
                while v < n && chars[v] == ' ' {
                    v += 1;
                }
                if v < n && (chars[v] == ':' || chars[v] == '=') {
                    out.extend(&chars[i..=v]);
                    out.push(' ');
                    out.push_str(REDACTED);
                    let mut e = v + 1;
                    while e < n && !matches!(chars[e], '\n' | '\r' | '"' | '\'') {
                        e += 1;
                    }
                    i = e;
                    continue;
                }
            }
            // 3. Bearer / Basic credentials.
            let mut consumed = false;
            for scheme in ["bearer", "basic", "token"] {
                if starts_with_ci(&chars, i, scheme, false) {
                    let mut v = i + scheme.len();
                    let ws_start = v;
                    while v < n && chars[v] == ' ' {
                        v += 1;
                    }
                    if v > ws_start && v < n && is_token_char(chars[v]) && (scheme != "token" || v - ws_start == 1) {
                        let mut e = v;
                        while e < n && is_token_char(chars[e]) {
                            e += 1;
                        }
                        // "token <word>" only counts when the value looks like a credential.
                        if scheme != "token" || e - v >= 16 {
                            out.extend(&chars[i..v]);
                            out.push_str(REDACTED);
                            i = e;
                            consumed = true;
                            break;
                        }
                    }
                }
            }
            if consumed {
                continue;
            }
        }

        if at_boundary {
            // 4. Self-identifying secret prefixes.
            if let Some((prefix, _)) = SECRET_PREFIXES
                .iter()
                .find(|(p, cs)| starts_with_ci(&chars, i, p, *cs))
            {
                let mut e = i + prefix.chars().count();
                let body_start = e;
                while e < n && is_token_char(chars[e]) {
                    e += 1;
                }
                if e - body_start >= 4 {
                    out.push_str(REDACTED);
                    i = e;
                    continue;
                }
            }
            // 5. key=value / key: value pairs (query strings, env dumps, CLI args).
            if is_ident_char(c) {
                let mut k = i;
                while k < n && is_ident_char(chars[k]) {
                    k += 1;
                }
                let key: String = chars[i..k].iter().collect();
                if k < n && (chars[k] == '=' || chars[k] == ':') && is_secret_key(&key) {
                    let mut v = k + 1;
                    while v < n && chars[v] == ' ' && chars[k] == ':' {
                        v += 1;
                    }
                    let mut e = v;
                    while e < n && !matches!(chars[e], '&' | '"' | '\'' | ',' | ';' | ')' | ']' | '}') && !chars[e].is_whitespace() {
                        e += 1;
                    }
                    if e > v {
                        out.extend(&chars[i..v]);
                        out.push_str(REDACTED);
                        i = e;
                        continue;
                    }
                }
                // copy the whole identifier so prefixes are only matched at word starts
                out.extend(&chars[i..k]);
                i = k;
                continue;
            }
        }

        out.push(c);
        i += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::redact_log_message as r;

    #[test]
    fn redacts_all_known_secret_shapes() {
        let cases = [
            "Authorization: Bearer abc.def.ghi",
            "curl -H 'authorization: Basic dXNlcjpwYXNz'",
            "got Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig from server",
            "token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 leaked",
            "gho_abcd1234 ghu_abcd1234 ghs_abcd1234 ghr_abcd1234 github_pat_11ABCDEF_xyz",
            "OPENAI sk-proj-1234567890abcdef",
            "device token lct_0123456789abcdef",
            "google key AIzaSyA-1234567890abcdefghijklmnop",
            "GET https://x.example/cb?code=1&access_token=ya29.SECRETVALUE&state=2",
            r#"{"token":"SECRETVALUE","ok":true}"#,
            r#"{"api_key" : "SECRETVALUE"}"#,
            r#"{"password":"SECRETVALUE"}"#,
            "api_key=SECRETVALUE password=SECRETVALUE",
            "auth failed api_key=sk-1234567890 token=lct_secret",
        ];
        for c in cases {
            let out = r(c);
            for needle in [
                "abc.def.ghi",
                "dXNlcjpwYXNz",
                "eyJhbGciOiJIUzI1NiJ9",
                "ABCDEFGHIJKLMNOP",
                "abcd1234",
                "11ABCDEF",
                "proj-1234567890",
                "0123456789abcdef",
                "SyA-1234567890",
                "SECRETVALUE",
                "sk-1234567890",
                "lct_secret",
            ] {
                assert!(!out.contains(needle), "{:?} leaked {:?} in {:?}", c, needle, out);
            }
            assert!(out.contains("[REDACTED_SECRET]"), "{:?} -> {:?}", c, out);
        }
    }

    #[test]
    fn keeps_ordinary_text() {
        let s = "worker exited during 'transcribe' (exit status: 7)\n録音を保存しました task-runner desk-top";
        assert_eq!(r(s), s);
        assert_eq!(r("state=2&code=abc"), "state=2&code=abc");
        assert!(r(r#"{"state":"ok","token_count":3}"#).contains(r#""state":"ok""#));
    }
}
