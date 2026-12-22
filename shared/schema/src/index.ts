/**
 * Lectra Common Data Exchange Schema (v1.0)
 * Shared between desktop (SPEC-01) and optional server (SPEC-02).
 * Timestamps: UTC ISO 8601. Audio offsets: integer ms, half-open [start_ms, end_ms).
 */

export const SCHEMA_VERSION = "1.0" as const;

export type SessionSource = "zoom" | "manual" | "file";

export type RecordingState =
  | "idle"
  | "detecting"
  | "recording"
  | "paused"
  | "finalizing"
  | "finalized"
  | "interrupted";

export type JobKind = "asr" | "summarize" | "embed" | "export_sync";

export type JobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export type ExecutionTarget = "local" | "server_preferred" | "server_only";

export type TranscriptOrigin = "asr" | "clean_asr" | "manual" | "postprocess";

export type TranscriptMode = "verbatim" | "clean";

export type SpeakerKind = "self" | "inferred" | "unknown";

export interface SessionPolicy {
  server_sync_allowed: boolean;
  remote_audio_allowed: boolean;
  remote_transcript_allowed: boolean;
  remote_summary_allowed: boolean;
  cloud_ai_allowed: boolean;
  cloud_storage_allowed: boolean;
  mcp_allowed: boolean;
}

export function createDefaultPolicy(): SessionPolicy {
  return {
    server_sync_allowed: false,
    remote_audio_allowed: false,
    remote_transcript_allowed: false,
    remote_summary_allowed: false,
    cloud_ai_allowed: false,
    cloud_storage_allowed: false,
    mcp_allowed: false,
  };
}

export interface Device {
  device_id: string;
  name: string;
  platform: "macos" | "windows" | "linux" | null;
  created_at: string;
  last_seen_at?: string | null;
  revoked_at?: string | null;
}

export interface Course {
  course_id: string;
  name: string;
  code?: string | null;
  tags: string[];
  default_policy: SessionPolicy;
  export_preset_id?: string | null;
  created_at: string;
  updated_at: string;
}

export interface SessionMetadata {
  schema_version: typeof SCHEMA_VERSION;
  session_id: string;
  device_id: string;
  source: SessionSource;
  title: string;
  course_id: string | null;
  started_at: string;
  ended_at: string | null;
  duration_ms: number;
  recording_state: RecordingState;
  tags: string[];
  policy: SessionPolicy;
  version: number;
  etag?: string;
  updated_at?: string;
  current_revision_id?: string | null;
  deleted_at?: string | null;
}

export interface AudioChunk {
  chunk_id: string;
  session_id: string;
  track_id: string;
  start_ms: number;
  end_ms: number;
  sha256: string;
  bytes: number;
  mime_type: string;
  sample_rate: number;
  channels: number;
  gap_before_ms: number;
}

export interface Word {
  text: string;
  start_ms: number;
  end_ms: number;
  confidence: number | null;
}

export interface Segment {
  segment_id: string;
  start_ms: number;
  end_ms: number;
  speaker_id: string | null;
  speaker_kind: SpeakerKind;
  language: string | null;
  verbatim: string;
  clean: string | null;
  edited: string | null;
  words: Word[];
}

export interface TranscriptRevision {
  revision_id: string;
  session_id: string;
  parent_revision_id: string | null;
  created_at: string;
  origin: TranscriptOrigin;
  model_id: string | null;
  model_revision: string | null;
  runtime: string | null;
  transcript_mode: TranscriptMode;
  segments: Segment[];
}

export interface Citation {
  revision_id: string;
  segment_id: string;
  start_ms: number;
  end_ms: number;
}

export interface Summary {
  summary_id: string;
  session_id: string;
  revision_id: string;
  created_at: string;
  provider: string;
  model_id: string;
  template_id: string;
  markdown: string;
  citations: Citation[];
  assignments?: AssignmentItem[];
}

export interface AssignmentItem {
  text: string;
  segment_id: string;
  due_at?: string | null;
}

export interface JobErrorEntry {
  attempt: number;
  error: string;
  occurred_at: string;
}

export interface Job {
  job_id: string;
  session_id: string;
  kind: JobKind;
  input_revision_id: string | null;
  model_id?: string;
  status: JobStatus;
  execution_target?: ExecutionTarget;
  attempts: number;
  max_attempts?: number;
  queue_reason?: string;
  progress: number | null;
  result_ref: string | null;
  error: string | null;
  error_history?: JobErrorEntry[];
  created_at?: string;
  updated_at?: string;
}

export type ExportFormat = "txt" | "md" | "json" | "srt" | "vtt" | "csv" | "ass";

export type TimestampStyle = "none" | "start" | "start_end" | "word";

export interface ExportOptions {
  format: ExportFormat;
  include_transcript: boolean;
  include_summary: boolean;
  include_assignments: boolean;
  include_metadata: boolean;
  timestamp_style: TimestampStyle;
  include_speaker: boolean;
  remove_fillers: boolean;
  remove_repetitions: boolean;
  use_edited_if_available: boolean;
  filename_template: string;
}

export interface ExportPreset {
  id: string;
  name: string;
  description: string;
  options: ExportOptions;
}

export interface SearchQuery {
  query: string;
  mode: "fulltext" | "semantic" | "hybrid";
  course_id?: string | null;
  from?: string | null;
  to?: string | null;
  speaker_id?: string | null;
  limit?: number;
}

export interface SearchHit {
  id?: string;
  session_id: string;
  revision_id: string;
  segment_id: string;
  title: string;
  started_at?: string;
  start_ms: number;
  end_ms: number;
  excerpt: string;
  score: number;
  url?: string | null;
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    retryable: boolean;
    request_id: string;
  };
}

export interface ServerCapabilities {
  api_version: string;
  schema_version: string;
  features: {
    sync: boolean;
    remote_asr: boolean;
    remote_summarize: boolean;
    search: boolean;
    mcp: boolean;
    drive_sync: boolean;
  };
  models: {
    asr: string[];
    llm: string[];
    embedding: string[];
  };
  workers?: {
    worker_id: string;
    models: string[];
    kinds: ("asr" | "summarize" | "embed")[];
    accelerator: "cpu" | "gpu";
    runtimes: string[];
    memory_mb: number | null;
    max_parallel: number;
    last_heartbeat: string;
    status: "online" | "offline";
  }[];
  limits: {
    max_audio_chunk_bytes: number;
  };
}

export function formatMsToTimestamp(ms: number, separator: "." | "," = "."): string {
  const clamped = Math.max(0, Math.floor(ms));
  const hours = Math.floor(clamped / 3_600_000);
  const minutes = Math.floor((clamped % 3_600_000) / 60_000);
  const seconds = Math.floor((clamped % 60_000) / 1000);
  const millis = clamped % 1000;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}${separator}${String(millis).padStart(3, "0")}`;
}

export function formatMsShort(ms: number): string {
  const clamped = Math.max(0, Math.floor(ms));
  const hours = Math.floor(clamped / 3_600_000);
  const minutes = Math.floor((clamped % 3_600_000) / 60_000);
  const seconds = Math.floor((clamped % 60_000) / 1000);
  if (hours > 0) {
    return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}
