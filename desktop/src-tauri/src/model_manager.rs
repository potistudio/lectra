//! In-app model management for first-run onboarding (SPEC-01 §3.1, §4, §5).
//!
//! - Built-in catalog of ASR / LLM / embedding candidates. Nothing is downloaded automatically.
//! - Per-model state machine: `not_installed → downloading → verifying → installed`, with
//!   `failed` / `cancelled` as terminal error states. State is mirrored on disk in
//!   `<models_dir>/<model_dir>/model.json`, written atomically only after verification.
//! - Downloads stream into `<file>.part`, are hashed incrementally (SHA-256), checked against the
//!   expected hash and the free disk space, and only then atomically renamed into place. A
//!   failure or cancellation removes the partial file.
//! - Transport is pluggable (`ModelDownloader`). The default `HttpDownloader` adds no network
//!   crate: loopback `http://127.0.0.1` / `http://localhost` (tests, local mirrors) uses a tiny
//!   std-only HTTP/1.0 client, and `https://` goes through the OS-provided `curl` (macOS and
//!   Windows 10+ ship it). Any other scheme is rejected.
//! - Ollama-backed models are pulled through the local Ollama API (`/api/pull`); layer digest
//!   verification is delegated to Ollama.
//!
//! MUST (SPEC-01 §1, §4): nothing here is on the recording path. Every failure becomes a model
//! status value; recording-only mode stays fully usable when models are missing or offline.
//! This module has no dependency on `server/`.

use crate::settings::looks_like_secret;
use crate::worker_bridge::{WorkerBridge, WorkerError};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStderr, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

pub const MANIFEST_FILE: &str = "model.json";
pub const DEFAULT_OLLAMA_BASE_URL: &str = "http://127.0.0.1:11434";
const READ_BUF: usize = 256 * 1024;
const GIB: u64 = 1024 * 1024 * 1024;

// ====================================================================== catalog

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelKind {
    Asr,
    Llm,
    Embedding,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InstallMethod {
    /// Weights (+ companion files) fetched over HTTPS into `<models_dir>/<model_dir>/`.
    DirectDownload,
    /// Pulled into the local Ollama store via `POST /api/pull` (a `source_url` overrides this).
    Ollama,
}

/// One downloadable quantization variant of a catalog model.
#[derive(Debug, Clone)]
pub struct QuantizationVariant {
    pub id: &'static str,
    pub label: &'static str,
    /// Approximate download size of this variant (primary weights + companions).
    pub approx_bytes: u64,
    /// Hugging Face repository (`DirectDownload` models).
    pub repo_id: Option<&'static str>,
    /// Weights file verified against `primary_sha256` (the LFS object id pinned per variant).
    pub primary_file: &'static str,
    pub primary_sha256: Option<&'static str>,
    /// Ollama tag (`Ollama` models).
    pub ollama_tag: Option<&'static str>,
}

#[derive(Debug, Clone)]
pub struct CatalogEntry {
    pub model_id: &'static str,
    pub display_name: &'static str,
    pub kind: ModelKind,
    pub family: &'static str,
    pub parameters: &'static str,
    pub recommended_ram_gb: Option<u32>,
    pub low_memory: bool,
    pub install_method: InstallMethod,
    pub default_quantization: &'static str,
    pub quantizations: &'static [QuantizationVariant],
    /// Small files the runtime needs next to the weights (config, tokenizer, ...). Downloaded
    /// from the same repository as the primary file; no pinned hash (their SHA-256 is recorded).
    pub companion_files: &'static [&'static str],
    pub reference_url: Option<&'static str>,
    pub notes: &'static str,
}

impl CatalogEntry {
    pub fn default_variant(&self) -> &'static QuantizationVariant {
        self.variant(self.default_quantization).expect("catalog default quantization exists")
    }

    pub fn variant(&self, id: &str) -> Option<&'static QuantizationVariant> {
        self.quantizations.iter().find(|q| q.id == id)
    }

    /// Variant for a user-supplied quantization id (`None`/empty = catalog default).
    pub fn resolve_variant(&self, id: Option<&str>) -> Result<&'static QuantizationVariant, String> {
        match id.map(str::trim).filter(|s| !s.is_empty()) {
            None => Ok(self.default_variant()),
            Some(q) => self.variant(q).ok_or_else(|| {
                let ids: Vec<&str> = self.quantizations.iter().map(|v| v.id).collect();
                format!("unknown quantization '{}' for model '{}' (available: {})", q, self.model_id, ids.join(", "))
            }),
        }
    }
}

const MB: u64 = 1_000_000;

/// Hugging Face endpoint used to build `resolve/main` URLs (overridable for mirrors/tests).
pub const DEFAULT_HF_ENDPOINT: &str = "https://huggingface.co";

const COHERE_COMPANIONS: &[&str] = &[
    "config.json",
    "generation_config.json",
    "model.safetensors.index.json",
    "processor_config.json",
    "special_tokens_map.json",
    "tokenizer.json",
    "tokenizer_config.json",
    "chat_template.jinja",
];

const WHISPER_COMPANIONS: &[&str] = &["config.json", "preprocessor_config.json", "tokenizer.json", "vocabulary.json"];

const fn hf(
    id: &'static str,
    label: &'static str,
    approx_bytes: u64,
    repo: &'static str,
    primary_file: &'static str,
    sha256: &'static str,
) -> QuantizationVariant {
    QuantizationVariant { id, label, approx_bytes, repo_id: Some(repo), primary_file, primary_sha256: Some(sha256), ollama_tag: None }
}

const fn ollama(id: &'static str, label: &'static str, approx_bytes: u64, tag: &'static str) -> QuantizationVariant {
    QuantizationVariant { id, label, approx_bytes, repo_id: None, primary_file: "model.gguf", primary_sha256: None, ollama_tag: Some(tag) }
}

pub fn catalog() -> &'static [CatalogEntry] {
    static CATALOG: &[CatalogEntry] = &[
        CatalogEntry {
            model_id: "cohere-transcribe-2.0",
            display_name: "Cohere Transcribe 2.0",
            kind: ModelKind::Asr,
            family: "cohere-transcribe",
            parameters: "2B",
            recommended_ram_gb: Some(16),
            low_memory: false,
            install_method: InstallMethod::DirectDownload,
            default_quantization: "8bit",
            quantizations: &[
                hf("8bit", "8-bit (推奨 · 高精度・省容量)", 2_570 * MB, "mlx-community/cohere-transcribe-2.0-8bit", "model.safetensors", "e9b0b6e871d69f3a79567a335775d1db33cf88c5cfec6f90f2f0f2bdb43f8571"),
                hf("6bit", "6-bit (さらに省容量)", 2_100 * MB, "mlx-community/cohere-transcribe-2.0-6bit", "model.safetensors", "dcf851bfeab9fdba574b3427e75620da818b1ad3d6f56a2392b1c75f98dc6ba1"),
                hf("bf16", "BF16 (非量子化・フル精度)", 4_340 * MB, "mlx-community/cohere-transcribe-2.0-bf16", "model.safetensors", "3aea0f0a85df41caa8b7d44f9d684fa350a1cf2c6aac21327c8976c26561c0b3"),
            ],
            companion_files: COHERE_COMPANIONS,
            reference_url: Some("https://huggingface.co/CohereLabs/cohere-transcribe-2.0"),
            notes: "Default ASR candidate (SPEC-01 §4). MLX weights from mlx-community; runs through the optional `mlx-audio` worker runtime on Apple Silicon (16GB+ recommended).",
        },
        CatalogEntry {
            model_id: "cohere-transcribe-2.0-nano",
            display_name: "Cohere Transcribe 2.0 Nano",
            kind: ModelKind::Asr,
            family: "cohere-transcribe",
            parameters: "450M",
            recommended_ram_gb: None,
            low_memory: true,
            install_method: InstallMethod::DirectDownload,
            default_quantization: "8bit",
            quantizations: &[
                hf("8bit", "8-bit (推奨 · 軽量)", 570 * MB, "mlx-community/cohere-transcribe-2.0-nano-8bit", "model.safetensors", "f2f6c7d47702ff49b4b17d94f1876d92e136d6abfd74cc2364ddf0769764790f"),
                hf("6bit", "6-bit (超軽量)", 470 * MB, "mlx-community/cohere-transcribe-2.0-nano-6bit", "model.safetensors", "fe11567f40ac85715018c0f1cef9c47d864b1dc6c6a3eb1203452d5a6fc381a4"),
                hf("bf16", "BF16 (非量子化)", 940 * MB, "mlx-community/cohere-transcribe-2.0-nano-bf16", "model.safetensors", "bc24faf2d56b6b2f0c2d566d1380905b2974d52a7e0d48f9955bc3fa44af5aaa"),
            ],
            companion_files: COHERE_COMPANIONS,
            reference_url: Some("https://huggingface.co/mlx-community/cohere-transcribe-2.0-nano-8bit"),
            notes: "Lightweight ASR for low-memory machines (SPEC-01 §2, §4). Runs through the optional `mlx-audio` worker runtime.",
        },
        CatalogEntry {
            model_id: "faster-whisper-large-v3",
            display_name: "faster-whisper large-v3 (plugin)",
            kind: ModelKind::Asr,
            family: "whisper",
            parameters: "1.55B",
            recommended_ram_gb: Some(8),
            low_memory: false,
            install_method: InstallMethod::DirectDownload,
            default_quantization: "turbo",
            quantizations: &[
                hf("turbo", "large-v3-turbo (推奨 · 高速・省容量)", 1_620 * MB, "dropbox-dash/faster-whisper-large-v3-turbo", "model.bin", "e76620f83d5f5b69efd3d87e3dc180c1bd21df9fbebacfd4335e5e1efcc018da"),
                hf("fp16", "large-v3 (標準)", 3_090 * MB, "Systran/faster-whisper-large-v3", "model.bin", "69f74147e3334731bc3a76048724833325d2ec74642fb52620eda87352e3d4f1"),
            ],
            companion_files: WHISPER_COMPANIONS,
            reference_url: Some("https://huggingface.co/Systran/faster-whisper-large-v3"),
            notes: "Plugin ASR via faster-whisper (CTranslate2). Requires the `faster-whisper` worker extra.",
        },
        CatalogEntry {
            model_id: "qwen3.5:9b",
            display_name: "Qwen 3.5 9B",
            kind: ModelKind::Llm,
            family: "qwen3.5",
            parameters: "9B",
            recommended_ram_gb: Some(16),
            low_memory: false,
            install_method: InstallMethod::Ollama,
            default_quantization: "q4_K_M",
            quantizations: &[
                ollama("q4_K_M", "Q4_K_M (推奨 · 省メモリ)", 5_800 * MB, "qwen3.5:9b"),
                ollama("q8_0", "Q8_0 (高精度)", 10_200 * MB, "qwen3.5:9b-q8_0"),
            ],
            companion_files: &[],
            reference_url: Some("https://ollama.com/library/qwen3.5"),
            notes: "Recommended standard local LLM for Japanese lecture summarization and assignment extraction via Ollama (SPEC-01 §5). Apple Silicon / PC with 16GB RAM.",
        },
        CatalogEntry {
            model_id: "qwen3.5:4b",
            display_name: "Qwen 3.5 4B",
            kind: ModelKind::Llm,
            family: "qwen3.5",
            parameters: "4B",
            recommended_ram_gb: Some(8),
            low_memory: true,
            install_method: InstallMethod::Ollama,
            default_quantization: "q4_K_M",
            quantizations: &[
                ollama("q4_K_M", "Q4_K_M (推奨 · 省メモリ)", 2_700 * MB, "qwen3.5:4b"),
                ollama("q8_0", "Q8_0 (高精度)", 4_500 * MB, "qwen3.5:4b-q8_0"),
            ],
            companion_files: &[],
            reference_url: Some("https://ollama.com/library/qwen3.5"),
            notes: "Fast lightweight Japanese summarizer via Ollama for low-memory machines (SPEC-01 §5).",
        },
        CatalogEntry {
            model_id: "gemma3:4b",
            display_name: "Gemma 3 4B",
            kind: ModelKind::Llm,
            family: "gemma3",
            parameters: "4B",
            recommended_ram_gb: Some(8),
            low_memory: true,
            install_method: InstallMethod::Ollama,
            default_quantization: "q4_K_M",
            quantizations: &[
                ollama("q4_K_M", "Q4_K_M (推奨 · 省メモリ)", 3_300 * MB, "gemma3:4b"),
                ollama("q8_0", "Q8_0 (高精度)", 4_900 * MB, "gemma3:4b-q8_0"),
            ],
            companion_files: &[],
            reference_url: Some("https://ollama.com/library/gemma3"),
            notes: "Natural Japanese prose, fast; low-memory alternative via Ollama (SPEC-01 §5).",
        },
        CatalogEntry {
            model_id: "qwen3-embedding:0.6b",
            display_name: "Qwen3 Embedding 0.6B",
            kind: ModelKind::Embedding,
            family: "qwen3-embedding",
            parameters: "0.6B",
            recommended_ram_gb: None,
            low_memory: true,
            install_method: InstallMethod::Ollama,
            default_quantization: "default",
            quantizations: &[ollama("default", "標準", 640 * MB, "qwen3-embedding:0.6b")],
            companion_files: &[],
            reference_url: Some("https://ollama.com/library/qwen3-embedding"),
            notes: "Lightweight multilingual/Japanese embedding for semantic search via Ollama (SPEC-01 §5). Changing it requires re-indexing.",
        },
        CatalogEntry {
            model_id: "bge-m3",
            display_name: "BGE-M3",
            kind: ModelKind::Embedding,
            family: "bge",
            parameters: "568M",
            recommended_ram_gb: None,
            low_memory: true,
            install_method: InstallMethod::Ollama,
            default_quantization: "default",
            quantizations: &[ollama("default", "標準", 1_200 * MB, "bge-m3")],
            companion_files: &[],
            reference_url: Some("https://ollama.com/library/bge-m3"),
            notes: "Local multilingual embedding for semantic search via Ollama (SPEC-01 §5). Changing it requires re-indexing.",
        },
    ];
    CATALOG
}

pub fn catalog_entry(model_id: &str) -> Option<&'static CatalogEntry> {
    catalog().iter().find(|e| e.model_id == model_id)
}

/// Filesystem-safe directory name for a model id (`:` and `/` are invalid on Windows).
pub fn model_dir_name(model_id: &str) -> String {
    model_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') { c } else { '_' })
        .collect()
}

// ====================================================================== status types

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelState {
    NotInstalled,
    Downloading,
    Verifying,
    Installed,
    Failed,
    Cancelled,
}

impl ModelState {
    pub fn is_active(self) -> bool {
        matches!(self, ModelState::Downloading | ModelState::Verifying)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VerificationStatus {
    NotVerified,
    /// SHA-256 matches the pinned/expected hash.
    Verified,
    /// No expected hash was pinned; the computed hash is recorded for later re-verification.
    Unpinned,
    Mismatch,
    /// Manifest says installed but the weights file is gone.
    Missing,
    /// Integrity checked by the runtime (Ollama verifies layer digests).
    DelegatedToRuntime,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuantizationOption {
    pub id: String,
    pub label: String,
    pub approx_bytes: u64,
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelStatus {
    pub model_id: String,
    pub display_name: String,
    pub kind: ModelKind,
    pub family: String,
    pub parameters: String,
    pub approx_bytes: u64,
    pub recommended_ram_gb: Option<u32>,
    pub low_memory: bool,
    pub install_method: InstallMethod,
    pub ollama_tag: Option<String>,
    pub reference_url: Option<String>,
    pub has_default_source: bool,
    pub notes: String,
    /// Quantization the status describes: the installed one, the one being downloaded, or the
    /// catalog default when nothing is installed.
    pub selected_quantization: String,
    pub available_quantizations: Vec<QuantizationOption>,
    /// Hugging Face repository of the selected variant (`DirectDownload` models).
    pub repo_id: Option<String>,

    pub state: ModelState,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    /// True while `total_bytes` is the catalog estimate rather than the server's Content-Length.
    pub total_is_estimate: bool,
    pub progress: f64,
    pub local_dir: String,
    pub local_path: Option<String>,
    /// Source URL with query string / fragment stripped (signed URLs never persisted).
    pub source_url: Option<String>,
    pub sha256: Option<String>,
    pub expected_sha256: Option<String>,
    pub verification: VerificationStatus,
    pub error: Option<String>,
    pub notice: Option<String>,
    pub installed_at: Option<String>,
    pub updated_at: String,
}

impl ModelStatus {
    fn initial(entry: &CatalogEntry, models_dir: &Path) -> Self {
        Self::initial_for(entry, entry.default_variant(), models_dir)
    }

    fn initial_for(entry: &CatalogEntry, variant: &QuantizationVariant, models_dir: &Path) -> Self {
        Self {
            model_id: entry.model_id.into(),
            display_name: entry.display_name.into(),
            kind: entry.kind,
            family: entry.family.into(),
            parameters: entry.parameters.into(),
            approx_bytes: variant.approx_bytes,
            recommended_ram_gb: entry.recommended_ram_gb,
            low_memory: entry.low_memory,
            install_method: entry.install_method,
            ollama_tag: variant.ollama_tag.map(Into::into),
            reference_url: entry.reference_url.map(Into::into),
            has_default_source: variant.repo_id.is_some() || variant.ollama_tag.is_some(),
            notes: entry.notes.into(),
            selected_quantization: variant.id.into(),
            available_quantizations: entry
                .quantizations
                .iter()
                .map(|q| QuantizationOption {
                    id: q.id.into(),
                    label: q.label.into(),
                    approx_bytes: q.approx_bytes,
                    is_default: q.id == entry.default_quantization,
                })
                .collect(),
            repo_id: variant.repo_id.map(Into::into),
            state: ModelState::NotInstalled,
            downloaded_bytes: 0,
            total_bytes: Some(variant.approx_bytes),
            total_is_estimate: true,
            progress: 0.0,
            local_dir: models_dir.join(model_dir_name(entry.model_id)).to_string_lossy().into_owned(),
            local_path: None,
            source_url: None,
            sha256: None,
            expected_sha256: variant.primary_sha256.map(Into::into),
            verification: VerificationStatus::NotVerified,
            error: None,
            notice: None,
            installed_at: None,
            updated_at: now(),
        }
    }

    fn reset_to_not_installed(&mut self, entry: &CatalogEntry, models_dir: &Path) {
        *self = Self::initial(entry, models_dir);
    }

    fn reset_for_variant(&mut self, entry: &CatalogEntry, variant: &QuantizationVariant, models_dir: &Path) {
        *self = Self::initial_for(entry, variant, models_dir);
    }
}

/// On-disk record `<models_dir>/<model_dir>/model.json`, written only after verification.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelManifest {
    pub schema_version: u32,
    pub model_id: String,
    pub kind: ModelKind,
    pub install_method: InstallMethod,
    pub file_name: Option<String>,
    pub source_url: Option<String>,
    pub ollama_tag: Option<String>,
    pub bytes: u64,
    pub sha256: Option<String>,
    pub expected_sha256: Option<String>,
    pub verification: VerificationStatus,
    pub installed_at: String,
    pub verified_at: Option<String>,
    /// Installed quantization variant id (absent in manifests written before variants existed).
    #[serde(default)]
    pub quantization: Option<String>,
    /// Hugging Face repository the files came from (absent for custom `source_url` installs).
    #[serde(default)]
    pub repo_id: Option<String>,
    /// Companion files installed next to the weights (config/tokenizer, ...).
    #[serde(default)]
    pub companion_files: Vec<ManifestFile>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ManifestFile {
    pub name: String,
    pub bytes: u64,
    pub sha256: String,
}

/// `https://huggingface.co/{repo}/resolve/main/{file}` (endpoint overridable for mirrors).
pub fn hf_resolve_url(endpoint: &str, repo_id: &str, file: &str) -> String {
    format!("{}/{}/resolve/main/{}", endpoint.trim_end_matches('/'), repo_id, file)
}

/// Companion / primary names must be plain file names (no traversal out of the model dir).
fn safe_file_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && name != MANIFEST_FILE
        && !name.contains(['/', '\\'])
        && !name.ends_with(".part")
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339()
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

fn redact(s: &str) -> String {
    crate::policy::redact_log_message(s)
}

/// Strip query/fragment so signed download URLs are never persisted or logged.
pub fn display_url(url: &str) -> String {
    url.split(['?', '#']).next().unwrap_or("").to_string()
}

pub fn normalize_sha256(s: &str) -> Result<String, String> {
    let h = s.trim().to_ascii_lowercase();
    if h.len() == 64 && h.chars().all(|c| c.is_ascii_hexdigit()) {
        Ok(h)
    } else {
        Err("expected_sha256 must be 64 hex characters".into())
    }
}

// ====================================================================== URL policy

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoopbackUrl {
    pub host: String,
    pub port: u16,
    pub path: String,
}

/// Parse an `http://` URL whose host is loopback (127.0.0.1 / localhost / [::1]).
pub fn parse_loopback_http(url: &str) -> Option<LoopbackUrl> {
    let rest = url.strip_prefix("http://").or_else(|| {
        url.get(..7).filter(|p| p.eq_ignore_ascii_case("http://")).map(|_| &url[7..])
    })?;
    let (authority, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    if authority.contains('@') {
        return None;
    }
    let (host, port) = if let Some(stripped) = authority.strip_prefix('[') {
        let end = stripped.find(']')?;
        let host = &stripped[..end];
        let port = stripped[end + 1..].strip_prefix(':').map(|p| p.parse().ok()).unwrap_or(Some(80))?;
        (host.to_string(), port)
    } else {
        match authority.rsplit_once(':') {
            Some((h, p)) => (h.to_string(), p.parse().ok()?),
            None => (authority.to_string(), 80),
        }
    };
    let h = host.to_ascii_lowercase();
    if !matches!(h.as_str(), "127.0.0.1" | "localhost" | "::1") {
        return None;
    }
    Some(LoopbackUrl { host: h, port, path: path.to_string() })
}

/// Only HTTPS, or plain HTTP to loopback (local tests, local mirror, Ollama).
pub fn validate_source_url(url: &str) -> Result<(), String> {
    let u = url.trim();
    if u.is_empty() {
        return Err("source_url must not be empty".into());
    }
    if looks_like_secret(u) {
        return Err("source_url must not embed credentials (userinfo / token query)".into());
    }
    if u.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("source_url must not contain whitespace".into());
    }
    let lower = u.to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix("https://") {
        let host = rest.split(['/', '?', '#']).next().unwrap_or("");
        if host.is_empty() {
            return Err("source_url has no host".into());
        }
        return Ok(());
    }
    if lower.starts_with("http://") {
        return match parse_loopback_http(u) {
            Some(_) => Ok(()),
            None => Err("plain http:// is only allowed for 127.0.0.1 / localhost; use https://".into()),
        };
    }
    Err("only https:// URLs (or http://127.0.0.1 / http://localhost) are allowed".into())
}

// ====================================================================== transport

/// A streaming response body. `content_length` is queried after the body is opened.
pub trait DownloadBody: Read + Send {
    fn content_length(&self) -> Option<u64> {
        None
    }
    /// Kill switch usable from another thread while `read` is blocked (stalled transfer).
    /// `ModelManager::cancel` calls it so cancellation is immediate (M5).
    fn abort_handle(&self) -> Option<AbortHandle> {
        None
    }
}

/// Thread-safe "abort this transfer now" callback.
pub type AbortHandle = Arc<dyn Fn() + Send + Sync>;

/// Absolute path of a system tool on macOS (GUI apps launched from Finder get a minimal
/// `PATH`), falling back to a `PATH` lookup elsewhere (M6).
pub fn system_tool(name: &str) -> String {
    if cfg!(target_os = "macos") {
        for dir in ["/usr/bin", "/bin", "/usr/sbin", "/sbin"] {
            let p = Path::new(dir).join(name);
            if p.is_file() {
                return p.to_string_lossy().into_owned();
            }
        }
    }
    if cfg!(windows) && !name.ends_with(".exe") {
        return format!("{}.exe", name);
    }
    name.to_string()
}

/// Pluggable download transport. Implementations must not buffer the whole body in memory;
/// dropping the body must abort the transfer (that is how cancellation works).
pub trait ModelDownloader: Send + Sync {
    fn open(&self, url: &str) -> Result<Box<dyn DownloadBody>, String>;
}

/// Default transport: std loopback client for `http://localhost`, OS `curl` for `https://`.
#[derive(Debug, Clone)]
pub struct HttpDownloader {
    pub curl_program: String,
    pub connect_timeout: Duration,
    pub read_timeout: Duration,
    /// curl `--max-filesize` (refuse absurd responses before writing them to disk).
    pub max_filesize_bytes: u64,
    /// curl `--speed-limit` / `--speed-time`: abort when slower than this many bytes/s for
    /// `stall_seconds` (a stalled CDN connection never hangs the wizard forever).
    pub min_speed_bytes_per_sec: u64,
    pub stall_seconds: u64,
}

impl Default for HttpDownloader {
    fn default() -> Self {
        Self {
            curl_program: system_tool("curl"),
            connect_timeout: Duration::from_secs(30),
            read_timeout: Duration::from_secs(120),
            max_filesize_bytes: 64 * GIB,
            min_speed_bytes_per_sec: 1024,
            stall_seconds: 60,
        }
    }
}

impl ModelDownloader for HttpDownloader {
    fn open(&self, url: &str) -> Result<Box<dyn DownloadBody>, String> {
        validate_source_url(url)?;
        if let Some(lb) = parse_loopback_http(url) {
            let resp = loopback_request("GET", &lb, None, self.connect_timeout, self.read_timeout)?;
            if !(200..300).contains(&resp.status) {
                return Err(format!("HTTP {} from {}", resp.status, display_url(url)));
            }
            return Ok(Box::new(resp));
        }
        CurlBody::spawn(self, url).map(|b| Box::new(b) as Box<dyn DownloadBody>)
    }
}

// ---------------------------------------------------------------- std loopback HTTP/1.0 client

pub struct LoopbackResponse {
    pub status: u16,
    pub content_length: Option<u64>,
    reader: Box<dyn Read + Send>,
}

impl Read for LoopbackResponse {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.reader.read(buf)
    }
}

impl DownloadBody for LoopbackResponse {
    fn content_length(&self) -> Option<u64> {
        self.content_length
    }
}

/// Minimal HTTP/1.0 request to a loopback address. Handles Content-Length, chunked and
/// read-until-close bodies. Redirects are not followed.
pub fn loopback_request(
    method: &str,
    url: &LoopbackUrl,
    body: Option<&[u8]>,
    connect_timeout: Duration,
    read_timeout: Duration,
) -> Result<LoopbackResponse, String> {
    let addr = (url.host.as_str(), url.port)
        .to_socket_addrs()
        .map_err(|e| format!("cannot resolve {}: {}", url.host, e))?
        .next()
        .ok_or_else(|| format!("cannot resolve {}", url.host))?;
    let mut stream = TcpStream::connect_timeout(&addr, connect_timeout)
        .map_err(|e| format!("cannot connect to {}:{}: {}", url.host, url.port, e))?;
    stream.set_read_timeout(Some(read_timeout)).ok();
    stream.set_write_timeout(Some(connect_timeout)).ok();
    let host_header = if url.host == "::1" { format!("[::1]:{}", url.port) } else { format!("{}:{}", url.host, url.port) };
    let mut req = format!(
        "{} {} HTTP/1.0\r\nHost: {}\r\nUser-Agent: lectra-desktop\r\nAccept: */*\r\nConnection: close\r\n",
        method, url.path, host_header
    );
    if let Some(b) = body {
        req.push_str(&format!("Content-Type: application/json\r\nContent-Length: {}\r\n", b.len()));
    }
    req.push_str("\r\n");
    stream.write_all(req.as_bytes()).map_err(|e| format!("request write failed: {}", e))?;
    if let Some(b) = body {
        stream.write_all(b).map_err(|e| format!("request write failed: {}", e))?;
    }
    stream.flush().ok();

    let mut reader = BufReader::new(stream);
    let mut status_line = String::new();
    reader.read_line(&mut status_line).map_err(|e| format!("response read failed: {}", e))?;
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| "malformed HTTP status line".to_string())?;
    let mut content_length = None;
    let mut chunked = false;
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).map_err(|e| format!("response read failed: {}", e))?;
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            let k = k.trim().to_ascii_lowercase();
            let v = v.trim();
            if k == "content-length" {
                content_length = v.parse().ok();
            } else if k == "transfer-encoding" && v.to_ascii_lowercase().contains("chunked") {
                chunked = true;
            }
        }
    }
    let reader: Box<dyn Read + Send> = if chunked {
        content_length = None;
        Box::new(ChunkedReader { inner: reader, remaining: 0, done: false })
    } else if let Some(len) = content_length {
        Box::new(reader.take(len))
    } else {
        Box::new(reader)
    };
    Ok(LoopbackResponse { status, content_length, reader })
}

struct ChunkedReader<R: BufRead> {
    inner: R,
    remaining: u64,
    done: bool,
}

impl<R: BufRead + Send> Read for ChunkedReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.done {
            return Ok(0);
        }
        if self.remaining == 0 {
            let mut line = String::new();
            self.inner.read_line(&mut line)?;
            if line.trim().is_empty() {
                // CRLF after the previous chunk
                line.clear();
                self.inner.read_line(&mut line)?;
            }
            let size_hex = line.trim().split(';').next().unwrap_or("");
            let size = u64::from_str_radix(size_hex, 16)
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "bad chunk size"))?;
            if size == 0 {
                self.done = true;
                return Ok(0);
            }
            self.remaining = size;
        }
        let max = buf.len().min(self.remaining as usize);
        let n = self.inner.read(&mut buf[..max])?;
        if n == 0 {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "chunked body truncated"));
        }
        self.remaining -= n as u64;
        Ok(n)
    }
}

// ---------------------------------------------------------------- curl (HTTPS)

struct CurlBody {
    /// Shared with the abort handle so a blocked `read` can be interrupted by killing curl.
    child: Arc<Mutex<Child>>,
    stdout: ChildStdout,
    stderr: Option<ChildStderr>,
    finished: bool,
}

impl CurlBody {
    fn spawn(cfg: &HttpDownloader, url: &str) -> Result<Self, String> {
        let program = cfg.curl_program.as_str();
        let connect_timeout = cfg.connect_timeout;
        let mut child = Command::new(program)
            .args([
                "--speed-limit",
                &cfg.min_speed_bytes_per_sec.max(1).to_string(),
                "--speed-time",
                &cfg.stall_seconds.max(1).to_string(),
                "--max-filesize",
                &cfg.max_filesize_bytes.max(1).to_string(),
                "--silent",
                "--show-error",
                "--fail",
                "--location",
                "--proto",
                "=https",
                "--proto-redir",
                "=https",
                "--max-redirs",
                "10",
                "--connect-timeout",
                &connect_timeout.as_secs().max(1).to_string(),
                "--user-agent",
                "lectra-desktop-model-manager",
                url,
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("HTTPS download needs `curl` ({}): {}", program, e))?;
        let stdout = child.stdout.take().ok_or("curl stdout unavailable")?;
        let stderr = child.stderr.take();
        Ok(Self { child: Arc::new(Mutex::new(child)), stdout, stderr, finished: false })
    }
}

impl Read for CurlBody {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.stdout.read(buf)?;
        if n == 0 && !self.finished {
            self.finished = true;
            let status = lock(&self.child).wait()?;
            if !status.success() {
                let mut msg = String::new();
                if let Some(mut e) = self.stderr.take() {
                    let _ = e.read_to_string(&mut msg);
                }
                return Err(io::Error::other(format!(
                    "curl failed ({}): {}",
                    status,
                    redact(msg.trim())
                )));
            }
        }
        Ok(n)
    }
}

impl DownloadBody for CurlBody {
    fn abort_handle(&self) -> Option<AbortHandle> {
        let child = Arc::clone(&self.child);
        Some(Arc::new(move || {
            let _ = lock(&child).kill();
        }))
    }
}

impl Drop for CurlBody {
    fn drop(&mut self) {
        if !self.finished {
            let mut c = lock(&self.child);
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

// ====================================================================== disk helpers

/// Free bytes available to the current user on the filesystem holding `path`.
#[cfg(unix)]
pub fn free_disk_bytes(path: &Path) -> Option<u64> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let mut probe = path.to_path_buf();
    while !probe.exists() {
        probe = probe.parent()?.to_path_buf();
    }
    let c = CString::new(probe.as_os_str().as_bytes()).ok()?;
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY: `c` is a valid NUL-terminated path and `st` a properly sized out-parameter.
    let rc = unsafe { libc::statvfs(c.as_ptr(), &mut st) };
    if rc != 0 {
        return None;
    }
    Some((st.f_bavail as u64).saturating_mul(st.f_frsize as u64))
}

#[cfg(not(unix))]
pub fn free_disk_bytes(_path: &Path) -> Option<u64> {
    None // Windows: reported as "unknown" by the precheck until a native probe is added.
}

pub fn dir_writable(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let probe = dir.join(format!(".lectra-write-test-{}", uuid::Uuid::new_v4()));
    let res = File::create(&probe).and_then(|mut f| f.write_all(b"ok").and_then(|_| f.sync_all()));
    let _ = fs::remove_file(&probe);
    res.map_err(|e| e.to_string())
}

pub(crate) fn write_json_atomic(path: &Path, value: &impl Serialize) -> io::Result<()> {
    let tmp = path.with_extension("json.tmp");
    {
        let mut f = File::create(&tmp)?;
        f.write_all(&serde_json::to_vec_pretty(value).map_err(io::Error::other)?)?;
        f.sync_all()?;
    }
    fs::rename(&tmp, path)
}

pub fn sha256_file(path: &Path) -> io::Result<(String, u64)> {
    let mut f = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; READ_BUF];
    let mut total = 0u64;
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total += n as u64;
    }
    Ok((hex::encode(hasher.finalize()), total))
}

// ====================================================================== manager

struct Slot {
    status: ModelStatus,
    cancel: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

/// One file of a direct download. Companions are fetched first; everything lands in `.part`
/// files and is renamed into place only after the primary file's SHA-256 is verified, so a
/// failed (re-)download never leaves a half-replaced model directory.
#[derive(Debug, Clone)]
struct FileJob {
    name: String,
    url: String,
    primary: bool,
}

enum Plan {
    Direct { files: Vec<FileJob>, display: String, repo_id: Option<String> },
    Ollama { tag: String },
}

struct Failure {
    state: ModelState,
    verification: VerificationStatus,
    message: String,
}

impl Failure {
    fn failed(msg: impl Into<String>) -> Self {
        Self { state: ModelState::Failed, verification: VerificationStatus::NotVerified, message: msg.into() }
    }
    fn cancelled() -> Self {
        Self { state: ModelState::Cancelled, verification: VerificationStatus::NotVerified, message: "download cancelled by user".into() }
    }
}

/// Unregisters a transfer's abort handle when the download ends (any path).
struct AbortGuard<'a> {
    manager: &'a ModelManager,
    model_id: String,
}

impl Drop for AbortGuard<'_> {
    fn drop(&mut self) {
        lock(&self.manager.aborts).remove(&self.model_id);
    }
}

pub struct ModelManager {
    models_dir: PathBuf,
    downloader: Arc<dyn ModelDownloader>,
    ollama_base_url: Mutex<String>,
    /// Space kept free on top of the download size (recording must keep working afterwards).
    disk_reserve_bytes: Mutex<u64>,
    slots: Mutex<HashMap<String, Slot>>,
    /// Base URL for Hugging Face `resolve/main` downloads (`HF_ENDPOINT`, mirrors, tests).
    hf_endpoint: Mutex<String>,
    /// Kill switches of in-flight transfers (M5: cancel interrupts a stalled read).
    aborts: Mutex<HashMap<String, AbortHandle>>,
}

impl ModelManager {
    pub fn new(models_dir: impl Into<PathBuf>, downloader: Arc<dyn ModelDownloader>) -> Arc<Self> {
        let models_dir = models_dir.into();
        let _ = fs::create_dir_all(&models_dir);
        let mut slots = HashMap::new();
        for entry in catalog() {
            let status = Self::load_from_disk(entry, &models_dir);
            slots.insert(entry.model_id.to_string(), Slot { status, cancel: Arc::new(AtomicBool::new(false)), handle: None });
        }
        Arc::new(Self {
            models_dir,
            downloader,
            ollama_base_url: Mutex::new(
                std::env::var("LECTRA_OLLAMA_URL").unwrap_or_else(|_| DEFAULT_OLLAMA_BASE_URL.into()),
            ),
            disk_reserve_bytes: Mutex::new(512 * 1024 * 1024),
            slots: Mutex::new(slots),
            hf_endpoint: Mutex::new(
                std::env::var("HF_ENDPOINT")
                    .ok()
                    .filter(|u| validate_source_url(u).is_ok())
                    .map(|u| u.trim_end_matches('/').to_string())
                    .unwrap_or_else(|| DEFAULT_HF_ENDPOINT.into()),
            ),
            aborts: Mutex::new(HashMap::new()),
        })
    }

    pub fn models_dir(&self) -> &Path {
        &self.models_dir
    }

    pub fn model_dir(&self, model_id: &str) -> PathBuf {
        self.models_dir.join(model_dir_name(model_id))
    }

    pub fn set_ollama_base_url(&self, url: &str) {
        *lock(&self.ollama_base_url) = url.trim_end_matches('/').to_string();
    }

    pub fn ollama_base_url(&self) -> String {
        lock(&self.ollama_base_url).clone()
    }

    /// Override the Hugging Face endpoint (https mirror, or loopback for tests).
    pub fn set_hf_endpoint(&self, url: &str) -> Result<(), String> {
        validate_source_url(url)?;
        *lock(&self.hf_endpoint) = url.trim().trim_end_matches('/').to_string();
        Ok(())
    }

    pub fn hf_endpoint(&self) -> String {
        lock(&self.hf_endpoint).clone()
    }

    pub fn set_disk_reserve_bytes(&self, bytes: u64) {
        *lock(&self.disk_reserve_bytes) = bytes;
    }

    /// Rebuild status from `model.json` (no full re-hash at startup; use `verify`).
    /// Stale `.part` files from a crash are removed.
    fn load_from_disk(entry: &CatalogEntry, models_dir: &Path) -> ModelStatus {
        let mut st = ModelStatus::initial(entry, models_dir);
        let dir = models_dir.join(model_dir_name(entry.model_id));
        if let Ok(items) = fs::read_dir(&dir) {
            for it in items.flatten() {
                if it.path().extension().and_then(|e| e.to_str()) == Some("part") {
                    let _ = fs::remove_file(it.path());
                }
            }
        }
        let Some(manifest) = fs::read(dir.join(MANIFEST_FILE))
            .ok()
            .and_then(|b| serde_json::from_slice::<ModelManifest>(&b).ok())
        else {
            return st;
        };
        // Describe the installed variant (manifests from before variants map to the default).
        let variant = manifest
            .quantization
            .as_deref()
            .and_then(|q| entry.variant(q))
            .or_else(|| {
                manifest.ollama_tag.as_deref().and_then(|t| entry.quantizations.iter().find(|q| q.ollama_tag == Some(t)))
            })
            .unwrap_or_else(|| entry.default_variant());
        st = ModelStatus::initial_for(entry, variant, models_dir);
        st.repo_id = manifest.repo_id.clone().or(st.repo_id);
        if manifest.ollama_tag.is_some() {
            st.ollama_tag = manifest.ollama_tag.clone();
        }
        st.state = ModelState::Installed;
        st.downloaded_bytes = manifest.bytes;
        st.total_bytes = Some(manifest.bytes);
        st.total_is_estimate = false;
        st.progress = 1.0;
        st.source_url = manifest.source_url.clone();
        st.sha256 = manifest.sha256.clone();
        st.expected_sha256 = manifest.expected_sha256.clone().or(st.expected_sha256);
        st.verification = manifest.verification;
        st.installed_at = Some(manifest.installed_at.clone());
        if let Some(file) = &manifest.file_name {
            let p = dir.join(file);
            if p.is_file() {
                st.local_path = Some(p.to_string_lossy().into_owned());
            } else {
                st.state = ModelState::Failed;
                st.verification = VerificationStatus::Missing;
                st.error = Some(format!("weights file '{}' is missing; re-download or delete", file));
            }
        }
        if st.state == ModelState::Installed {
            if let Some(missing) = manifest.companion_files.iter().find(|c| !dir.join(&c.name).is_file()) {
                st.state = ModelState::Failed;
                st.verification = VerificationStatus::Missing;
                st.error = Some(format!("companion file '{}' is missing; re-download or delete", missing.name));
            }
        }
        st
    }

    pub fn list(&self) -> Vec<ModelStatus> {
        let slots = lock(&self.slots);
        catalog().iter().filter_map(|e| slots.get(e.model_id).map(|s| s.status.clone())).collect()
    }

    pub fn status(&self, model_id: &str) -> Result<ModelStatus, String> {
        lock(&self.slots)
            .get(model_id)
            .map(|s| s.status.clone())
            .ok_or_else(|| format!("unknown model '{}'", model_id))
    }

    pub fn installed_ids(&self) -> Vec<String> {
        self.list().into_iter().filter(|s| s.state == ModelState::Installed).map(|s| s.model_id).collect()
    }

    fn update(&self, model_id: &str, f: impl FnOnce(&mut ModelStatus)) {
        if let Some(slot) = lock(&self.slots).get_mut(model_id) {
            f(&mut slot.status);
            slot.status.updated_at = now();
        }
    }

    /// Start a background download. Returns immediately with the `downloading` status.
    /// Invalid input (unknown model / quantization, non-HTTPS URL, malformed hash) is an `Err`;
    /// runtime failures become a `failed` status.
    ///
    /// Without `source_url`, a `DirectDownload` model fetches every companion file and then the
    /// primary weights of the selected quantization from its pinned Hugging Face repository,
    /// verifying the primary file against `expected_sha256` or the variant's pinned hash. An
    /// explicit `source_url` (mirror, local test server) downloads that single file instead.
    pub fn start_download(
        self: &Arc<Self>,
        model_id: &str,
        quantization: Option<&str>,
        source_url: Option<&str>,
        expected_sha256: Option<&str>,
    ) -> Result<ModelStatus, String> {
        let entry = catalog_entry(model_id).ok_or_else(|| format!("unknown model '{}'", model_id))?;
        let variant = entry.resolve_variant(quantization)?;
        let user_expected = match expected_sha256.filter(|s| !s.trim().is_empty()) {
            Some(h) => Some(normalize_sha256(h)?),
            None => None,
        };
        let source = source_url.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        if let Some(u) = &source {
            validate_source_url(u)?;
        }
        // The pinned hash describes the pinned repository's file. A custom `source_url` is a
        // user-chosen artifact: only a hash the user supplies is enforced (otherwise the computed
        // hash is recorded as `unpinned`).
        let expected = match &source {
            Some(_) => user_expected,
            None => user_expected.or_else(|| variant.primary_sha256.map(str::to_string)),
        };
        let plan = match (source, entry.install_method, variant.ollama_tag, variant.repo_id) {
            (Some(url), _, _, _) => Some(Plan::Direct {
                display: display_url(&url),
                files: vec![FileJob { name: variant.primary_file.into(), url, primary: true }],
                repo_id: None,
            }),
            (None, InstallMethod::Ollama, Some(tag), _) => Some(Plan::Ollama { tag: tag.into() }),
            (None, InstallMethod::DirectDownload, _, Some(repo)) => {
                let endpoint = self.hf_endpoint();
                let mut files = Vec::with_capacity(entry.companion_files.len() + 1);
                for name in entry.companion_files.iter().chain(std::iter::once(&variant.primary_file)) {
                    if !safe_file_name(name) {
                        return Err(format!("catalog file name '{}' is not a plain file name", name));
                    }
                    files.push(FileJob {
                        name: (*name).into(),
                        url: hf_resolve_url(&endpoint, repo, name),
                        primary: *name == variant.primary_file,
                    });
                }
                Some(Plan::Direct { display: hf_resolve_url(&endpoint, repo, variant.primary_file), files, repo_id: Some(repo.into()) })
            }
            _ => None,
        };

        let mut slots = lock(&self.slots);
        let slot = slots.get_mut(model_id).expect("catalog slot");
        if slot.status.state.is_active() {
            return Ok(slot.status.clone());
        }
        if let Some(h) = slot.handle.take() {
            let _ = h.join(); // previous job already finished (state is terminal)
        }
        let Some(plan) = plan else {
            slot.status.state = ModelState::Failed;
            slot.status.error = Some(
                "no download URL is pinned for this model yet; provide a source_url (https) or place the weights manually. Recording keeps working without it."
                    .into(),
            );
            slot.status.updated_at = now();
            return Ok(slot.status.clone());
        };

        let was_installed = slot.status.state == ModelState::Installed;
        let prev = slot.status.clone();
        slot.status.reset_for_variant(entry, variant, &self.models_dir);
        if was_installed {
            slot.status.notice = Some("re-downloading; the installed copy is replaced only after verification".into());
            slot.status.installed_at = prev.installed_at;
        }
        slot.status.state = ModelState::Downloading;
        slot.status.expected_sha256 = expected.clone();
        slot.status.source_url = match &plan {
            Plan::Direct { display, .. } => Some(display.clone()),
            Plan::Ollama { tag } => Some(format!("ollama://{}", tag)),
        };
        if let Plan::Direct { repo_id, .. } = &plan {
            slot.status.repo_id = repo_id.clone();
        }
        let cancel = Arc::new(AtomicBool::new(false));
        slot.cancel = cancel.clone();
        let snapshot = slot.status.clone();

        let me = Arc::clone(self);
        let id = model_id.to_string();
        slot.handle = Some(thread::spawn(move || {
            let result = match &plan {
                Plan::Direct { files, display, repo_id } => {
                    me.run_direct(entry, variant, files, display, repo_id.as_deref(), expected.as_deref(), &cancel)
                }
                Plan::Ollama { tag } => me.run_ollama(entry, variant, tag, &cancel),
            };
            if let Err(f) = result {
                me.update(&id, |s| {
                    s.state = f.state;
                    s.verification = f.verification;
                    s.error = if f.state == ModelState::Cancelled { None } else { Some(redact(&f.message)) };
                    s.notice = if f.state == ModelState::Cancelled { Some(f.message.clone()) } else { s.notice.take() };
                    s.local_path = None;
                    s.progress = if f.state == ModelState::Cancelled { 0.0 } else { s.progress };
                    s.downloaded_bytes = if f.state == ModelState::Cancelled { 0 } else { s.downloaded_bytes };
                });
                // A previous valid install (manifest + file) survives a failed re-download.
                let restored = Self::load_from_disk(entry, &me.models_dir);
                if restored.state == ModelState::Installed {
                    let note = match f.state {
                        ModelState::Cancelled => "re-download cancelled; previous installation kept".to_string(),
                        _ => format!("re-download failed ({}); previous installation kept", redact(&f.message)),
                    };
                    me.update(&id, |s| {
                        *s = restored;
                        s.notice = Some(note);
                    });
                }
            }
        }));
        Ok(snapshot)
    }

    fn check_disk(&self, needed: u64) -> Result<(), Failure> {
        let reserve = *lock(&self.disk_reserve_bytes);
        if let Some(free) = free_disk_bytes(&self.models_dir) {
            let required = needed.saturating_add(reserve);
            if free < required {
                return Err(Failure::failed(format!(
                    "insufficient disk space: {} bytes free, {} bytes required (download + reserve for recording)",
                    free, required
                )));
            }
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn run_direct(
        &self,
        entry: &CatalogEntry,
        variant: &QuantizationVariant,
        files: &[FileJob],
        display: &str,
        repo_id: Option<&str>,
        expected: Option<&str>,
        cancel: &AtomicBool,
    ) -> Result<(), Failure> {
        let id = entry.model_id;
        let dir = self.model_dir(id);
        fs::create_dir_all(&dir).map_err(|e| Failure::failed(format!("cannot create {}: {}", dir.display(), e)))?;

        // (part, final) pairs of every file started so far.
        let mut staged: Vec<(PathBuf, PathBuf)> = Vec::with_capacity(files.len());
        let cleanup = |staged: &[(PathBuf, PathBuf)]| {
            for (part, _) in staged {
                let _ = fs::remove_file(part);
            }
            // remove the model dir if nothing else is left in it
            if fs::read_dir(&dir).map(|mut d| d.next().is_none()).unwrap_or(false) {
                let _ = fs::remove_dir(&dir);
            }
        };

        let mut done_bytes = 0u64;
        let mut companions = Vec::new();
        let mut primary: Option<(String, u64, PathBuf)> = None;
        for job in files {
            let part = dir.join(format!("{}.part", job.name));
            let final_path = dir.join(&job.name);
            staged.push((part.clone(), final_path.clone()));
            match self.fetch_part(id, variant, job, &part, done_bytes, cancel) {
                Ok((sha, bytes)) => {
                    done_bytes += bytes;
                    if job.primary {
                        primary = Some((sha, bytes, final_path));
                    } else {
                        companions.push(ManifestFile { name: job.name.clone(), bytes, sha256: sha });
                    }
                }
                Err(f) => {
                    cleanup(&staged);
                    return Err(f);
                }
            }
        }
        if cancel.load(Ordering::SeqCst) {
            cleanup(&staged);
            return Err(Failure::cancelled());
        }
        let Some((actual, _primary_bytes, primary_path)) = primary else {
            cleanup(&staged);
            return Err(Failure::failed("download plan has no primary weights file"));
        };

        self.update(id, |s| {
            s.state = ModelState::Verifying;
            s.downloaded_bytes = done_bytes;
            s.total_bytes = Some(done_bytes);
            s.total_is_estimate = false;
            s.progress = 1.0;
        });
        let verification = match expected {
            Some(exp) if exp != actual => {
                cleanup(&staged);
                self.update(id, |s| s.sha256 = Some(actual.clone()));
                return Err(Failure {
                    state: ModelState::Failed,
                    verification: VerificationStatus::Mismatch,
                    message: format!(
                        "SHA-256 mismatch for '{}': expected {}, got {}; partial files removed",
                        variant.primary_file, exp, actual
                    ),
                });
            }
            Some(_) => VerificationStatus::Verified,
            None => VerificationStatus::Unpinned,
        };

        // Atomic install: companions first, the verified weights last, then the manifest.
        for (part, final_path) in &staged {
            if let Err(e) = fs::rename(part, final_path) {
                cleanup(&staged);
                return Err(Failure::failed(format!("atomic install failed: {}", e)));
            }
        }
        let installed_at = now();
        let manifest = ModelManifest {
            schema_version: 2,
            model_id: id.into(),
            kind: entry.kind,
            install_method: InstallMethod::DirectDownload,
            file_name: Some(variant.primary_file.into()),
            source_url: Some(display.to_string()),
            ollama_tag: None,
            bytes: done_bytes,
            sha256: Some(actual.clone()),
            expected_sha256: expected.map(Into::into),
            verification,
            installed_at: installed_at.clone(),
            verified_at: Some(installed_at.clone()),
            quantization: Some(variant.id.into()),
            repo_id: repo_id.map(Into::into),
            companion_files: companions,
        };
        if let Err(e) = write_json_atomic(&dir.join(MANIFEST_FILE), &manifest) {
            let _ = fs::remove_file(&primary_path);
            cleanup(&staged);
            return Err(Failure::failed(format!("cannot write manifest: {}", e)));
        }
        self.update(id, |s| {
            s.state = ModelState::Installed;
            s.sha256 = Some(actual);
            s.verification = verification;
            s.local_path = Some(primary_path.to_string_lossy().into_owned());
            s.installed_at = Some(installed_at);
            s.error = None;
            s.notice = if verification == VerificationStatus::Unpinned {
                Some("no expected SHA-256 was pinned; the computed hash was recorded for re-verification".into())
            } else {
                None
            };
        });
        Ok(())
    }

    /// Stream one file into `part`, hashing as it goes. Returns `(sha256, bytes)`. The caller
    /// removes `part` on failure. `base` is the byte count of files already fetched (progress).
    fn fetch_part(
        &self,
        id: &str,
        variant: &QuantizationVariant,
        job: &FileJob,
        part: &Path,
        base: u64,
        cancel: &AtomicBool,
    ) -> Result<(String, u64), Failure> {
        let mut body = self
            .downloader
            .open(&job.url)
            .map_err(|e| Failure::failed(format!("download failed for '{}': {}", job.name, e)))?;
        let _abort_guard = self.register_abort(id, body.abort_handle());
        if cancel.load(Ordering::SeqCst) {
            return Err(Failure::cancelled());
        }
        let content_length = body.content_length();
        // Disk check against the real size when known, otherwise the variant estimate.
        let fallback = if job.primary { variant.approx_bytes } else { 0 };
        self.check_disk(content_length.unwrap_or(fallback))?;
        if let (true, Some(len)) = (job.primary, content_length) {
            self.update(id, |s| {
                s.total_bytes = Some(base + len);
                s.total_is_estimate = false;
            });
        }

        let mut file = File::create(part).map_err(|e| Failure::failed(format!("cannot write {}: {}", part.display(), e)))?;
        let mut hasher = Sha256::new();
        let mut buf = vec![0u8; READ_BUF];
        let mut written = 0u64;
        let mut last_update = Instant::now() - Duration::from_secs(1);
        loop {
            if cancel.load(Ordering::SeqCst) {
                return Err(Failure::cancelled());
            }
            let n = match body.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => n,
                Err(e) if e.kind() == io::ErrorKind::Interrupted && !cancel.load(Ordering::SeqCst) => continue,
                Err(e) => {
                    if cancel.load(Ordering::SeqCst) {
                        return Err(Failure::cancelled());
                    }
                    return Err(Failure::failed(format!("download interrupted ({}): {}", job.name, e)));
                }
            };
            file.write_all(&buf[..n]).map_err(|e| Failure::failed(format!("write failed (disk full?): {}", e)))?;
            hasher.update(&buf[..n]);
            written += n as u64;
            if content_length.is_some_and(|len| written > len) {
                return Err(Failure::failed(format!("server sent more data than Content-Length for '{}'", job.name)));
            }
            if last_update.elapsed() >= Duration::from_millis(100) {
                last_update = Instant::now();
                let done = base + written;
                self.update(id, |s| {
                    s.downloaded_bytes = done;
                    let total = s.total_bytes.unwrap_or(0).max(done);
                    s.progress = if total > 0 { (done as f64 / total as f64).min(1.0) } else { 0.0 };
                });
            }
        }
        if cancel.load(Ordering::SeqCst) {
            return Err(Failure::cancelled());
        }
        file.sync_all().map_err(|e| Failure::failed(format!("fsync failed: {}", e)))?;
        drop(file);
        drop(body);
        if let Some(len) = content_length {
            if written != len {
                return Err(Failure::failed(format!("download truncated ({}): {} of {} bytes", job.name, written, len)));
            }
        }
        if written == 0 {
            return Err(Failure::failed(format!("download returned an empty file ({})", job.name)));
        }
        self.update(id, |s| s.downloaded_bytes = base + written);
        Ok((hex::encode(hasher.finalize()), written))
    }

    fn ollama_url(&self, path: &str) -> Result<LoopbackUrl, String> {
        let base = self.ollama_base_url();
        let mut u = parse_loopback_http(&base)
            .ok_or_else(|| format!("Ollama URL must be http://127.0.0.1 / localhost (got {})", display_url(&base)))?;
        u.path = format!("{}{}", u.path.trim_end_matches('/'), path);
        Ok(u)
    }

    /// Names of models present in the local Ollama store. `Err` when Ollama is unreachable.
    pub fn ollama_models(&self, timeout: Duration) -> Result<Vec<String>, String> {
        let url = self.ollama_url("/api/tags")?;
        let mut resp = loopback_request("GET", &url, None, timeout, timeout)?;
        if resp.status != 200 {
            return Err(format!("Ollama /api/tags returned HTTP {}", resp.status));
        }
        let mut body = Vec::new();
        resp.read_to_end(&mut body).map_err(|e| e.to_string())?;
        let v: Value = serde_json::from_slice(&body).map_err(|e| format!("Ollama /api/tags: {}", e))?;
        Ok(v.get("models")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(|m| m.get("name").and_then(Value::as_str).map(String::from)).collect())
            .unwrap_or_default())
    }

    pub fn ollama_reachable(&self, timeout: Duration) -> bool {
        self.ollama_models(timeout).is_ok()
    }

    fn ollama_has(names: &[String], tag: &str) -> bool {
        names.iter().any(|n| n == tag || (!tag.contains(':') && n == &format!("{}:latest", tag)))
    }

    fn run_ollama(&self, entry: &CatalogEntry, variant: &QuantizationVariant, tag: &str, cancel: &AtomicBool) -> Result<(), Failure> {
        let id = entry.model_id;
        self.check_disk(variant.approx_bytes)?;
        let url = self.ollama_url("/api/pull").map_err(Failure::failed)?;
        let body = serde_json::to_vec(&json!({"model": tag, "stream": true})).unwrap_or_default();
        let resp = loopback_request("POST", &url, Some(&body), Duration::from_secs(3), Duration::from_secs(300))
            .map_err(|e| Failure::failed(format!("Ollama is not reachable ({}). Install/start Ollama or provide a source_url; recording keeps working.", e)))?;
        if resp.status != 200 {
            return Err(Failure::failed(format!("Ollama /api/pull returned HTTP {}", resp.status)));
        }
        let mut reader = BufReader::new(resp);
        let mut line = String::new();
        let mut success = false;
        loop {
            if cancel.load(Ordering::SeqCst) {
                // Dropping the connection makes Ollama abort the pull.
                return Err(Failure::cancelled());
            }
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) => break,
                Ok(_) => {}
                Err(e) => return Err(Failure::failed(format!("Ollama pull interrupted: {}", e))),
            }
            let Ok(v) = serde_json::from_str::<Value>(line.trim()) else { continue };
            if let Some(err) = v.get("error").and_then(Value::as_str) {
                return Err(Failure::failed(format!("Ollama: {}", err)));
            }
            let total = v.get("total").and_then(Value::as_u64);
            let completed = v.get("completed").and_then(Value::as_u64);
            if let (Some(t), Some(c)) = (total, completed) {
                self.update(id, |s| {
                    s.total_bytes = Some(t);
                    s.total_is_estimate = false;
                    s.downloaded_bytes = c;
                    s.progress = if t > 0 { (c as f64 / t as f64).min(1.0) } else { 0.0 };
                });
            }
            match v.get("status").and_then(Value::as_str) {
                Some("success") => {
                    success = true;
                    break;
                }
                Some(st) if st.starts_with("verifying") => self.update(id, |s| s.state = ModelState::Verifying),
                _ => {}
            }
        }
        if !success {
            return Err(Failure::failed("Ollama pull ended without success"));
        }
        let dir = self.model_dir(id);
        fs::create_dir_all(&dir).map_err(|e| Failure::failed(e.to_string()))?;
        let installed_at = now();
        let bytes = self.status(id).map(|s| s.downloaded_bytes).unwrap_or(0);
        let manifest = ModelManifest {
            schema_version: 1,
            model_id: id.into(),
            kind: entry.kind,
            install_method: InstallMethod::Ollama,
            file_name: None,
            source_url: Some(format!("ollama://{}", tag)),
            ollama_tag: Some(tag.into()),
            bytes,
            sha256: None,
            expected_sha256: None,
            verification: VerificationStatus::DelegatedToRuntime,
            installed_at: installed_at.clone(),
            verified_at: Some(installed_at.clone()),
            quantization: Some(variant.id.into()),
            repo_id: None,
            companion_files: Vec::new(),
        };
        write_json_atomic(&dir.join(MANIFEST_FILE), &manifest).map_err(|e| Failure::failed(format!("cannot write manifest: {}", e)))?;
        self.update(id, |s| {
            s.state = ModelState::Installed;
            s.verification = VerificationStatus::DelegatedToRuntime;
            s.progress = 1.0;
            s.installed_at = Some(installed_at);
            s.error = None;
            s.notice = Some(format!("stored in the local Ollama library as '{}'", tag));
        });
        Ok(())
    }

    /// Block until the background job for `model_id` ends (or `timeout` elapses).
    pub fn wait(&self, model_id: &str, timeout: Duration) -> Result<ModelStatus, String> {
        let deadline = Instant::now() + timeout;
        loop {
            let st = self.status(model_id)?;
            if !st.state.is_active() {
                let handle = lock(&self.slots).get_mut(model_id).and_then(|s| s.handle.take());
                if let Some(h) = handle {
                    let _ = h.join();
                }
                return self.status(model_id);
            }
            if Instant::now() >= deadline {
                return Ok(st);
            }
            thread::sleep(Duration::from_millis(10));
        }
    }

    pub fn cancel(&self, model_id: &str) -> Result<ModelStatus, String> {
        let st = self.status(model_id)?;
        if !st.state.is_active() {
            return Ok(st);
        }
        if let Some(slot) = lock(&self.slots).get(model_id) {
            slot.cancel.store(true, Ordering::SeqCst);
        }
        // Kill a transfer that is blocked in `read` (stalled network) right away.
        let abort = lock(&self.aborts).get(model_id).cloned();
        if let Some(abort) = abort {
            abort();
        }
        self.wait(model_id, Duration::from_secs(15))
    }

    fn register_abort(&self, model_id: &str, handle: Option<AbortHandle>) -> AbortGuard<'_> {
        if let Some(h) = handle {
            lock(&self.aborts).insert(model_id.to_string(), h);
        }
        AbortGuard { manager: self, model_id: model_id.to_string() }
    }

    /// Remove local weights and manifest. Ollama-managed weights are left in Ollama (removing
    /// them affects other apps); the user is told how to remove them there.
    pub fn delete(&self, model_id: &str) -> Result<ModelStatus, String> {
        let entry = catalog_entry(model_id).ok_or_else(|| format!("unknown model '{}'", model_id))?;
        let before = self.cancel(model_id)?;
        if before.state.is_active() {
            return Err("download is still stopping; try again".into());
        }
        let manifest: Option<ModelManifest> = fs::read(self.model_dir(model_id).join(MANIFEST_FILE))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok());
        let dir = self.model_dir(model_id);
        if dir.exists() {
            fs::remove_dir_all(&dir).map_err(|e| format!("cannot delete {}: {}", dir.display(), e))?;
        }
        let mut slots = lock(&self.slots);
        let slot = slots.get_mut(model_id).expect("catalog slot");
        slot.status.reset_to_not_installed(entry, &self.models_dir);
        if let Some(m) = manifest.filter(|m| m.install_method == InstallMethod::Ollama) {
            let tag = m.ollama_tag.or_else(|| entry.default_variant().ollama_tag.map(String::from));
            slot.status.notice = Some(format!(
                "removed from Lectra; the weights remain in Ollama (run `ollama rm {}` to free space)",
                tag.as_deref().unwrap_or(model_id)
            ));
        }
        Ok(slot.status.clone())
    }

    /// Re-hash the installed file against the manifest/expected hash (or ask Ollama).
    pub fn verify(&self, model_id: &str) -> Result<ModelStatus, String> {
        let entry = catalog_entry(model_id).ok_or_else(|| format!("unknown model '{}'", model_id))?;
        if self.status(model_id)?.state.is_active() {
            return Err("download in progress; verify after it finishes".into());
        }
        let dir = self.model_dir(model_id);
        let manifest: Option<ModelManifest> =
            fs::read(dir.join(MANIFEST_FILE)).ok().and_then(|b| serde_json::from_slice(&b).ok());
        let Some(mut manifest) = manifest else {
            // Ollama models may have been pulled outside Lectra.
            if entry.install_method == InstallMethod::Ollama {
                if let Ok(names) = self.ollama_models(Duration::from_secs(2)) {
                    let found = entry
                        .quantizations
                        .iter()
                        .find_map(|q| q.ollama_tag.filter(|t| Self::ollama_has(&names, t)).map(|t| (q, t)));
                    if let Some((variant, tag)) = found {
                        self.update(model_id, |s| {
                            if s.selected_quantization != variant.id {
                                s.reset_for_variant(entry, variant, &self.models_dir);
                            }
                            s.state = ModelState::Installed;
                            s.verification = VerificationStatus::DelegatedToRuntime;
                            s.progress = 1.0;
                            s.error = None;
                            s.notice = Some(format!("found '{}' in the local Ollama library", tag));
                        });
                        return self.status(model_id);
                    }
                }
            }
            self.update(model_id, |s| {
                s.reset_to_not_installed(entry, &self.models_dir);
                s.verification = VerificationStatus::Missing;
            });
            return self.status(model_id);
        };

        if manifest.install_method == InstallMethod::Ollama {
            let tag = manifest.ollama_tag.clone().unwrap_or_default();
            match self.ollama_models(Duration::from_secs(2)) {
                Ok(names) if Self::ollama_has(&names, &tag) => self.update(model_id, |s| {
                    s.state = ModelState::Installed;
                    s.verification = VerificationStatus::DelegatedToRuntime;
                    s.error = None;
                }),
                Ok(_) => self.update(model_id, |s| {
                    s.state = ModelState::Failed;
                    s.verification = VerificationStatus::Missing;
                    s.error = Some(format!("'{}' is no longer in the Ollama library; re-download", tag));
                }),
                Err(e) => self.update(model_id, |s| {
                    s.notice = Some(format!("Ollama not reachable, could not re-verify: {}", redact(&e)));
                }),
            }
            return self.status(model_id);
        }

        let file = manifest.file_name.clone().unwrap_or_else(|| entry.default_variant().primary_file.into());
        let path = dir.join(&file);
        // Companion files (config / tokenizer): must exist and match the hash recorded at install.
        let mut companion_bytes = 0u64;
        let mut companion_problem: Option<(VerificationStatus, String)> = None;
        for c in &manifest.companion_files {
            match sha256_file(&dir.join(&c.name)) {
                Err(_) => {
                    companion_problem = Some((VerificationStatus::Missing, format!("companion file '{}' is missing", c.name)));
                    break;
                }
                Ok((h, _)) if h != c.sha256 => {
                    companion_problem = Some((
                        VerificationStatus::Mismatch,
                        format!("companion file '{}' changed since install; delete and re-download", c.name),
                    ));
                    break;
                }
                Ok((_, n)) => companion_bytes += n,
            }
        }
        if let Some((verification, message)) = companion_problem {
            self.update(model_id, |s| {
                s.state = ModelState::Failed;
                s.verification = verification;
                s.error = Some(message);
            });
            return self.status(model_id);
        }
        match sha256_file(&path) {
            Err(_) => self.update(model_id, |s| {
                s.state = ModelState::Failed;
                s.verification = VerificationStatus::Missing;
                s.local_path = None;
                s.error = Some(format!("weights file '{}' is missing", file));
            }),
            Ok((actual, bytes)) => {
                let reference = manifest.expected_sha256.clone().or(manifest.sha256.clone());
                let ok = reference.as_deref() == Some(actual.as_str());
                let verification = if !ok {
                    VerificationStatus::Mismatch
                } else if manifest.expected_sha256.is_some() {
                    VerificationStatus::Verified
                } else {
                    VerificationStatus::Unpinned
                };
                if ok {
                    manifest.verified_at = Some(now());
                    manifest.verification = verification;
                    let _ = write_json_atomic(&dir.join(MANIFEST_FILE), &manifest);
                }
                self.update(model_id, |s| {
                    s.sha256 = Some(actual.clone());
                    s.downloaded_bytes = bytes + companion_bytes;
                    s.verification = verification;
                    s.local_path = Some(path.to_string_lossy().into_owned());
                    if ok {
                        s.state = ModelState::Installed;
                        s.error = None;
                    } else {
                        s.state = ModelState::Failed;
                        s.error = Some(format!(
                            "SHA-256 mismatch: expected {}, got {}; the file may be corrupted — delete and re-download",
                            reference.unwrap_or_default(),
                            actual
                        ));
                    }
                });
            }
        }
        self.status(model_id)
    }
}

// ====================================================================== environment precheck

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CheckStatus {
    Ok,
    Warning,
    Error,
    Unknown,
    Skipped,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrecheckItem {
    pub id: String,
    pub status: CheckStatus,
    /// Blocking items prevent recording itself; model/runtime items never block recording.
    pub blocking: bool,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnvironmentPrecheck {
    pub os: String,
    pub arch: String,
    pub os_version: Option<String>,
    pub os_supported: bool,
    pub data_dir: String,
    pub models_dir: String,
    pub free_disk_bytes: Option<u64>,
    pub models_dir_writable: bool,
    pub audio_permission: String,
    pub zoom_sdk_available: bool,
    pub zoom_manual_fallback: bool,
    pub worker_available: bool,
    pub ollama_reachable: Option<bool>,
    pub installed_models: Vec<String>,
    /// Recording / import / history only need a writable data dir with some free space.
    pub recording_ready: bool,
    pub transcription_ready: bool,
    pub items: Vec<PrecheckItem>,
    pub checked_at: String,
}

pub const MIN_FREE_FOR_RECORDING: u64 = GIB;
pub const RECOMMENDED_FREE_FOR_MODELS: u64 = 12 * GIB;

fn os_version() -> Option<String> {
    if cfg!(target_os = "macos") {
        let out = Command::new(system_tool("sw_vers")).arg("-productVersion").output().ok()?;
        out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
    } else {
        None
    }
}

fn macos_at_least(v: &str, major: u32, minor: u32) -> bool {
    let mut it = v.split('.').map(|p| p.parse::<u32>().unwrap_or(0));
    let (a, b) = (it.next().unwrap_or(0), it.next().unwrap_or(0));
    (a, b) >= (major, minor)
}

pub struct PrecheckInputs<'a> {
    pub data_dir: &'a Path,
    pub models: &'a ModelManager,
    pub worker: Result<Value, String>,
    pub zoom_sdk_available: bool,
    pub check_ollama: bool,
}

pub fn run_environment_precheck(inp: PrecheckInputs<'_>) -> EnvironmentPrecheck {
    let os = std::env::consts::OS.to_string();
    let arch = std::env::consts::ARCH.to_string();
    let version = os_version();
    let mut items = Vec::new();

    let (os_supported, os_detail) = match (os.as_str(), arch.as_str()) {
        ("macos", "aarch64") => match &version {
            Some(v) if macos_at_least(v, 14, 2) => (true, format!("macOS {} on Apple Silicon", v)),
            Some(v) => (false, format!("macOS {} detected; system audio capture targets 14.2+", v)),
            None => (true, "macOS on Apple Silicon (version unknown)".into()),
        },
        ("macos", _) => (false, "Intel Mac is not an initial target (SPEC-01 §2)".into()),
        ("windows", "x86_64") => (true, "Windows x64 (initial target: Windows 11)".into()),
        _ => (false, format!("{}/{} is not an initial target platform", os, arch)),
    };
    items.push(PrecheckItem {
        id: "os".into(),
        status: if os_supported { CheckStatus::Ok } else { CheckStatus::Warning },
        blocking: false,
        detail: os_detail,
    });

    let models_dir = inp.models.models_dir().to_path_buf();
    let data_writable = dir_writable(inp.data_dir);
    items.push(PrecheckItem {
        id: "data_dir_writable".into(),
        status: if data_writable.is_ok() { CheckStatus::Ok } else { CheckStatus::Error },
        blocking: true,
        detail: match &data_writable {
            Ok(()) => format!("{} is writable", inp.data_dir.display()),
            Err(e) => format!("{} is not writable: {}", inp.data_dir.display(), e),
        },
    });
    let models_writable = dir_writable(&models_dir);
    items.push(PrecheckItem {
        id: "models_dir_writable".into(),
        status: if models_writable.is_ok() { CheckStatus::Ok } else { CheckStatus::Error },
        blocking: false,
        detail: match &models_writable {
            Ok(()) => format!("{} is writable", models_dir.display()),
            Err(e) => format!("{} is not writable: {} (recording still works)", models_dir.display(), e),
        },
    });

    let free = free_disk_bytes(inp.data_dir);
    let (disk_status, disk_detail) = match free {
        None => (CheckStatus::Unknown, "free disk space could not be determined on this platform".to_string()),
        Some(f) if f < MIN_FREE_FOR_RECORDING => (CheckStatus::Error, format!("only {:.1} GiB free; recording needs at least 1 GiB", f as f64 / GIB as f64)),
        Some(f) if f < RECOMMENDED_FREE_FOR_MODELS => (CheckStatus::Warning, format!("{:.1} GiB free; enough to record, but models need up to ~12 GiB", f as f64 / GIB as f64)),
        Some(f) => (CheckStatus::Ok, format!("{:.1} GiB free", f as f64 / GIB as f64)),
    };
    items.push(PrecheckItem { id: "disk_space".into(), status: disk_status, blocking: disk_status == CheckStatus::Error, detail: disk_detail });

    // OS audio capture permission is granted interactively on first capture; there is no
    // reliable non-prompting probe from Rust yet, so report "unknown" honestly.
    let audio_permission = "unknown".to_string();
    items.push(PrecheckItem {
        id: "audio_permission".into(),
        status: CheckStatus::Unknown,
        blocking: false,
        detail: if os == "macos" {
            "checked on first capture (System Settings > Privacy & Security > Screen & System Audio Recording)".into()
        } else {
            "checked on first capture (Settings > Privacy & security > Microphone for the self track)".into()
        },
    });

    items.push(PrecheckItem {
        id: "zoom_sdk".into(),
        status: if inp.zoom_sdk_available { CheckStatus::Ok } else { CheckStatus::Warning },
        blocking: false,
        detail: if inp.zoom_sdk_available {
            "Zoom SDK ready: meeting join/leave detection available".into()
        } else {
            "Zoom SDK not available/authenticated: automatic detection is off; use manual start/stop (SPEC-01 §3.2)".into()
        },
    });

    let worker_available = inp.worker.is_ok();
    items.push(PrecheckItem {
        id: "python_worker".into(),
        status: if worker_available { CheckStatus::Ok } else { CheckStatus::Warning },
        blocking: false,
        detail: match &inp.worker {
            Ok(h) => format!(
                "local inference worker running (protocol {})",
                h.get("protocol").and_then(Value::as_str).unwrap_or("?")
            ),
            Err(e) => format!("worker unavailable ({}); recording and history still work, ASR is queued", redact(e)),
        },
    });

    let ollama_reachable = inp.check_ollama.then(|| inp.models.ollama_reachable(Duration::from_millis(1500)));
    items.push(PrecheckItem {
        id: "ollama".into(),
        status: match ollama_reachable {
            None => CheckStatus::Skipped,
            Some(true) => CheckStatus::Ok,
            Some(false) => CheckStatus::Warning,
        },
        blocking: false,
        detail: match ollama_reachable {
            None => "not checked".into(),
            Some(true) => format!("Ollama reachable at {}", inp.models.ollama_base_url()),
            Some(false) => "Ollama not reachable (optional): local LLM summaries fall back to the built-in extractive summarizer".into(),
        },
    });

    let installed = inp.models.installed_ids();
    let asr_installed = inp
        .models
        .list()
        .iter()
        .any(|s| s.kind == ModelKind::Asr && s.state == ModelState::Installed);
    items.push(PrecheckItem {
        id: "asr_model".into(),
        status: if asr_installed { CheckStatus::Ok } else { CheckStatus::Warning },
        blocking: false,
        detail: if asr_installed {
            "an ASR model is installed".into()
        } else {
            "no ASR model installed yet: recording-only mode is available; transcribe later".into()
        },
    });

    let recording_ready = items.iter().filter(|i| i.blocking).all(|i| i.status != CheckStatus::Error);
    EnvironmentPrecheck {
        os,
        arch,
        os_version: version,
        os_supported,
        data_dir: inp.data_dir.to_string_lossy().into_owned(),
        models_dir: models_dir.to_string_lossy().into_owned(),
        free_disk_bytes: free,
        models_dir_writable: models_writable.is_ok(),
        audio_permission,
        zoom_sdk_available: inp.zoom_sdk_available,
        zoom_manual_fallback: !inp.zoom_sdk_available,
        worker_available,
        ollama_reachable,
        installed_models: installed,
        recording_ready,
        transcription_ready: recording_ready && worker_available && asr_installed,
        items,
        checked_at: now(),
    }
}

// ====================================================================== short audio self-test

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WavInfo {
    pub sample_rate: u32,
    pub channels: u16,
    pub bits_per_sample: u16,
    pub data_bytes: u32,
    pub duration_ms: u64,
}

/// 16-bit PCM mono WAV with a quiet sine tone (amplitude 0 = silence).
pub fn test_tone_wav(sample_rate: u32, duration_ms: u32, freq_hz: f32, amplitude: f32) -> Vec<u8> {
    let samples = (sample_rate as u64 * duration_ms as u64 / 1000) as u32;
    let data_len = samples * 2;
    let mut v = Vec::with_capacity(44 + data_len as usize);
    v.extend_from_slice(b"RIFF");
    v.extend_from_slice(&(36 + data_len).to_le_bytes());
    v.extend_from_slice(b"WAVEfmt ");
    v.extend_from_slice(&16u32.to_le_bytes());
    v.extend_from_slice(&1u16.to_le_bytes()); // PCM
    v.extend_from_slice(&1u16.to_le_bytes()); // mono
    v.extend_from_slice(&sample_rate.to_le_bytes());
    v.extend_from_slice(&(sample_rate * 2).to_le_bytes());
    v.extend_from_slice(&2u16.to_le_bytes());
    v.extend_from_slice(&16u16.to_le_bytes());
    v.extend_from_slice(b"data");
    v.extend_from_slice(&data_len.to_le_bytes());
    let amp = amplitude.clamp(0.0, 1.0) * i16::MAX as f32;
    for i in 0..samples {
        let t = i as f32 / sample_rate as f32;
        let s = (amp * (2.0 * std::f32::consts::PI * freq_hz * t).sin()) as i16;
        v.extend_from_slice(&s.to_le_bytes());
    }
    v
}

/// Validate a RIFF/WAVE PCM file and return its format.
pub fn inspect_wav(bytes: &[u8]) -> Result<WavInfo, String> {
    if bytes.len() < 12 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err("not a RIFF/WAVE file".into());
    }
    let u16_at = |i: usize| u16::from_le_bytes([bytes[i], bytes[i + 1]]);
    let u32_at = |i: usize| u32::from_le_bytes([bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]]);
    let mut pos = 12;
    let mut fmt: Option<(u16, u16, u32, u16)> = None;
    while pos + 8 <= bytes.len() {
        let id = &bytes[pos..pos + 4];
        let size = u32_at(pos + 4) as usize;
        let body = pos + 8;
        if id == b"fmt " {
            if size < 16 || body + 16 > bytes.len() {
                return Err("truncated fmt chunk".into());
            }
            fmt = Some((u16_at(body), u16_at(body + 2), u32_at(body + 4), u16_at(body + 14)));
        } else if id == b"data" {
            let (format, channels, sample_rate, bits) = fmt.ok_or("data chunk before fmt chunk")?;
            if format != 1 {
                return Err(format!("unsupported WAV format tag {} (PCM required)", format));
            }
            if channels == 0 || sample_rate == 0 || bits == 0 {
                return Err("invalid WAV format fields".into());
            }
            let avail = bytes.len().saturating_sub(body).min(size) as u32;
            let frame = channels as u64 * (bits as u64 / 8).max(1);
            let duration_ms = avail as u64 * 1000 / (frame * sample_rate as u64);
            if avail == 0 {
                return Err("WAV has no audio data".into());
            }
            return Ok(WavInfo { sample_rate, channels, bits_per_sample: bits, data_bytes: avail, duration_ms });
        }
        pos = body + size + (size & 1);
    }
    Err("WAV has no data chunk".into())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SelfTestReport {
    pub model_id: String,
    pub kind: ModelKind,
    /// True only when a real runtime with installed weights processed the test audio.
    pub passed: bool,
    pub model_state: ModelState,
    pub weights_installed: bool,
    pub audio_valid: bool,
    pub audio: Option<WavInfo>,
    pub worker_available: bool,
    pub runtime_available: Option<bool>,
    /// The worker ran the offline stub instead of the real model (pipeline check only).
    pub fallback_used: bool,
    pub segment_count: usize,
    pub transcript_preview: Option<String>,
    pub adapter: Value,
    pub reasons: Vec<String>,
    pub scratch_cleaned: bool,
    pub duration_ms: u64,
    pub checked_at: String,
}

/// Run a ~1 s synthetic WAV through the isolated worker. Uses `scratch_root/selftest-<uuid>/`
/// and removes it afterwards; it never touches sessions in the archive.
pub fn run_short_audio_self_test(
    models: &ModelManager,
    status: &ModelStatus,
    scratch_root: &Path,
    worker: &mut WorkerBridge,
) -> SelfTestReport {
    let started = Instant::now();
    let mut reasons = Vec::new();
    let weights_installed = status.state == ModelState::Installed;
    if !weights_installed {
        reasons.push(format!("model is {:?}; install it first", status.state).to_ascii_lowercase());
    }
    let scratch = scratch_root.join(format!("selftest-{}", uuid::Uuid::new_v4()));
    let wav_path = scratch.join("selftest.wav");
    let bytes = test_tone_wav(16_000, 1_000, 440.0, 0.1);
    let mut audio = None;
    let write = fs::create_dir_all(&scratch).and_then(|_| fs::write(&wav_path, &bytes));
    match write.map_err(|e| e.to_string()).and_then(|_| fs::read(&wav_path).map_err(|e| e.to_string())) {
        Ok(read_back) => match inspect_wav(&read_back) {
            Ok(info) => audio = Some(info),
            Err(e) => reasons.push(format!("test audio invalid: {}", e)),
        },
        Err(e) => reasons.push(format!("cannot write scratch test audio: {}", e)),
    }
    let audio_valid = audio.is_some();

    let mut report = SelfTestReport {
        model_id: status.model_id.clone(),
        kind: status.kind,
        passed: false,
        model_state: status.state,
        weights_installed,
        audio_valid,
        audio,
        worker_available: false,
        runtime_available: None,
        fallback_used: false,
        segment_count: 0,
        transcript_preview: None,
        adapter: Value::Null,
        reasons: Vec::new(),
        scratch_cleaned: false,
        duration_ms: 0,
        checked_at: now(),
    };

    match status.kind {
        ModelKind::Asr if audio_valid => {
            let params = json!({
                "audio_path": wav_path.to_string_lossy(),
                "model_id": status.model_id,
                "language": "auto",
            });
            match worker.call("self_test", params) {
                Ok(v) => {
                    report.worker_available = true;
                    report.runtime_available = v.get("runtime_available").and_then(Value::as_bool);
                    report.fallback_used = v.get("fallback_used").and_then(Value::as_bool).unwrap_or(false);
                    report.segment_count = v.get("segment_count").and_then(Value::as_u64).unwrap_or(0) as usize;
                    report.transcript_preview = v.get("transcript_preview").and_then(Value::as_str).map(String::from);
                    report.adapter = v.get("adapter").cloned().unwrap_or(Value::Null);
                    if v.pointer("/audio/valid").and_then(Value::as_bool) == Some(false) {
                        report.audio_valid = false;
                    }
                    if let Some(rs) = v.get("reasons").and_then(Value::as_array) {
                        reasons.extend(rs.iter().filter_map(Value::as_str).map(redact));
                    }
                    let worker_passed = v.get("passed").and_then(Value::as_bool).unwrap_or(false);
                    report.passed = worker_passed && weights_installed && report.audio_valid && !report.fallback_used;
                }
                Err(WorkerError::Remote { code, message }) if code == "UNKNOWN_METHOD" => {
                    report.worker_available = true;
                    reasons.push(format!("worker does not support self_test ({}); update the worker", redact(&message)));
                }
                Err(e) => reasons.push(format!("worker unavailable: {}", redact(&e.to_string()))),
            }
        }
        ModelKind::Asr => {}
        ModelKind::Llm | ModelKind::Embedding => {
            // Audio is not an input for these models; verify the runtime has the model.
            match (status.install_method, status.ollama_tag.as_deref()) {
                (InstallMethod::Ollama, Some(tag)) => match models.ollama_models(Duration::from_secs(2)) {
                    Ok(names) => {
                        report.runtime_available = Some(true);
                        let has = ModelManager::ollama_has(&names, tag);
                        if !has {
                            reasons.push(format!("'{}' not found in the local Ollama library", tag));
                        }
                        report.passed = has && weights_installed;
                    }
                    Err(e) => {
                        report.runtime_available = Some(false);
                        reasons.push(format!("Ollama not reachable: {}", redact(&e)));
                    }
                },
                _ => {
                    report.runtime_available = None;
                    reasons.push("no local runtime binding to exercise for this model yet".into());
                }
            }
        }
    }

    report.scratch_cleaned = fs::remove_dir_all(&scratch).is_ok() || !scratch.exists();
    report.reasons = reasons;
    report.duration_ms = started.elapsed().as_millis() as u64;
    report
}
