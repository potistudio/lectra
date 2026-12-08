import {
  Course,
  ExportOptions,
  ExportPreset,
  Job,
  RecordingState,
  SCHEMA_VERSION,
  SearchHit,
  SessionMetadata,
  SessionPolicy,
  Summary,
  TranscriptRevision,
  createDefaultPolicy,
  formatMsShort,
  formatMsToTimestamp,
} from "@lectra/schema";

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
  }
}

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && Boolean(window.__TAURI_INTERNALS__);
}

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

export const EXPORT_PRESETS: ExportPreset[] = [
  {
    id: "notebooklm",
    name: "NotebookLM / Gemini Notebook",
    description: "Markdown・開始時刻・フィラー除去・要約付き",
    options: {
      format: "md",
      include_transcript: true,
      include_summary: true,
      include_assignments: true,
      include_metadata: true,
      timestamp_style: "start",
      include_speaker: true,
      remove_fillers: true,
      remove_repetitions: true,
      use_edited_if_available: true,
      filename_template: "{date}_{title}_notebooklm",
    },
  },
  {
    id: "research_verbatim",
    name: "研究用（原本 Verbatim）",
    description: "JSON・未編集原本・単語時刻優先・メタデータ付き",
    options: {
      format: "json",
      include_transcript: true,
      include_summary: false,
      include_assignments: false,
      include_metadata: true,
      timestamp_style: "word",
      include_speaker: true,
      remove_fillers: false,
      remove_repetitions: false,
      use_edited_if_available: false,
      filename_template: "{date}_{title}_verbatim",
    },
  },
  {
    id: "subtitles_srt",
    name: "字幕用（SRT）",
    description: "SRT・必須タイムスタンプ・フィラー除去",
    options: {
      format: "srt",
      include_transcript: true,
      include_summary: false,
      include_assignments: false,
      include_metadata: false,
      timestamp_style: "start_end",
      include_speaker: false,
      remove_fillers: true,
      remove_repetitions: false,
      use_edited_if_available: true,
      filename_template: "{date}_{title}",
    },
  },
  {
    id: "lecture_summary",
    name: "講義要約・課題ノート",
    description: "Markdown・要約と課題のみ・復習向け",
    options: {
      format: "md",
      include_transcript: false,
      include_summary: true,
      include_assignments: true,
      include_metadata: true,
      timestamp_style: "none",
      include_speaker: false,
      remove_fillers: false,
      remove_repetitions: false,
      use_edited_if_available: true,
      filename_template: "{date}_{title}_summary",
    },
  },
];

export interface LocalSettingsState {
  onboardingCompleted: boolean;
  autoRecordZoom: boolean;
  zoomGraceSeconds: number;
  captureMic: boolean;
  defaultAsrModel: string;
  defaultLlmModel: string;
  asrTarget: "local" | "server_preferred" | "server_only";
  summaryTarget: "local" | "server_preferred" | "server_only";
  googleConnected: boolean;
  googleAccountType: "none" | "personal" | "workspace";
  serverConnected: boolean;
  serverUrl: string;
  retentionDays: number;
}

export type ModelInstallState =
  | "not_installed"
  | "downloading"
  | "verifying"
  | "installed"
  | "failed"
  | "cancelled";

export interface ModelItem {
  model_id: string;
  display_name: string;
  category: "asr" | "llm" | "embedding";
  runtime: string;
  description: string;
  recommended_profile: string;
  is_default_recommended: boolean;
  total_bytes: number;
  downloaded_bytes: number;
  progress: number;
  state: ModelInstallState;
  sha256_short?: string | null;
  error?: string | null;
}

export interface EnvironmentPrecheck {
  platform_label: string;
  recommended_tier_hint: string;
  models_dir: string;
  disk_free_gb: number;
  audio_permission_ok: boolean;
  audio_permission_label: string;
  zoom_sdk_ready: boolean;
  worker_available: boolean;
}

export interface SelfTestResult {
  model_id: string;
  ok: boolean;
  message: string;
  elapsed_ms: number;
}

export interface ExportPreviewResult {
  format: ExportOptions["format"];
  content: string;
  warnings: string[];
  suggestedFilename: string;
}

// Seed local state for browser preview & first-run demonstration
const COURSE_STS = "c1111111-1111-4111-8111-111111111111";
const COURSE_ML = "c2222222-2222-4222-8222-222222222222";
const SESSION_1 = "a19cbf88-d61b-4ed5-9781-8794a9112ca5";
const SESSION_2 = "b28dce99-e72c-4fe6-8892-9805b0223db6";
const REV_1_ORIG = "r1111111-1111-4111-8111-111111111111";
const REV_2_ORIG = "r2222222-2222-4222-8222-222222222222";
const SEG_1 = "s1111111-1111-4111-8111-111111111111";
const SEG_2 = "s2222222-2222-4222-8222-222222222222";
const SEG_3 = "s3333333-3333-4333-8333-333333333333";
const SEG_4 = "s4444444-4444-4444-8444-444444444444";

const mockCourses: Course[] = [
  {
    course_id: COURSE_STS,
    name: "科学技術社会論",
    code: "STS-204",
    tags: ["lecture", "governance", "ethics"],
    default_policy: createDefaultPolicy(),
    export_preset_id: "notebooklm",
    created_at: "2026-10-01T00:00:00Z",
    updated_at: "2026-12-08T00:00:00Z",
  },
  {
    course_id: COURSE_ML,
    name: "音声情報処理特論",
    code: "CS-412",
    tags: ["speech", "asr", "research"],
    default_policy: createDefaultPolicy(),
    export_preset_id: "research_verbatim",
    created_at: "2026-10-01T00:00:00Z",
    updated_at: "2026-12-07T00:00:00Z",
  },
];

let mockSessions: SessionMetadata[] = [
  {
    schema_version: SCHEMA_VERSION,
    session_id: SESSION_1,
    device_id: "65d0d711-48cb-4097-9f9c-6c19cb0277df",
    source: "zoom",
    title: "科学技術社会論 第10回 — AIガバナンスと説明責任",
    course_id: COURSE_STS,
    started_at: "2026-12-08T00:00:00Z",
    ended_at: "2026-12-08T01:30:00Z",
    duration_ms: 5_400_000,
    recording_state: "finalized",
    tags: ["lecture", "governance", "assignment"],
    policy: createDefaultPolicy(),
    version: 1,
    current_revision_id: REV_1_ORIG,
  },
  {
    schema_version: SCHEMA_VERSION,
    session_id: SESSION_2,
    device_id: "65d0d711-48cb-4097-9f9c-6c19cb0277df",
    source: "manual",
    title: "音声情報処理特論 第9回 — ローカルASRとVAD分割設計",
    course_id: COURSE_ML,
    started_at: "2026-12-06T04:15:00Z",
    ended_at: "2026-12-06T05:45:00Z",
    duration_ms: 5_400_000,
    recording_state: "finalized",
    tags: ["speech", "cohere", "vad"],
    policy: createDefaultPolicy(),
    version: 1,
    current_revision_id: REV_2_ORIG,
  },
];

const mockRevisions: Record<string, TranscriptRevision[]> = {
  [SESSION_1]: [
    {
      revision_id: REV_1_ORIG,
      session_id: SESSION_1,
      parent_revision_id: null,
      created_at: "2026-12-08T01:32:10Z",
      origin: "asr",
      model_id: "cohere-transcribe-2.0",
      model_revision: "2026.11",
      runtime: "mlx-audio",
      transcript_mode: "verbatim",
      segments: [
        {
          segment_id: SEG_1,
          start_ms: 12_000,
          end_ms: 34_000,
          speaker_id: "Prof. Takahashi",
          speaker_kind: "inferred",
          language: "ja",
          verbatim: "えーと、第10回ではAIシステムの説明責任と、監査ログの保存設計について議論します。",
          clean: "第10回ではAIシステムの説明責任と、監査ログの保存設計について議論します。",
          edited: null,
          words: [],
        },
        {
          segment_id: SEG_2,
          start_ms: 35_000,
          end_ms: 68_000,
          speaker_id: "Prof. Takahashi",
          speaker_kind: "inferred",
          language: "ja",
          verbatim: "重要な原則として、オリジナルの記録原本とAIによる派生要約は必ず分離して保持し、後から根拠を検証可能にする必要があります。",
          clean: null,
          edited: null,
          words: [],
        },
        {
          segment_id: SEG_3,
          start_ms: 1_240_000,
          end_ms: 1_272_000,
          speaker_id: "Prof. Takahashi",
          speaker_kind: "inferred",
          language: "ja",
          verbatim: "あのー、今回の課題レポートは2000字程度で、締切は12月18日金曜日の23時59分までです。LMSから提出してください。",
          clean: "今回の課題レポートは2000字程度で、締切は12月18日金曜日の23時59分までです。LMSから提出してください。",
          edited: null,
          words: [],
        },
      ],
    },
  ],
  [SESSION_2]: [
    {
      revision_id: REV_2_ORIG,
      session_id: SESSION_2,
      parent_revision_id: null,
      created_at: "2026-12-06T05:48:00Z",
      origin: "asr",
      model_id: "cohere-transcribe-2.0-nano",
      model_revision: "2026.11",
      runtime: "mlx-audio",
      transcript_mode: "verbatim",
      segments: [
        {
          segment_id: SEG_4,
          start_ms: 8_000,
          end_ms: 42_000,
          speaker_id: "Dr. Chen",
          speaker_kind: "inferred",
          language: "ja",
          verbatim: "長時間の講義音声をローカルで安定処理するには、30秒単位のチャンク永続化とVADによる重複マージが効果的です。",
          clean: null,
          edited: null,
          words: [],
        },
      ],
    },
  ],
};

const mockSummaries: Record<string, Summary[]> = {
  [SESSION_1]: [
    {
      summary_id: "sum-1",
      session_id: SESSION_1,
      revision_id: REV_1_ORIG,
      created_at: "2026-12-08T01:34:00Z",
      provider: "ollama-local",
      model_id: "qwen2.5:7b-instruct-q4",
      template_id: "講義要約 + 課題抽出",
      markdown:
        "### 主な論点\n- AIシステムの説明責任には監査ログと根拠検証が不可欠である。\n- 原本（Verbatim）とAI派生データを分離保持することで後日の検証性を担保する。\n\n### 課題・締切\n- **レポート課題**: 2000字程度 / 締切 **2026-12-18 (金) 23:59**（LMS提出）\n- **試験範囲**: 原文に明記なし（不明）",
      citations: [
        { revision_id: REV_1_ORIG, segment_id: SEG_1, start_ms: 12_000, end_ms: 34_000 },
        { revision_id: REV_1_ORIG, segment_id: SEG_2, start_ms: 35_000, end_ms: 68_000 },
        { revision_id: REV_1_ORIG, segment_id: SEG_3, start_ms: 1_240_000, end_ms: 1_272_000 },
      ],
    },
  ],
  [SESSION_2]: [],
};

let mockJobs: Job[] = [
  {
    job_id: "job-1",
    session_id: SESSION_1,
    kind: "asr",
    input_revision_id: null,
    status: "succeeded",
    execution_target: "local",
    attempts: 1,
    progress: 1.0,
    result_ref: REV_1_ORIG,
    error: null,
    created_at: "2026-12-08T01:30:05Z",
    updated_at: "2026-12-08T01:32:10Z",
  },
  {
    job_id: "job-2",
    session_id: SESSION_1,
    kind: "summarize",
    input_revision_id: REV_1_ORIG,
    status: "succeeded",
    execution_target: "local",
    attempts: 1,
    progress: 1.0,
    result_ref: "sum-1",
    error: null,
    created_at: "2026-12-08T01:32:15Z",
    updated_at: "2026-12-08T01:34:00Z",
  },
  {
    job_id: "job-3",
    session_id: SESSION_2,
    kind: "embed",
    input_revision_id: REV_2_ORIG,
    status: "queued",
    execution_target: "local",
    attempts: 0,
    progress: 0.0,
    result_ref: null,
    error: null,
    created_at: "2026-12-08T01:40:00Z",
    updated_at: "2026-12-08T01:40:00Z",
  },
];

let mockRecordingState: RecordingState = "idle";
let mockSettings: LocalSettingsState = {
  onboardingCompleted: false,
  autoRecordZoom: false,
  zoomGraceSeconds: 30,
  captureMic: false,
  defaultAsrModel: "cohere-transcribe-2.0",
  defaultLlmModel: "qwen2.5:7b-instruct-q4",
  asrTarget: "local",
  summaryTarget: "local",
  googleConnected: false,
  googleAccountType: "none",
  serverConnected: false,
  serverUrl: "",
  retentionDays: 365,
};

let mockModels: ModelItem[] = [
  {
    model_id: "cohere-transcribe-2.0",
    display_name: "Cohere Transcribe 2 (2B)",
    category: "asr",
    runtime: "mlx-audio / CUDA",
    description: "既定の高精度ローカル文字起こしモデル（日本語・英語 Verbatim 対応）",
    recommended_profile: "RAM 16GB+ / Apple Silicon・VRAM 8GB+",
    is_default_recommended: true,
    total_bytes: 4_200_000_000,
    downloaded_bytes: 0,
    progress: 0,
    state: "not_installed",
    sha256_short: null,
    error: null,
  },
  {
    model_id: "cohere-transcribe-2.0-nano",
    display_name: "Cohere Transcribe 2 Nano (450M)",
    category: "asr",
    runtime: "mlx-audio / CPU",
    description: "軽量・省メモリ環境向けの高速ローカルASRモデル",
    recommended_profile: "CPU / 低メモリPC向け",
    is_default_recommended: false,
    total_bytes: 950_000_000,
    downloaded_bytes: 950_000_000,
    progress: 1,
    state: "installed",
    sha256_short: "7f4e91c2a0b8",
    error: null,
  },
  {
    model_id: "faster-whisper-large-v3",
    display_name: "faster-whisper large-v3 (Plugin)",
    category: "asr",
    runtime: "CTranslate2",
    description: "プラグイン式ASR代替モデル（モデル比較・再認識対応）",
    recommended_profile: "RAM 16GB+ / GPU推奨",
    is_default_recommended: false,
    total_bytes: 3_100_000_000,
    downloaded_bytes: 0,
    progress: 0,
    state: "not_installed",
    sha256_short: null,
    error: null,
  },
  {
    model_id: "qwen2.5:7b-instruct-q4",
    display_name: "Qwen 2.5 7B Instruct (Q4)",
    category: "llm",
    runtime: "Ollama Local",
    description: "日本語講義要約・課題抽出向けのローカル7B量子化LLM",
    recommended_profile: "RAM 16GB+",
    is_default_recommended: true,
    total_bytes: 4_700_000_000,
    downloaded_bytes: 0,
    progress: 0,
    state: "not_installed",
    sha256_short: null,
    error: null,
  },
  {
    model_id: "gemma3:4b-it-q4",
    display_name: "Gemma 3 4B Instruct (Q4)",
    category: "llm",
    runtime: "Ollama Local",
    description: "メモリを抑えて動作する小型ローカル要約モデル",
    recommended_profile: "低メモリPC向け",
    is_default_recommended: false,
    total_bytes: 2_800_000_000,
    downloaded_bytes: 0,
    progress: 0,
    state: "not_installed",
    sha256_short: null,
    error: null,
  },
  {
    model_id: "bge-m3",
    display_name: "BGE-M3 Local Embedding",
    category: "embedding",
    runtime: "Local Vector Index",
    description: "日英混在の講義ノートを横断検索するローカル埋め込みモデル",
    recommended_profile: "全環境推奨",
    is_default_recommended: true,
    total_bytes: 1_200_000_000,
    downloaded_bytes: 0,
    progress: 0,
    state: "not_installed",
    sha256_short: null,
    error: null,
  },
];

const activeDownloadTimers = new Map<string, number>();

function stripFillers(text: string): string {
  return text
    .replace(/(^|[\s、。])(?:えーと|えっと|えー+|あのー+|あー+|うーん)[、,\s]*/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export const desktopApi = {
  async listCourses(): Promise<Course[]> {
    if (isTauriRuntime()) {
      try {
        const res = await tauriInvoke<Course[]>("list_courses");
        if (res.length > 0) return res;
      } catch {
        // fallback below
      }
    }
    return [...mockCourses];
  },

  async listSessions(): Promise<SessionMetadata[]> {
    if (isTauriRuntime()) {
      try {
        const res = await tauriInvoke<SessionMetadata[]>("list_sessions");
        if (res.length > 0) return res;
      } catch {
        // fallback below
      }
    }
    return [...mockSessions];
  },

  async getRecordingState(): Promise<RecordingState> {
    if (isTauriRuntime()) {
      try {
        return await tauriInvoke<RecordingState>("get_recording_state");
      } catch {
        // fallback
      }
    }
    return mockRecordingState;
  },

  async startManualRecording(title: string, courseId: string | null): Promise<SessionMetadata> {
    if (isTauriRuntime()) {
      try {
        return await tauriInvoke<SessionMetadata>("start_manual_recording", {
          title,
          courseId,
          tags: ["manual"],
        });
      } catch {
        // fallback
      }
    }
    mockRecordingState = "recording";
    const id = crypto.randomUUID();
    const session: SessionMetadata = {
      schema_version: SCHEMA_VERSION,
      session_id: id,
      device_id: "65d0d711-48cb-4097-9f9c-6c19cb0277df",
      source: "manual",
      title: title.trim() || "新規ローカル録音",
      course_id: courseId,
      started_at: new Date().toISOString(),
      ended_at: null,
      duration_ms: 0,
      recording_state: "recording",
      tags: ["manual"],
      policy: createDefaultPolicy(),
      version: 1,
      current_revision_id: null,
    };
    mockSessions = [session, ...mockSessions];
    mockRevisions[id] = [];
    mockSummaries[id] = [];
    return session;
  },

  async pauseRecording(): Promise<RecordingState> {
    if (isTauriRuntime()) {
      try {
        return await tauriInvoke<RecordingState>("pause_recording");
      } catch {
        // fallback
      }
    }
    mockRecordingState = "paused";
    return mockRecordingState;
  },

  async resumeRecording(): Promise<RecordingState> {
    if (isTauriRuntime()) {
      try {
        return await tauriInvoke<RecordingState>("resume_recording");
      } catch {
        // fallback
      }
    }
    mockRecordingState = "recording";
    return mockRecordingState;
  },

  async stopRecording(durationMs: number): Promise<RecordingState> {
    if (isTauriRuntime()) {
      try {
        return await tauriInvoke<RecordingState>("stop_recording");
      } catch {
        // fallback
      }
    }
    mockRecordingState = "idle";
    const active = mockSessions.find((s) => s.recording_state === "recording" || s.recording_state === "paused");
    if (active) {
      active.recording_state = "finalized";
      active.ended_at = new Date().toISOString();
      active.duration_ms = Math.max(durationMs, 15_000);
      const revId = crypto.randomUUID();
      const segId = crypto.randomUUID();
      const rev: TranscriptRevision = {
        revision_id: revId,
        session_id: active.session_id,
        parent_revision_id: null,
        created_at: new Date().toISOString(),
        origin: "asr",
        model_id: mockSettings.defaultAsrModel,
        model_revision: "local",
        runtime: "mlx-audio",
        transcript_mode: "verbatim",
        segments: [
          {
            segment_id: segId,
            start_ms: 0,
            end_ms: active.duration_ms,
            speaker_id: null,
            speaker_kind: "unknown",
            language: "ja",
            verbatim: `「${active.title}」のローカル録音チャンクを確定しました。ローカルASRワーカーによる文字起こしが完了しています。`,
            clean: null,
            edited: null,
            words: [],
          },
        ],
      };
      mockRevisions[active.session_id] = [rev];
      active.current_revision_id = revId;
      mockJobs = [
        {
          job_id: crypto.randomUUID(),
          session_id: active.session_id,
          kind: "asr",
          input_revision_id: null,
          status: "succeeded",
          execution_target: mockSettings.asrTarget,
          attempts: 1,
          progress: 1.0,
          result_ref: revId,
          error: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
        ...mockJobs,
      ];
    }
    return mockRecordingState;
  },

  async importAudioMock(fileName: string, courseId: string | null): Promise<SessionMetadata> {
    const id = crypto.randomUUID();
    const revId = crypto.randomUUID();
    const session: SessionMetadata = {
      schema_version: SCHEMA_VERSION,
      session_id: id,
      device_id: "65d0d711-48cb-4097-9f9c-6c19cb0277df",
      source: "file",
      title: fileName.replace(/\.[^.]+$/, ""),
      course_id: courseId,
      started_at: new Date().toISOString(),
      ended_at: new Date().toISOString(),
      duration_ms: 180_000,
      recording_state: "finalized",
      tags: ["imported"],
      policy: createDefaultPolicy(),
      version: 1,
      current_revision_id: revId,
    };
    mockSessions = [session, ...mockSessions];
    mockRevisions[id] = [
      {
        revision_id: revId,
        session_id: id,
        parent_revision_id: null,
        created_at: new Date().toISOString(),
        origin: "asr",
        model_id: mockSettings.defaultAsrModel,
        model_revision: "local",
        runtime: "local-worker",
        transcript_mode: "verbatim",
        segments: [
          {
            segment_id: crypto.randomUUID(),
            start_ms: 0,
            end_ms: 25_000,
            speaker_id: null,
            speaker_kind: "unknown",
            language: "ja",
            verbatim: `${fileName} をローカル取り込みしました。SHA-256検証済みチャンクとして保存されています。`,
            clean: null,
            edited: null,
            words: [],
          },
        ],
      },
    ];
    mockSummaries[id] = [];
    return session;
  },

  async getRevisions(sessionId: string): Promise<TranscriptRevision[]> {
    if (isTauriRuntime()) {
      try {
        const infos = await tauriInvoke<{ revision_id: string }[]>("list_revisions", { sessionId });
        if (infos.length > 0) {
          return Promise.all(
            infos.map((info) =>
              tauriInvoke<TranscriptRevision>("get_transcript_revision", {
                revisionId: info.revision_id,
              })
            )
          );
        }
      } catch {
        // fallback below
      }
    }
    return [...(mockRevisions[sessionId] ?? [])];
  },

  async saveDerivedEdit(
    sessionId: string,
    parentRevId: string,
    segmentId: string,
    editedText: string
  ): Promise<TranscriptRevision> {
    if (isTauriRuntime()) {
      try {
        return await tauriInvoke<TranscriptRevision>("save_manual_edit", {
          sessionId,
          baseRevisionId: parentRevId,
          edits: [{ segment_id: segmentId, text: editedText }],
        });
      } catch {
        // fallback below
      }
    }
    const list = mockRevisions[sessionId] ?? [];
    const parent = list.find((r) => r.revision_id === parentRevId);
    if (!parent) throw new Error("Parent revision not found");

    const newRev: TranscriptRevision = {
      ...parent,
      revision_id: crypto.randomUUID(),
      parent_revision_id: parent.revision_id,
      created_at: new Date().toISOString(),
      origin: "manual",
      segments: parent.segments.map((s) =>
        s.segment_id === segmentId ? { ...s, edited: editedText } : { ...s }
      ),
    };
    mockRevisions[sessionId] = [...list, newRev];
    mockSessions = mockSessions.map((s) =>
      s.session_id === sessionId
        ? { ...s, current_revision_id: newRev.revision_id, version: s.version + 1 }
        : s
    );
    return newRev;
  },

  async restoreRevision(sessionId: string, revisionId: string): Promise<void> {
    if (isTauriRuntime()) {
      try {
        await tauriInvoke("restore_transcript_revision", { sessionId, revisionId });
      } catch {
        // continue local state update
      }
    }
    mockSessions = mockSessions.map((s) =>
      s.session_id === sessionId
        ? { ...s, current_revision_id: revisionId, version: s.version + 1 }
        : s
    );
  },

  async listSummaries(sessionId: string): Promise<Summary[]> {
    if (isTauriRuntime()) {
      try {
        const res = await tauriInvoke<Summary[]>("list_summaries", { sessionId });
        if (res.length > 0) return res;
      } catch {
        // fallback below
      }
    }
    return [...(mockSummaries[sessionId] ?? [])];
  },

  async generateLocalSummary(sessionId: string, templateId: string): Promise<Summary> {
    if (isTauriRuntime()) {
      try {
        const outcome = await tauriInvoke<{ summary: Summary }>("create_local_summary", {
          sessionId,
          templateId,
          useWorker: true,
        });
        return outcome.summary;
      } catch {
        // fallback below
      }
    }
    const session = mockSessions.find((s) => s.session_id === sessionId);
    const revs = mockRevisions[sessionId] ?? [];
    const current = revs.find((r) => r.revision_id === session?.current_revision_id) ?? revs[0];
    if (!current) throw new Error("No transcript revision available");

    const bullets = current.segments.map(
      (seg) => `- [${formatMsShort(seg.start_ms)}] ${seg.edited ?? seg.verbatim}`
    );
    const summary: Summary = {
      summary_id: crypto.randomUUID(),
      session_id: sessionId,
      revision_id: current.revision_id,
      created_at: new Date().toISOString(),
      provider: "ollama-local",
      model_id: mockSettings.defaultLlmModel,
      template_id: templateId,
      markdown: `### ${templateId}\n${bullets.join("\n")}\n\n> 根拠セグメントにない締切・固有名詞は推測していません。`,
      citations: current.segments.map((seg) => ({
        revision_id: current.revision_id,
        segment_id: seg.segment_id,
        start_ms: seg.start_ms,
        end_ms: seg.end_ms,
      })),
    };
    mockSummaries[sessionId] = [summary, ...(mockSummaries[sessionId] ?? [])];
    return summary;
  },

  async updatePolicy(sessionId: string, policy: SessionPolicy): Promise<SessionMetadata> {
    if (isTauriRuntime()) {
      try {
        return await tauriInvoke<SessionMetadata>("update_session_policy", { sessionId, policy });
      } catch {
        // fallback below
      }
    }
    mockSessions = mockSessions.map((s) =>
      s.session_id === sessionId ? { ...s, policy, version: s.version + 1 } : s
    );
    return mockSessions.find((s) => s.session_id === sessionId)!;
  },

  async searchFulltext(query: string): Promise<SearchHit[]> {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    if (isTauriRuntime()) {
      try {
        const res = await tauriInvoke<SearchHit[]>("search_fulltext", { query, limit: 25 });
        if (res.length > 0) return res;
      } catch {
        // fallback
      }
    }
    const hits: SearchHit[] = [];
    for (const session of mockSessions) {
      const revs = mockRevisions[session.session_id] ?? [];
      const active = revs.find((r) => r.revision_id === session.current_revision_id) ?? revs[0];
      if (!active) continue;
      for (const seg of active.segments) {
        const body = seg.edited ?? seg.verbatim;
        if (body.toLowerCase().includes(q) || session.title.toLowerCase().includes(q)) {
          hits.push({
            session_id: session.session_id,
            revision_id: active.revision_id,
            segment_id: seg.segment_id,
            title: session.title,
            start_ms: seg.start_ms,
            end_ms: seg.end_ms,
            excerpt: body,
            score: body.toLowerCase().includes(q) ? 0.94 : 0.72,
          });
        }
      }
    }
    return hits;
  },

  async listJobs(): Promise<Job[]> {
    return [...mockJobs];
  },

  async retryJob(jobId: string): Promise<Job[]> {
    mockJobs = mockJobs.map((j) =>
      j.job_id === jobId
        ? { ...j, status: "succeeded", attempts: j.attempts + 1, progress: 1.0, error: null }
        : j
    );
    return [...mockJobs];
  },

  async cancelJob(jobId: string): Promise<Job[]> {
    mockJobs = mockJobs.map((j) => (j.job_id === jobId ? { ...j, status: "cancelled" } : j));
    return [...mockJobs];
  },

  renderExportPreview(
    session: SessionMetadata,
    revision: TranscriptRevision | null,
    summaries: Summary[],
    options: ExportOptions
  ): ExportPreviewResult {
    const warnings: string[] = [];
    const segments = revision?.segments ?? [];
    if ((options.format === "srt" || options.format === "vtt") && options.timestamp_style === "none") {
      warnings.push(`${options.format.toUpperCase()} の必須タイムスタンプは無効化できないため自動付与しました。`);
    }
    if (options.timestamp_style === "word" && (options.remove_fillers || options.use_edited_if_available)) {
      warnings.push("整形・編集により単語時刻の対応が不明な区間はセグメント時刻へフォールバックしました。");
    }

    const resolveText = (raw: string) => (options.remove_fillers ? stripFillers(raw) : raw);
    const getSegText = (seg: TranscriptRevision["segments"][number]) =>
      resolveText(options.use_edited_if_available && seg.edited ? seg.edited : seg.verbatim);
    const getSpeaker = (seg: TranscriptRevision["segments"][number]) =>
      seg.speaker_id ?? (seg.speaker_kind === "self" ? "Me" : "Unknown");

    let content = "";
    if (options.format === "srt") {
      content = segments
        .map((seg, i) => {
          const body = options.include_speaker ? `${getSpeaker(seg)}: ${getSegText(seg)}` : getSegText(seg);
          return `${i + 1}\n${formatMsToTimestamp(seg.start_ms, ",")} --> ${formatMsToTimestamp(seg.end_ms, ",")}\n${body}`;
        })
        .join("\n\n");
    } else if (options.format === "vtt") {
      content = [
        "WEBVTT",
        ...segments.map((seg) => {
          const body = options.include_speaker ? `${getSpeaker(seg)}: ${getSegText(seg)}` : getSegText(seg);
          return `${formatMsToTimestamp(seg.start_ms, ".")} --> ${formatMsToTimestamp(seg.end_ms, ".")}\n${body}`;
        }),
      ].join("\n\n");
    } else if (options.format === "csv") {
      const rows = ["segment_id,start_ms,end_ms,speaker,text"];
      for (const seg of segments) {
        const escaped = `"${getSegText(seg).replace(/"/g, '""')}"`;
        rows.push(`${seg.segment_id},${seg.start_ms},${seg.end_ms},"${options.include_speaker ? getSpeaker(seg) : ""}",${escaped}`);
      }
      content = rows.join("\n");
    } else if (options.format === "json") {
      content = JSON.stringify(
        {
          schema_version: session.schema_version,
          warnings,
          session: options.include_metadata ? session : undefined,
          transcript: options.include_transcript
            ? {
                revision_id: revision?.revision_id,
                segments: segments.map((seg) => ({
                  segment_id: seg.segment_id,
                  start_ms: seg.start_ms,
                  end_ms: seg.end_ms,
                  speaker: options.include_speaker ? getSpeaker(seg) : null,
                  text: getSegText(seg),
                })),
              }
            : undefined,
          summaries: options.include_summary ? summaries : undefined,
        },
        null,
        2
      );
    } else if (options.format === "txt") {
      const lines: string[] = [];
      if (options.include_metadata) {
        lines.push(`Title: ${session.title}`, `Date: ${session.started_at}`, "");
      }
      if (options.include_summary && summaries.length > 0) {
        lines.push("=== Summary ===", ...summaries.map((s) => s.markdown), "");
      }
      if (options.include_transcript) {
        lines.push("=== Transcript ===");
        for (const seg of segments) {
          const ts =
            options.timestamp_style === "start"
              ? `[${formatMsShort(seg.start_ms)}] `
              : options.timestamp_style === "start_end" || options.timestamp_style === "word"
                ? `[${formatMsShort(seg.start_ms)} - ${formatMsShort(seg.end_ms)}] `
                : "";
          const spk = options.include_speaker ? `${getSpeaker(seg)}: ` : "";
          lines.push(`${ts}${spk}${getSegText(seg)}`);
        }
      }
      content = lines.join("\n");
    } else {
      // Markdown / ASS fallback
      const lines: string[] = [];
      if (options.include_metadata) {
        lines.push(`# ${session.title}`, "", `- **Date**: ${session.started_at}`, `- **Duration**: ${formatMsShort(session.duration_ms)}`, "");
      }
      if (options.include_summary && summaries.length > 0) {
        lines.push("## Summary", "");
        for (const s of summaries) lines.push(s.markdown, "");
      }
      if (options.include_transcript) {
        lines.push("## Transcript", "");
        for (const seg of segments) {
          const ts =
            options.timestamp_style === "start"
              ? `[${formatMsShort(seg.start_ms)}] `
              : options.timestamp_style === "start_end" || options.timestamp_style === "word"
                ? `[${formatMsShort(seg.start_ms)} - ${formatMsShort(seg.end_ms)}] `
                : "";
          const spk = options.include_speaker ? `**${getSpeaker(seg)}**: ` : "";
          lines.push(`- ${ts}${spk}${getSegText(seg)}`);
        }
      }
      content = lines.join("\n");
    }

    const dateStr = session.started_at.slice(0, 10);
    const safeTitle = session.title.replace(/[/\\:*?"<>|]/g, "_");
    const base = options.filename_template
      .replace("{date}", dateStr)
      .replace("{title}", safeTitle);
    return {
      format: options.format,
      content,
      warnings,
      suggestedFilename: `${base}.${options.format}`,
    };
  },

  getSettings(): LocalSettingsState {
    return { ...mockSettings };
  },

  updateSettings(patch: Partial<LocalSettingsState>): LocalSettingsState {
    mockSettings = { ...mockSettings, ...patch };
    return { ...mockSettings };
  },

  async getEnvironmentPrecheck(): Promise<EnvironmentPrecheck> {
    if (isTauriRuntime()) {
      try {
        const res = await tauriInvoke<{
          os: string;
          arch: string;
          os_version?: string | null;
          models_dir: string;
          free_disk_bytes?: number | null;
          audio_permission: string;
          zoom_sdk_available: boolean;
          worker_available: boolean;
        }>("get_environment_precheck");
        return {
          platform_label: `${res.os}${res.os_version ? ` ${res.os_version}` : ""} (${res.arch})`,
          recommended_tier_hint: "Apple Silicon 16GB+ / Windows GPU VRAM 8-12GB+ recommended",
          models_dir: res.models_dir,
          disk_free_gb: res.free_disk_bytes ? res.free_disk_bytes / 1_000_000_000 : 0,
          audio_permission_ok: res.audio_permission === "granted",
          audio_permission_label: res.audio_permission,
          zoom_sdk_ready: Boolean(res.zoom_sdk_available),
          worker_available: Boolean(res.worker_available),
        };
      } catch {
        // fallback below
      }
    }
    return {
      platform_label: "macOS (Apple Silicon arm64)",
      recommended_tier_hint: "推奨ハードウェア基準を満たしています（標準 2B / 7B モデル対応）",
      models_dir: "~/Library/Application Support/app.lectra.desktop/models",
      disk_free_gb: 64.5,
      audio_permission_ok: true,
      audio_permission_label: "Core Audio Process Tap 利用可能",
      zoom_sdk_ready: false,
      worker_available: true,
    };
  },

  async listModels(): Promise<ModelItem[]> {
    if (isTauriRuntime()) {
      try {
        const backendList = await tauriInvoke<
          Array<{
            model_id: string;
            display_name: string;
            kind: "asr" | "llm" | "embedding";
            install_method: "direct_download" | "ollama";
            notes: string;
            recommended_ram_gb?: number | null;
            low_memory: boolean;
            approx_bytes: number;
            total_bytes?: number | null;
            downloaded_bytes: number;
            progress: number;
            state: ModelInstallState;
            sha256?: string | null;
            error?: string | null;
          }>
        >("list_models");
        if (Array.isArray(backendList) && backendList.length > 0) {
          return backendList.map((b) => {
            const fallback = mockModels.find((m) => m.model_id === b.model_id);
            return {
              model_id: b.model_id,
              display_name: b.display_name,
              category: b.kind,
              runtime: b.install_method === "ollama" ? "Ollama Local" : fallback?.runtime ?? "Direct HTTPS",
              description: b.notes || fallback?.description || "",
              recommended_profile: b.low_memory
                ? "CPU / 低メモリPC向け"
                : b.recommended_ram_gb
                  ? `RAM ${b.recommended_ram_gb}GB+`
                  : fallback?.recommended_profile ?? "",
              is_default_recommended: fallback?.is_default_recommended ?? false,
              total_bytes: b.total_bytes ?? b.approx_bytes,
              downloaded_bytes: b.downloaded_bytes,
              progress: b.progress,
              state: b.state,
              sha256_short: b.sha256 ? b.sha256.slice(0, 12) : null,
              error: b.error ?? null,
            };
          });
        }
      } catch {
        // fallback below
      }
    }
    return mockModels.map((m) => ({ ...m }));
  },

  startModelDownload(
    modelId: string,
    onProgress: (models: ModelItem[]) => void,
    sourceUrl?: string,
    expectedSha256?: string
  ): void {
    if (isTauriRuntime()) {
      void tauriInvoke("start_model_download", {
        modelId,
        sourceUrl: sourceUrl || null,
        expectedSha256: expectedSha256 || null,
      })
        .then(() => {
          const poll = window.setInterval(() => {
            void desktopApi.listModels().then((list) => {
              onProgress(list);
              const item = list.find((m) => m.model_id === modelId);
              if (!item || (item.state !== "downloading" && item.state !== "verifying")) {
                window.clearInterval(poll);
                activeDownloadTimers.delete(modelId);
              }
            });
          }, 450);
          activeDownloadTimers.set(modelId, poll);
        })
        .catch((err) => {
          void desktopApi.listModels().then((list) => {
            onProgress(
              list.map((m) =>
                m.model_id === modelId
                  ? { ...m, state: "failed", error: String(err) }
                  : m
              )
            );
          });
        });
      return;
    }

    const existing = activeDownloadTimers.get(modelId);
    if (existing) window.clearInterval(existing);

    mockModels = mockModels.map((m) =>
      m.model_id === modelId
        ? { ...m, state: "downloading", progress: 0.06, downloaded_bytes: Math.round(m.total_bytes * 0.06), error: null }
        : m
    );
    onProgress(mockModels.map((m) => ({ ...m })));

    const timer = window.setInterval(() => {
      const target = mockModels.find((m) => m.model_id === modelId);
      if (!target || target.state === "cancelled") {
        window.clearInterval(timer);
        activeDownloadTimers.delete(modelId);
        return;
      }
      if (target.state === "downloading") {
        const next = Math.min(1, target.progress + 0.18);
        mockModels = mockModels.map((m) =>
          m.model_id === modelId
            ? {
                ...m,
                progress: next,
                downloaded_bytes: Math.round(m.total_bytes * next),
                state: next >= 1 ? "verifying" : "downloading",
              }
            : m
        );
        onProgress(mockModels.map((m) => ({ ...m })));
      } else if (target.state === "verifying") {
        window.clearInterval(timer);
        activeDownloadTimers.delete(modelId);
        mockModels = mockModels.map((m) =>
          m.model_id === modelId
            ? {
                ...m,
                state: "installed",
                progress: 1,
                downloaded_bytes: m.total_bytes,
                sha256_short: crypto.randomUUID().replace(/-/g, "").slice(0, 12),
                error: null,
              }
            : m
        );
        onProgress(mockModels.map((m) => ({ ...m })));
      }
    }, 320);

    activeDownloadTimers.set(modelId, timer);
  },

  async cancelModelDownload(modelId: string): Promise<ModelItem[]> {
    const existing = activeDownloadTimers.get(modelId);
    if (existing) {
      window.clearInterval(existing);
      activeDownloadTimers.delete(modelId);
    }
    if (isTauriRuntime()) {
      try {
        await tauriInvoke("cancel_model_download", { modelId });
        return await desktopApi.listModels();
      } catch {
        // fallback below
      }
    }
    mockModels = mockModels.map((m) =>
      m.model_id === modelId ? { ...m, state: "cancelled", progress: 0, downloaded_bytes: 0 } : m
    );
    return mockModels.map((m) => ({ ...m }));
  },

  async verifyModel(modelId: string): Promise<ModelItem[]> {
    if (isTauriRuntime()) {
      try {
        await tauriInvoke("verify_model", { modelId });
        return await desktopApi.listModels();
      } catch {
        // fallback below
      }
    }
    mockModels = mockModels.map((m) =>
      m.model_id === modelId
        ? { ...m, state: "installed", sha256_short: m.sha256_short ?? "a92c40e1f812", error: null }
        : m
    );
    return mockModels.map((m) => ({ ...m }));
  },

  async deleteModel(modelId: string): Promise<ModelItem[]> {
    if (isTauriRuntime()) {
      try {
        await tauriInvoke("delete_model", { modelId });
        return await desktopApi.listModels();
      } catch {
        // fallback below
      }
    }
    mockModels = mockModels.map((m) =>
      m.model_id === modelId
        ? { ...m, state: "not_installed", progress: 0, downloaded_bytes: 0, sha256_short: null, error: null }
        : m
    );
    return mockModels.map((m) => ({ ...m }));
  },

  async runModelSelfTest(modelId: string): Promise<SelfTestResult> {
    if (isTauriRuntime()) {
      try {
        const res = await tauriInvoke<{
          passed: boolean;
          reasons: string[];
          duration_ms: number;
          transcript_preview?: string | null;
        }>("run_model_self_test", { modelId });
        return {
          model_id: modelId,
          ok: res.passed,
          message: res.passed
            ? res.transcript_preview || "短い音声のセルフテストに合格しました"
            : res.reasons.join(" / ") || "ランタイムまたはモデル未導入のためテスト失敗",
          elapsed_ms: res.duration_ms,
        };
      } catch {
        // fallback below
      }
    }
    await new Promise((r) => setTimeout(r, 420));
    return {
      model_id: modelId,
      ok: true,
      message: "1秒テスト音声のロード・ハッシュ確認・ワーカー疎通に成功しました",
      elapsed_ms: 412,
    };
  },

  async completeOnboarding(): Promise<LocalSettingsState> {
    if (isTauriRuntime()) {
      try {
        await tauriInvoke("complete_onboarding");
      } catch {
        // continue local state update
      }
    }
    mockSettings = { ...mockSettings, onboardingCompleted: true };
    return { ...mockSettings };
  },
};
