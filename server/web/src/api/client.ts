import {
  Device,
  Job,
  SCHEMA_VERSION,
  SearchHit,
  ServerCapabilities,
  SessionMetadata,
  createDefaultPolicy,
} from "@lectra/schema";

export interface AuditEntry {
  id: string;
  timestamp: string;
  client: string;
  tool_or_action: string;
  target_id: string;
  result_count: number;
  outcome: "allowed" | "denied";
}

export interface ServerWorkerInfo {
  worker_id: string;
  kind: "cpu" | "gpu";
  host: string;
  models: string[];
  status: "online" | "offline";
  last_heartbeat: string;
}

export interface ServerDashboardSnapshot {
  live: boolean;
  capabilities: ServerCapabilities;
  devices: Device[];
  sessions: SessionMetadata[];
  jobs: Job[];
  workers: ServerWorkerInfo[];
  auditLogs: AuditEntry[];
  storageUsedMb: number;
  lastBackupAt: string;
}

const DEMO_SNAPSHOT: ServerDashboardSnapshot = {
  live: false,
  capabilities: {
    api_version: "1.0",
    schema_version: SCHEMA_VERSION,
    features: {
      sync: true,
      remote_asr: true,
      remote_summarize: true,
      search: true,
      mcp: true,
      drive_sync: false,
    },
    models: {
      asr: ["cohere-transcribe-2.0", "cohere-transcribe-2.0-nano"],
      llm: ["qwen2.5:7b-instruct-q4"],
      embedding: ["bge-m3", "local-trigram-hash-128d"],
    },
    limits: { max_audio_chunk_bytes: 67_108_864 },
  },
  devices: [
    {
      device_id: "65d0d711-48cb-4097-9f9c-6c19cb0277df",
      name: "MacBook Pro (Apple Silicon)",
      platform: "macos",
      created_at: "2026-11-12T08:00:00Z",
      last_seen_at: "2026-12-08T01:45:00Z",
      revoked_at: null,
    },
    {
      device_id: "78e1e822-59dc-4108-af0d-7d20dc1388e0",
      name: "Windows Workstation (RTX 4070 Ti)",
      platform: "windows",
      created_at: "2026-11-20T12:00:00Z",
      last_seen_at: "2026-12-07T16:10:00Z",
      revoked_at: null,
    },
  ],
  sessions: [
    {
      schema_version: SCHEMA_VERSION,
      session_id: "a19cbf88-d61b-4ed5-9781-8794a9112ca5",
      device_id: "65d0d711-48cb-4097-9f9c-6c19cb0277df",
      source: "zoom",
      title: "科学技術社会論 第10回 — AIガバナンスと説明責任",
      course_id: "c1111111-1111-4111-8111-111111111111",
      started_at: "2026-12-08T00:00:00Z",
      ended_at: "2026-12-08T01:30:00Z",
      duration_ms: 5_400_000,
      recording_state: "finalized",
      tags: ["lecture", "governance"],
      policy: {
        ...createDefaultPolicy(),
        server_sync_allowed: true,
        remote_transcript_allowed: true,
        remote_summary_allowed: true,
        mcp_allowed: true,
      },
      version: 2,
      current_revision_id: "r1111111-1111-4111-8111-111111111111",
    },
    {
      schema_version: SCHEMA_VERSION,
      session_id: "b28dce99-e72c-4fe6-8892-9805b0223db6",
      device_id: "78e1e822-59dc-4108-af0d-7d20dc1388e0",
      source: "manual",
      title: "音声情報処理特論 第9回 — ローカルASRとVAD分割設計",
      course_id: "c2222222-2222-4222-8222-222222222222",
      started_at: "2026-12-06T04:15:00Z",
      ended_at: "2026-12-06T05:45:00Z",
      duration_ms: 5_400_000,
      recording_state: "finalized",
      tags: ["speech", "vad"],
      policy: {
        ...createDefaultPolicy(),
        server_sync_allowed: true,
        remote_transcript_allowed: true,
        mcp_allowed: false,
      },
      version: 1,
      current_revision_id: "r2222222-2222-4222-8222-222222222222",
    },
  ],
  jobs: [
    {
      job_id: "srv-job-1",
      session_id: "a19cbf88-d61b-4ed5-9781-8794a9112ca5",
      kind: "embed",
      input_revision_id: "r1111111-1111-4111-8111-111111111111",
      status: "succeeded",
      attempts: 1,
      progress: 1.0,
      result_ref: "idx-bge-m3",
      error: null,
    },
    {
      job_id: "srv-job-2",
      session_id: "b28dce99-e72c-4fe6-8892-9805b0223db6",
      kind: "asr",
      input_revision_id: null,
      status: "queued",
      attempts: 0,
      progress: 0.0,
      result_ref: null,
      error: null,
    },
  ],
  workers: [
    {
      worker_id: "worker-minipc-cpu",
      kind: "cpu",
      host: "ryzen-6900hx-host",
      models: ["cohere-transcribe-2.0-nano", "bge-m3"],
      status: "online",
      last_heartbeat: "2026-12-08T01:48:00Z",
    },
    {
      worker_id: "worker-mainpc-gpu",
      kind: "gpu",
      host: "rtx4070ti-desktop",
      models: ["cohere-transcribe-2.0", "qwen2.5:7b-instruct-q4"],
      status: "offline",
      last_heartbeat: "2026-12-07T16:05:00Z",
    },
  ],
  auditLogs: [
    {
      id: "aud-1",
      timestamp: "2026-12-08T01:42:10Z",
      client: "mcp-claude-desktop",
      tool_or_action: "mcp:search",
      target_id: "a19cbf88-d61b-4ed5-9781-8794a9112ca5",
      result_count: 2,
      outcome: "allowed",
    },
    {
      id: "aud-2",
      timestamp: "2026-12-08T01:43:02Z",
      client: "mcp-claude-desktop",
      tool_or_action: "mcp:fetch",
      target_id: "b28dce99-e72c-4fe6-8892-9805b0223db6",
      result_count: 0,
      outcome: "denied",
    },
  ],
  storageUsedMb: 1420,
  lastBackupAt: "2026-12-08T00:00:00Z",
};

export const serverApi = {
  async loadSnapshot(token?: string): Promise<ServerDashboardSnapshot> {
    try {
      const headers: HeadersInit = token ? { Authorization: `Bearer ${token}` } : {};
      const capRes = await fetch("/v1/capabilities", { headers });
      if (!capRes.ok) throw new Error("API unavailable");
      const capabilities = (await capRes.json()) as ServerCapabilities;
      const [sessRes, devRes] = await Promise.all([
        fetch("/v1/sessions", { headers }),
        fetch("/v1/devices", { headers }),
      ]);
      const sessions = sessRes.ok ? ((await sessRes.json()).items ?? DEMO_SNAPSHOT.sessions) : DEMO_SNAPSHOT.sessions;
      const devices = devRes.ok ? ((await devRes.json()).items ?? DEMO_SNAPSHOT.devices) : DEMO_SNAPSHOT.devices;
      return {
        ...DEMO_SNAPSHOT,
        live: true,
        capabilities,
        sessions,
        devices,
      };
    } catch {
      return structuredClone(DEMO_SNAPSHOT);
    }
  },

  async search(query: string, sessions: SessionMetadata[], token?: string): Promise<SearchHit[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    try {
      const res = await fetch("/v1/search", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ query: trimmed, mode: "hybrid", limit: 20 }),
      });
      if (res.ok) {
        const data = await res.json();
        return data.results ?? [];
      }
    } catch {
      // offline fallback below
    }
    const q = trimmed.toLowerCase();
    return sessions
      .filter((s) => s.title.toLowerCase().includes(q) || s.tags.some((t) => t.toLowerCase().includes(q)))
      .map((s) => ({
        session_id: s.session_id,
        revision_id: s.current_revision_id ?? "none",
        segment_id: `seg-${s.session_id.slice(0, 8)}`,
        title: s.title,
        start_ms: 12_000,
        end_ms: 34_000,
        excerpt: `${s.title} — 同期済みテキストからのヒット（デモ表示）`,
        score: 0.91,
      }));
  },
};
