//! Persistent local sync outbox (SPEC-01 §9, §10).
//!
//! - Changes are enqueued ONLY when the session policy allows the specific transfer
//!   (`server_sync_allowed` + `remote_*_allowed` for the server, `cloud_storage_allowed` for
//!   Google Drive and other cloud connectors). The policy is re-checked right before sending,
//!   so revoking a permission stops queued items.
//! - Connecting to a server never enqueues existing sessions (`on_server_connected`).
//! - 429/5xx/network errors are retried with exponential backoff; 401 parks the entry until
//!   re-authentication; 403 is a permission error (no retry); 409/412 or a changed remote
//!   version is a conflict that requires an explicit resolution. Nothing is ever deleted remotely.
//! - Each (session, connector) has exactly one sync owner: `desktop` (default) or `server`.
//!   Switching owner keeps the external file id (handover) and stops the old desktop queue.
//!
//! The actual network transport is abstracted behind `SyncTransport`; this crate ships no
//! HTTP client, so the desktop app stays fully functional offline.

use crate::models::SessionPolicy;
use crate::policy::{assert_allowed, PolicyAction, PolicyError};
use crate::storage::{LocalStore, StorageError, UNDELIVERED_OUTBOX_STATUSES};
use chrono::{DateTime, Duration, SecondsFormat, Utc};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

pub const BACKOFF_BASE_SECS: i64 = 5;
pub const BACKOFF_MAX_SECS: i64 = 3600;
pub const MAX_SEND_ATTEMPTS: i32 = 10;
pub const SUPPORTED_SERVER_API_MAJOR: u32 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncTarget {
    Server,
    GoogleDrive,
}

impl SyncTarget {
    pub fn wire(&self) -> &'static str {
        match self {
            SyncTarget::Server => "server",
            SyncTarget::GoogleDrive => "google_drive",
        }
    }
    fn parse(s: &str) -> Self {
        match s {
            "google_drive" => SyncTarget::GoogleDrive,
            _ => SyncTarget::Server,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncEntity {
    SessionMetadata,
    Audio,
    Transcript,
    Summary,
    ExportFile,
}

impl SyncEntity {
    pub fn wire(&self) -> &'static str {
        match self {
            SyncEntity::SessionMetadata => "session_metadata",
            SyncEntity::Audio => "audio",
            SyncEntity::Transcript => "transcript",
            SyncEntity::Summary => "summary",
            SyncEntity::ExportFile => "export_file",
        }
    }
    fn parse(s: &str) -> Self {
        match s {
            "audio" => SyncEntity::Audio,
            "transcript" => SyncEntity::Transcript,
            "summary" => SyncEntity::Summary,
            "export_file" => SyncEntity::ExportFile,
            _ => SyncEntity::SessionMetadata,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutboxStatus {
    Pending,
    InFlight,
    Sent,
    NeedsReauth,
    PermissionDenied,
    Conflict,
    Failed,
    Cancelled,
}

impl OutboxStatus {
    pub fn wire(&self) -> &'static str {
        match self {
            OutboxStatus::Pending => "pending",
            OutboxStatus::InFlight => "in_flight",
            OutboxStatus::Sent => "sent",
            OutboxStatus::NeedsReauth => "needs_reauth",
            OutboxStatus::PermissionDenied => "permission_denied",
            OutboxStatus::Conflict => "conflict",
            OutboxStatus::Failed => "failed",
            OutboxStatus::Cancelled => "cancelled",
        }
    }
    fn parse(s: &str) -> Self {
        match s {
            "in_flight" => OutboxStatus::InFlight,
            "sent" => OutboxStatus::Sent,
            "needs_reauth" => OutboxStatus::NeedsReauth,
            "permission_denied" => OutboxStatus::PermissionDenied,
            "conflict" => OutboxStatus::Conflict,
            "failed" => OutboxStatus::Failed,
            "cancelled" => OutboxStatus::Cancelled,
            _ => OutboxStatus::Pending,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConflictResolution {
    /// Keep the externally edited file and upload ours as a new file/version.
    CreateNewRemoteVersion,
    /// User explicitly confirmed overwriting the external edit.
    OverwriteConfirmed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OutboxEntry {
    pub outbox_id: String,
    pub session_id: String,
    pub target: SyncTarget,
    pub entity_type: SyncEntity,
    pub entity_id: String,
    pub revision_id: Option<String>,
    pub payload_hash: String,
    pub status: OutboxStatus,
    pub attempts: i32,
    pub next_retry_at: Option<String>,
    pub last_error: Option<String>,
    pub base_remote_version: Option<String>,
    pub resolution: Option<ConflictResolution>,
    pub created_at: String,
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncOwner {
    Desktop,
    Server,
}

impl SyncOwner {
    fn wire(&self) -> &'static str {
        match self {
            SyncOwner::Desktop => "desktop",
            SyncOwner::Server => "server",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConnectorBinding {
    pub binding_id: String,
    pub session_id: String,
    pub connector_kind: String,
    pub account_id: String,
    pub external_file_id: Option<String>,
    pub last_synced_revision_id: Option<String>,
    pub last_remote_version: Option<String>,
    pub sync_owner: SyncOwner,
    pub status: String,
    pub updated_at: String,
}

#[derive(Debug, Error)]
pub enum SyncError {
    #[error(transparent)]
    PolicyDenied(#[from] PolicyError),
    #[error("sync for this destination is owned by '{owner:?}', not the desktop")]
    NotOwner { owner: SyncOwner },
    #[error("not found: {0}")]
    NotFound(String),
    #[error("invalid state: {0}")]
    InvalidState(String),
    #[error(transparent)]
    Storage(#[from] StorageError),
    #[error("SQLite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
}

pub type SyncResult<T> = Result<T, SyncError>;

fn ts(t: DateTime<Utc>) -> String {
    t.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn parse_ts(s: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(s).ok().map(|d| d.with_timezone(&Utc))
}

/// Policy actions that must ALL be allowed for a given transfer.
pub fn required_actions(target: SyncTarget, entity: SyncEntity) -> Vec<PolicyAction> {
    match target {
        SyncTarget::Server => match entity {
            SyncEntity::SessionMetadata => vec![PolicyAction::ServerSync],
            SyncEntity::Audio => vec![PolicyAction::ServerSync, PolicyAction::RemoteAudio],
            SyncEntity::Transcript | SyncEntity::ExportFile => {
                vec![PolicyAction::ServerSync, PolicyAction::RemoteTranscript]
            }
            SyncEntity::Summary => vec![PolicyAction::ServerSync, PolicyAction::RemoteSummary],
        },
        SyncTarget::GoogleDrive => vec![PolicyAction::CloudStorage],
    }
}

pub fn check_policy(policy: &SessionPolicy, target: SyncTarget, entity: SyncEntity) -> Result<(), PolicyError> {
    for action in required_actions(target, entity) {
        assert_allowed(policy, action)?;
    }
    Ok(())
}

/// Deterministic exponential backoff: base * 2^(attempts-1), capped, honoring Retry-After.
pub fn backoff_delay(attempts: i32, retry_after_secs: Option<u64>) -> Duration {
    let exp = (attempts.max(1) - 1).min(20) as u32;
    let secs = BACKOFF_BASE_SECS.saturating_mul(1i64 << exp).min(BACKOFF_MAX_SECS);
    let ra = retry_after_secs.map(|r| (r as i64).min(BACKOFF_MAX_SECS)).unwrap_or(0);
    Duration::seconds(secs.max(ra))
}

const ENTRY_COLS: &str = "outbox_id, session_id, target, entity_type, entity_id, revision_id, payload_hash, status, attempts, next_retry_at, last_error, base_remote_version, resolution, created_at, updated_at";

fn row_to_entry(r: &rusqlite::Row<'_>) -> rusqlite::Result<OutboxEntry> {
    let target: String = r.get(2)?;
    let entity: String = r.get(3)?;
    let status: String = r.get(7)?;
    let resolution: Option<String> = r.get(12)?;
    Ok(OutboxEntry {
        outbox_id: r.get(0)?,
        session_id: r.get(1)?,
        target: SyncTarget::parse(&target),
        entity_type: SyncEntity::parse(&entity),
        entity_id: r.get(4)?,
        revision_id: r.get(5)?,
        payload_hash: r.get(6)?,
        status: OutboxStatus::parse(&status),
        attempts: r.get(8)?,
        next_retry_at: r.get(9)?,
        last_error: r.get(10)?,
        base_remote_version: r.get(11)?,
        resolution: resolution.and_then(|s| serde_json::from_str(&format!("\"{}\"", s)).ok()),
        created_at: r.get(13)?,
        updated_at: r.get(14)?,
    })
}

pub fn get_entry(store: &LocalStore, outbox_id: &str) -> SyncResult<OutboxEntry> {
    store
        .conn()
        .query_row(
            &format!("SELECT {} FROM sync_outbox WHERE outbox_id = ?1", ENTRY_COLS),
            params![outbox_id],
            row_to_entry,
        )
        .optional()?
        .ok_or_else(|| SyncError::NotFound(format!("outbox entry {}", outbox_id)))
}

pub fn list_entries(store: &LocalStore, session_id: Option<&str>) -> SyncResult<Vec<OutboxEntry>> {
    let conn = store.conn();
    let (sql, has_param) = match session_id {
        Some(_) => (
            format!("SELECT {} FROM sync_outbox WHERE session_id = ?1 ORDER BY created_at ASC, rowid ASC", ENTRY_COLS),
            true,
        ),
        None => (format!("SELECT {} FROM sync_outbox ORDER BY created_at ASC, rowid ASC", ENTRY_COLS), false),
    };
    let mut stmt = conn.prepare(&sql)?;
    let rows = if has_param {
        stmt.query_map(params![session_id.unwrap_or_default()], row_to_entry)?
            .collect::<Result<Vec<_>, _>>()?
    } else {
        stmt.query_map([], row_to_entry)?.collect::<Result<Vec<_>, _>>()?
    };
    Ok(rows)
}

// ------------------------------------------------------------------ connector bindings

const BINDING_COLS: &str = "binding_id, session_id, connector_kind, account_id, external_file_id, last_synced_revision_id, last_remote_version, sync_owner, status, updated_at";

fn row_to_binding(r: &rusqlite::Row<'_>) -> rusqlite::Result<ConnectorBinding> {
    let owner: String = r.get(7)?;
    Ok(ConnectorBinding {
        binding_id: r.get(0)?,
        session_id: r.get(1)?,
        connector_kind: r.get(2)?,
        account_id: r.get(3)?,
        external_file_id: r.get(4)?,
        last_synced_revision_id: r.get(5)?,
        last_remote_version: r.get(6)?,
        sync_owner: if owner == "server" { SyncOwner::Server } else { SyncOwner::Desktop },
        status: r.get(8)?,
        updated_at: r.get(9)?,
    })
}

pub fn get_binding(store: &LocalStore, session_id: &str, target: SyncTarget) -> SyncResult<Option<ConnectorBinding>> {
    Ok(store
        .conn()
        .query_row(
            &format!(
                "SELECT {} FROM connector_bindings WHERE session_id = ?1 AND connector_kind = ?2 ORDER BY updated_at DESC LIMIT 1",
                BINDING_COLS
            ),
            params![session_id, target.wire()],
            row_to_binding,
        )
        .optional()?)
}

pub fn get_binding_by_id(store: &LocalStore, binding_id: &str) -> SyncResult<ConnectorBinding> {
    store
        .conn()
        .query_row(
            &format!("SELECT {} FROM connector_bindings WHERE binding_id = ?1", BINDING_COLS),
            params![binding_id],
            row_to_binding,
        )
        .optional()?
        .ok_or_else(|| SyncError::NotFound(format!("binding {}", binding_id)))
}

/// Create (or return existing) binding for a session/destination. Owner defaults to desktop.
/// `account_id` must be a non-secret account identifier (e.g. Google account `sub`/email).
pub fn bind_connector(
    store: &LocalStore,
    session_id: &str,
    target: SyncTarget,
    account_id: &str,
) -> SyncResult<ConnectorBinding> {
    store.get_session(session_id)?;
    if crate::settings::looks_like_secret(account_id) {
        return Err(SyncError::InvalidState("account_id must not contain credentials".into()));
    }
    if let Some(existing) = get_binding(store, session_id, target)? {
        if existing.account_id == account_id {
            return Ok(existing);
        }
        return Err(SyncError::InvalidState(format!(
            "session already bound to another {} account; changing the destination requires an explicit rebind",
            target.wire()
        )));
    }
    let binding_id = Uuid::new_v4().to_string();
    store.conn().execute(
        "INSERT INTO connector_bindings (binding_id, session_id, connector_kind, account_id, sync_owner, status, updated_at)
         VALUES (?1, ?2, ?3, ?4, 'desktop', 'bound', ?5)",
        params![binding_id, session_id, target.wire(), account_id, ts(Utc::now())],
    )?;
    get_binding_by_id(store, &binding_id)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OwnerSwitchReport {
    pub binding: ConnectorBinding,
    pub previous_owner: SyncOwner,
    pub cancelled_desktop_entries: usize,
    pub external_file_id_carried_over: Option<String>,
}

/// Switch the single sync owner. External ids are kept (handover) and, when the server takes
/// over, the desktop's undelivered queue for that destination is stopped.
pub fn switch_sync_owner(store: &LocalStore, binding_id: &str, new_owner: SyncOwner) -> SyncResult<OwnerSwitchReport> {
    let binding = get_binding_by_id(store, binding_id)?;
    let previous = binding.sync_owner;
    let now = ts(Utc::now());
    let mut cancelled = 0;
    if previous != new_owner {
        if previous == SyncOwner::Desktop {
            cancelled = store.conn().execute(
                &format!(
                    "UPDATE sync_outbox SET status = 'cancelled', updated_at = ?1, last_error = 'sync owner switched to server'
                     WHERE session_id = ?2 AND target = ?3 AND status IN {}",
                    UNDELIVERED_OUTBOX_STATUSES
                ),
                params![now, binding.session_id, binding.connector_kind],
            )?;
        }
        store.conn().execute(
            "UPDATE connector_bindings SET sync_owner = ?1, updated_at = ?2 WHERE binding_id = ?3",
            params![new_owner.wire(), now, binding_id],
        )?;
    }
    let updated = get_binding_by_id(store, binding_id)?;
    Ok(OwnerSwitchReport {
        external_file_id_carried_over: updated.external_file_id.clone(),
        binding: updated,
        previous_owner: previous,
        cancelled_desktop_entries: cancelled,
    })
}

// ------------------------------------------------------------------ enqueue / schedule

/// Enqueue a local change for an external destination, only if the session policy allows it
/// and the desktop owns the destination. Idempotent on (target, entity, entity_id, payload_hash).
#[allow(clippy::too_many_arguments)]
pub fn enqueue_change(
    store: &LocalStore,
    session_id: &str,
    target: SyncTarget,
    entity: SyncEntity,
    entity_id: &str,
    revision_id: Option<&str>,
    payload_hash: &str,
) -> SyncResult<OutboxEntry> {
    let session = store.get_session(session_id)?;
    check_policy(&session.policy, target, entity)?;

    let binding = get_binding(store, session_id, target)?;
    if let Some(b) = &binding {
        if b.sync_owner != SyncOwner::Desktop {
            return Err(SyncError::NotOwner { owner: b.sync_owner });
        }
    }

    let existing = store
        .conn()
        .query_row(
            &format!(
                "SELECT {} FROM sync_outbox WHERE session_id = ?1 AND target = ?2 AND entity_type = ?3 AND entity_id = ?4 AND payload_hash = ?5
                 AND status NOT IN ('cancelled','failed') ORDER BY created_at DESC LIMIT 1",
                ENTRY_COLS
            ),
            params![session_id, target.wire(), entity.wire(), entity_id, payload_hash],
            row_to_entry,
        )
        .optional()?;
    if let Some(e) = existing {
        return Ok(e); // already queued or already delivered with identical content
    }

    let now = ts(Utc::now());
    let outbox_id = Uuid::new_v4().to_string();
    store.conn().execute(
        "INSERT INTO sync_outbox (outbox_id, session_id, target, entity_type, entity_id, revision_id, payload_hash, status, attempts, next_retry_at, base_remote_version, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending', 0, ?8, ?9, ?8, ?8)",
        params![
            outbox_id,
            session_id,
            target.wire(),
            entity.wire(),
            entity_id,
            revision_id,
            payload_hash,
            now,
            binding.and_then(|b| b.last_remote_version)
        ],
    )?;
    get_entry(store, &outbox_id)
}

/// Pending entries whose retry time has arrived.
pub fn due_entries(store: &LocalStore, now: DateTime<Utc>, limit: usize) -> SyncResult<Vec<OutboxEntry>> {
    let mut stmt = store.conn().prepare(&format!(
        "SELECT {} FROM sync_outbox WHERE status = 'pending' ORDER BY created_at ASC, rowid ASC",
        ENTRY_COLS
    ))?;
    let rows = stmt.query_map([], row_to_entry)?;
    let mut out = Vec::new();
    for r in rows {
        let e = r?;
        let due = e
            .next_retry_at
            .as_deref()
            .and_then(parse_ts)
            .map(|t| t <= now)
            .unwrap_or(true);
        if due {
            out.push(e);
            if out.len() >= limit {
                break;
            }
        }
    }
    Ok(out)
}

fn set_status(
    store: &LocalStore,
    outbox_id: &str,
    status: OutboxStatus,
    attempts_inc: i32,
    next_retry_at: Option<String>,
    error: Option<String>,
) -> SyncResult<OutboxEntry> {
    let safe = error.map(|e| crate::policy::redact_log_message(&e));
    store.conn().execute(
        "UPDATE sync_outbox SET status = ?1, attempts = attempts + ?2, next_retry_at = ?3, last_error = ?4, updated_at = ?5 WHERE outbox_id = ?6",
        params![status.wire(), attempts_inc, next_retry_at, safe, ts(Utc::now()), outbox_id],
    )?;
    get_entry(store, outbox_id)
}

pub fn mark_in_flight(store: &LocalStore, outbox_id: &str) -> SyncResult<OutboxEntry> {
    let e = get_entry(store, outbox_id)?;
    if e.status != OutboxStatus::Pending {
        return Err(SyncError::InvalidState(format!("entry is {:?}, not pending", e.status)));
    }
    set_status(store, outbox_id, OutboxStatus::InFlight, 0, e.next_retry_at, e.last_error)
}

/// Result of one delivery attempt as reported by the transport.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum SyncOutcome {
    Delivered {
        external_id: Option<String>,
        remote_version: Option<String>,
    },
    Http {
        status: u16,
        retry_after_secs: Option<u64>,
        message: Option<String>,
    },
    Network {
        message: String,
    },
    RemoteConflict {
        observed_remote_version: String,
    },
}

/// Apply a delivery outcome: success, backoff retry, re-auth, permission error, conflict, or failure.
pub fn record_outcome(
    store: &LocalStore,
    outbox_id: &str,
    outcome: &SyncOutcome,
    now: DateTime<Utc>,
) -> SyncResult<OutboxEntry> {
    let entry = get_entry(store, outbox_id)?;
    let retry = |msg: String| -> SyncResult<OutboxEntry> {
        let attempts = entry.attempts + 1;
        if attempts >= MAX_SEND_ATTEMPTS {
            return set_status(store, outbox_id, OutboxStatus::Failed, 1, None, Some(format!("giving up after {} attempts: {}", attempts, msg)));
        }
        let ra = match outcome {
            SyncOutcome::Http { retry_after_secs, .. } => *retry_after_secs,
            _ => None,
        };
        let next = now + backoff_delay(attempts, ra);
        set_status(store, outbox_id, OutboxStatus::Pending, 1, Some(ts(next)), Some(msg))
    };

    match outcome {
        SyncOutcome::Delivered { external_id, remote_version } => {
            let updated = set_status(store, outbox_id, OutboxStatus::Sent, 1, None, None)?;
            store.conn().execute(
                "UPDATE connector_bindings SET external_file_id = COALESCE(?1, external_file_id),
                        last_synced_revision_id = COALESCE(?2, last_synced_revision_id),
                        last_remote_version = COALESCE(?3, last_remote_version),
                        status = 'synced', last_error = NULL, updated_at = ?4
                 WHERE session_id = ?5 AND connector_kind = ?6",
                params![external_id, entry.revision_id, remote_version, ts(now), entry.session_id, entry.target.wire()],
            )?;
            Ok(updated)
        }
        SyncOutcome::Http { status, message, .. } => {
            let msg = format!("HTTP {}{}", status, message.as_deref().map(|m| format!(": {}", m)).unwrap_or_default());
            match *status {
                200..=299 => record_outcome(
                    store,
                    outbox_id,
                    &SyncOutcome::Delivered { external_id: None, remote_version: None },
                    now,
                ),
                401 => set_status(store, outbox_id, OutboxStatus::NeedsReauth, 1, None, Some(format!("{} (re-authentication required)", msg))),
                403 => set_status(store, outbox_id, OutboxStatus::PermissionDenied, 1, None, Some(format!("{} (permission denied)", msg))),
                409 | 412 => set_status(store, outbox_id, OutboxStatus::Conflict, 1, None, Some(format!("{} (remote conflict)", msg))),
                429 | 500..=599 => retry(msg),
                _ => set_status(store, outbox_id, OutboxStatus::Failed, 1, None, Some(msg)),
            }
        }
        SyncOutcome::Network { message } => retry(format!("network: {}", message)),
        SyncOutcome::RemoteConflict { observed_remote_version } => set_status(
            store,
            outbox_id,
            OutboxStatus::Conflict,
            1,
            None,
            Some(format!(
                "external edit detected (expected {}, found {})",
                entry.base_remote_version.as_deref().unwrap_or("none"),
                observed_remote_version
            )),
        ),
    }
}

/// After the user re-authenticated, resume parked entries for that destination.
pub fn on_reauthenticated(store: &LocalStore, target: SyncTarget) -> SyncResult<usize> {
    let now = ts(Utc::now());
    Ok(store.conn().execute(
        "UPDATE sync_outbox SET status = 'pending', next_retry_at = ?1, updated_at = ?1 WHERE status = 'needs_reauth' AND target = ?2",
        params![now, target.wire()],
    )?)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum ConflictCheck {
    NoConflict,
    ExternalEdit { expected: Option<String>, observed: String },
}

/// Compare the remote version we last wrote with what the destination reports now.
pub fn detect_external_edit(entry: &OutboxEntry, binding: Option<&ConnectorBinding>, observed_remote_version: Option<&str>) -> ConflictCheck {
    let expected = binding
        .and_then(|b| b.last_remote_version.clone())
        .or_else(|| entry.base_remote_version.clone());
    match (expected, observed_remote_version) {
        (Some(exp), Some(obs)) if exp != obs => ConflictCheck::ExternalEdit { expected: Some(exp), observed: obs.to_string() },
        (None, Some(obs)) if binding.and_then(|b| b.external_file_id.as_ref()).is_some() => {
            // A remote file exists but we never recorded its version: treat as conflict.
            ConflictCheck::ExternalEdit { expected: None, observed: obs.to_string() }
        }
        _ => ConflictCheck::NoConflict,
    }
}

/// Explicitly resolve a conflicted entry; it becomes pending again with the chosen strategy.
pub fn resolve_conflict(store: &LocalStore, outbox_id: &str, resolution: ConflictResolution) -> SyncResult<OutboxEntry> {
    let e = get_entry(store, outbox_id)?;
    if e.status != OutboxStatus::Conflict {
        return Err(SyncError::InvalidState(format!("entry is {:?}, not in conflict", e.status)));
    }
    let wire = match resolution {
        ConflictResolution::CreateNewRemoteVersion => "create_new_remote_version",
        ConflictResolution::OverwriteConfirmed => "overwrite_confirmed",
    };
    let now = ts(Utc::now());
    store.conn().execute(
        "UPDATE sync_outbox SET status = 'pending', resolution = ?1, next_retry_at = ?2, updated_at = ?2 WHERE outbox_id = ?3",
        params![wire, now, outbox_id],
    )?;
    get_entry(store, outbox_id)
}

/// Cancel undelivered entries that the session's CURRENT policy no longer allows.
pub fn cancel_disallowed_for_session(store: &LocalStore, session_id: &str) -> SyncResult<usize> {
    let session = store.get_session(session_id)?;
    let mut cancelled = 0;
    for e in list_entries(store, Some(session_id))? {
        let undelivered = matches!(
            e.status,
            OutboxStatus::Pending | OutboxStatus::InFlight | OutboxStatus::NeedsReauth | OutboxStatus::Conflict | OutboxStatus::PermissionDenied
        );
        if undelivered && check_policy(&session.policy, e.target, e.entity_type).is_err() {
            set_status(store, &e.outbox_id, OutboxStatus::Cancelled, 0, None, Some("policy no longer allows this transfer".into()))?;
            cancelled += 1;
        }
    }
    Ok(cancelled)
}

// ------------------------------------------------------------------ transport & draining

/// Network adapter (server API, Google Drive, ...). Implementations live outside the offline core.
pub trait SyncTransport {
    /// Current remote version of the bound external file, if any (for conflict detection).
    fn remote_version(&mut self, entry: &OutboxEntry, binding: Option<&ConnectorBinding>) -> Result<Option<String>, SyncOutcome>;
    fn send(&mut self, entry: &OutboxEntry, binding: Option<&ConnectorBinding>) -> SyncOutcome;
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProcessReport {
    pub attempted: usize,
    pub delivered: usize,
    pub retry_scheduled: usize,
    pub needs_reauth: usize,
    pub permission_denied: usize,
    pub conflicts: usize,
    pub failed: usize,
    pub cancelled_by_policy: usize,
}

/// Drain due entries once. Policy and ownership are re-checked right before each send.
pub fn process_due(store: &LocalStore, transport: &mut dyn SyncTransport, now: DateTime<Utc>, limit: usize) -> SyncResult<ProcessReport> {
    let mut report = ProcessReport::default();
    for entry in due_entries(store, now, limit)? {
        let session = match store.get_session(&entry.session_id) {
            Ok(s) => s,
            Err(_) => {
                set_status(store, &entry.outbox_id, OutboxStatus::Cancelled, 0, None, Some("session no longer exists locally".into()))?;
                report.cancelled_by_policy += 1;
                continue;
            }
        };
        if check_policy(&session.policy, entry.target, entry.entity_type).is_err() {
            set_status(store, &entry.outbox_id, OutboxStatus::Cancelled, 0, None, Some("policy no longer allows this transfer".into()))?;
            report.cancelled_by_policy += 1;
            continue;
        }
        let binding = get_binding(store, &entry.session_id, entry.target)?;
        if binding.as_ref().map(|b| b.sync_owner) == Some(SyncOwner::Server) {
            set_status(store, &entry.outbox_id, OutboxStatus::Cancelled, 0, None, Some("destination owned by server".into()))?;
            report.cancelled_by_policy += 1;
            continue;
        }

        mark_in_flight(store, &entry.outbox_id)?;
        report.attempted += 1;

        let outcome = if entry.resolution.is_some() {
            transport.send(&entry, binding.as_ref())
        } else {
            match transport.remote_version(&entry, binding.as_ref()) {
                Err(o) => o,
                Ok(observed) => match detect_external_edit(&entry, binding.as_ref(), observed.as_deref()) {
                    ConflictCheck::ExternalEdit { observed, .. } => SyncOutcome::RemoteConflict { observed_remote_version: observed },
                    ConflictCheck::NoConflict => transport.send(&entry, binding.as_ref()),
                },
            }
        };
        let updated = record_outcome(store, &entry.outbox_id, &outcome, now)?;
        match updated.status {
            OutboxStatus::Sent => report.delivered += 1,
            OutboxStatus::Pending => report.retry_scheduled += 1,
            OutboxStatus::NeedsReauth => report.needs_reauth += 1,
            OutboxStatus::PermissionDenied => report.permission_denied += 1,
            OutboxStatus::Conflict => report.conflicts += 1,
            OutboxStatus::Failed => report.failed += 1,
            _ => {}
        }
    }
    Ok(report)
}

// ------------------------------------------------------------------ optional server connection

/// `limits` object of `GET /v1/capabilities`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ServerLimits {
    #[serde(default)]
    pub max_audio_chunk_bytes: u64,
}

/// Response shape of `GET /v1/capabilities` (SPEC-02 §5), mirroring `server/`:
/// `features` is a `{name: enabled}` map and `limits.max_audio_chunk_bytes` bounds uploads.
/// Unknown fields (`models`, `workers`, ...) are ignored. For robustness a legacy
/// `features: ["sync", ...]` list is also accepted (every listed feature = enabled).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ServerCapabilities {
    pub api_version: String,
    #[serde(default)]
    pub server_version: Option<String>,
    #[serde(default)]
    pub schema_version: Option<String>,
    #[serde(default, deserialize_with = "deserialize_features")]
    pub features: std::collections::BTreeMap<String, bool>,
    #[serde(default)]
    pub limits: ServerLimits,
}

impl ServerCapabilities {
    pub fn feature_enabled(&self, name: &str) -> bool {
        self.features.get(name).copied().unwrap_or(false)
    }
}

fn deserialize_features<'de, D>(d: D) -> Result<std::collections::BTreeMap<String, bool>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Features {
        Map(std::collections::BTreeMap<String, bool>),
        List(Vec<String>),
    }
    Ok(match Option::<Features>::deserialize(d)? {
        Some(Features::Map(m)) => m,
        Some(Features::List(l)) => l.into_iter().map(|f| (f, true)).collect(),
        None => Default::default(),
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CapabilityCheck {
    pub compatible: bool,
    pub reason: Option<String>,
    pub enabled_features: Vec<String>,
    pub missing_features: Vec<String>,
}

pub fn evaluate_capabilities(caps: &ServerCapabilities, requested_features: &[&str]) -> CapabilityCheck {
    let major = caps
        .api_version
        .trim_start_matches('v')
        .split('.')
        .next()
        .and_then(|m| m.parse::<u32>().ok());
    let schema_ok = caps.schema_version.as_deref().map(|v| v.starts_with("1.")).unwrap_or(true);
    let (compatible, reason) = match major {
        Some(SUPPORTED_SERVER_API_MAJOR) if schema_ok => (true, None),
        Some(SUPPORTED_SERVER_API_MAJOR) => (false, Some("unsupported exchange schema version".to_string())),
        Some(m) => (false, Some(format!("unsupported API major version {}", m))),
        None => (false, Some(format!("unparseable api_version '{}'", caps.api_version))),
    };
    let mut enabled = Vec::new();
    let mut missing = Vec::new();
    for f in requested_features {
        if caps.feature_enabled(f) {
            enabled.push(f.to_string());
        } else {
            missing.push(f.to_string());
        }
    }
    CapabilityCheck {
        compatible,
        reason,
        enabled_features: if compatible { enabled } else { vec![] },
        missing_features: missing,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerConnectionState {
    pub server_url: String,
    pub capability_check: CapabilityCheck,
    pub connected_at: String,
    /// Always 0: connecting never bulk-sends existing sessions (SPEC-01 §10).
    pub enqueued_on_connect: usize,
}

/// Record a successful capability handshake. Deliberately does NOT enqueue any existing data;
/// sessions are only synced after the user enables sync for them and a change is enqueued.
pub fn on_server_connected(
    store: &LocalStore,
    server_url: &str,
    caps: &ServerCapabilities,
    requested_features: &[&str],
) -> SyncResult<ServerConnectionState> {
    let check = evaluate_capabilities(caps, requested_features);
    if !check.compatible {
        return Err(SyncError::InvalidState(check.reason.unwrap_or_else(|| "incompatible server".into())));
    }
    let mut settings = crate::settings::load_app_settings(store)?;
    settings.server_url = Some(server_url.to_string());
    crate::settings::save_app_settings(store, &settings)?;
    crate::settings::set_setting(store, "server_capabilities", &serde_json::to_value(caps).map_err(StorageError::from)?)?;
    Ok(ServerConnectionState {
        server_url: server_url.to_string(),
        capability_check: check,
        connected_at: ts(Utc::now()),
        enqueued_on_connect: 0,
    })
}

/// On startup, entries left `in_flight` by a crash/power loss are re-queued (the transport must
/// be idempotent on `outbox_id`, so a resend cannot create duplicates).
pub fn recover_in_flight(store: &LocalStore) -> SyncResult<usize> {
    let now = ts(Utc::now());
    Ok(store.conn().execute(
        "UPDATE sync_outbox SET status = 'pending', next_retry_at = ?1, updated_at = ?1 WHERE status = 'in_flight'",
        params![now],
    )?)
}
