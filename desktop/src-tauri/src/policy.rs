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

/// Redact secrets and sensitive content from diagnostic log strings.
pub fn redact_log_message(message: &str) -> String {
    let mut out = String::with_capacity(message.len());
    for token in message.split_whitespace() {
        let lower = token.to_ascii_lowercase();
        let is_secret = lower.starts_with("sk-")
            || lower.starts_with("lct_")
            || lower.starts_with("aiza")
            || lower.contains("api_key=")
            || lower.contains("token=")
            || lower.contains("password=");
        if !out.is_empty() {
            out.push(' ');
        }
        if is_secret {
            out.push_str("[REDACTED_SECRET]");
        } else {
            out.push_str(token);
        }
    }
    out
}
