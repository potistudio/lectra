import {
  Device,
  Job,
  SCHEMA_VERSION,
  SearchHit,
  ServerCapabilities,
  SessionMetadata,
  createDefaultPolicy,
} from "@lectra/schema";

import { getMessages, type Locale } from "../i18n";

export interface AuditEntry {
  id: string;
  timestamp: string;
  client: string;
  tool_or_action: string;
  target_id: string;
  result_count: number;
  outcome: "allowed" | "denied" | "unknown";
}

export interface ServerWorkerInfo {
  worker_id: string;
  accelerator: string;
  kinds: string[];
  runtimes: string[];
  max_parallel: number;
  status: string;
  last_heartbeat?: string | null;
}

export interface ServerDashboardSnapshot {
  live: boolean;
  authError: string | null;
  capabilities: ServerCapabilities;
  devices: Device[];
  sessions: SessionMetadata[];
  jobs: Job[];
  workers: ServerWorkerInfo[];
  auditLogs: AuditEntry[];
  storageUsedMb: number;
  lastBackupAt: string;
}

const TOKEN_STORAGE_KEY = "lectra_server_bearer_token";

export function getSavedToken(): string {
  if (typeof window === "undefined") return "";
  return window.sessionStorage.getItem(TOKEN_STORAGE_KEY) ?? "";
}

export function saveToken(token: string): void {
  if (typeof window === "undefined") return;
  const trimmed = token.trim();
  if (trimmed) {
    window.sessionStorage.setItem(TOKEN_STORAGE_KEY, trimmed);
  } else {
    window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
  }
}

const DEMO_SNAPSHOT: ServerDashboardSnapshot = {
  live: false,
  authError: null,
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
      name: "MacBook Pro (Demo)",
      platform: "macos",
      created_at: "2026-11-12T08:00:00Z",
      last_seen_at: "2026-12-08T01:45:00Z",
      revoked_at: null,
    },
  ],
  sessions: [
    {
      schema_version: SCHEMA_VERSION,
      session_id: "a19cbf88-d61b-4ed5-9781-8794a9112ca5",
      device_id: "65d0d711-48cb-4097-9f9c-6c19cb0277df",
      source: "zoom",
      title: "",
      course_id: "c1111111-1111-4111-8111-111111111111",
      started_at: "2026-12-08T00:00:00Z",
      ended_at: "2026-12-08T01:30:00Z",
      duration_ms: 5_400_000,
      recording_state: "finalized",
      tags: ["lecture", "demo"],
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
  ],
  jobs: [],
  workers: [
    {
      worker_id: "worker-demo-cpu",
      accelerator: "cpu",
      kinds: ["asr", "embed"],
      runtimes: ["local"],
      max_parallel: 1,
      status: "online",
      last_heartbeat: "2026-12-08T01:48:00Z",
    },
  ],
  auditLogs: [],
  storageUsedMb: 0,
  lastBackupAt: "-",
};

function authHeaders(token: string, json = false): HeadersInit {
  const h: Record<string, string> = {};
  if (token.trim()) h.Authorization = `Bearer ${token.trim()}`;
  if (json) h["Content-Type"] = "application/json";
  return h;
}

async function parseError(res: Response): Promise<string> {
  try {
    const body = await res.json();
    return body?.error?.message ?? body?.detail ?? `HTTP ${res.status}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

function fillToken(template: string, token: string, value: string): string {
  return template.replace(token, () => value);
}

function localizeDemoSnapshot(snapshot: ServerDashboardSnapshot, locale: Locale): ServerDashboardSnapshot {
  const msgs = getMessages(locale);
  return {
    ...snapshot,
    sessions: snapshot.sessions.map((s) => ({ ...s, title: msgs.demoSessionTitle })),
  };
}

export const serverApi = {
  demoSnapshot(locale: Locale = "ja"): ServerDashboardSnapshot {
    return localizeDemoSnapshot(structuredClone(DEMO_SNAPSHOT), locale);
  },

  async loadSnapshot(token: string, locale: Locale = "ja"): Promise<ServerDashboardSnapshot> {
    const msgs = getMessages(locale);
    if (!token.trim()) {
      return {
        ...localizeDemoSnapshot(structuredClone(DEMO_SNAPSHOT), locale),
        live: false,
        authError: msgs.errors.tokenRequired,
      };
    }

    const headers = authHeaders(token);
    const capRes = await fetch("/v1/capabilities", { headers });
    if (!capRes.ok) {
      throw new Error(fillToken(msgs.errors.authOrConnection, "{detail}", await parseError(capRes)));
    }
    const capData = await capRes.json();

    const [sessRes, devRes, jobRes, auditRes, statsRes] = await Promise.all([
      fetch("/v1/sessions?limit=100", { headers }),
      fetch("/v1/devices", { headers }),
      fetch("/v1/jobs?limit=50", { headers }),
      fetch("/v1/audit-logs?limit=50", { headers }),
      fetch("/v1/admin/stats", { headers }),
    ]);

    if (!sessRes.ok) throw new Error(fillToken(msgs.errors.sessionsFetchFailed, "{detail}", await parseError(sessRes)));
    if (!devRes.ok) throw new Error(fillToken(msgs.errors.devicesFetchFailed, "{detail}", await parseError(devRes)));

    const sessionsJson = await sessRes.json();
    const devicesJson = await devRes.json();
    const jobsJson = jobRes.ok ? await jobRes.json() : { items: [] };
    const auditJson = auditRes.ok ? await auditRes.json() : { items: [] };
    const statsJson = statsRes.ok ? await statsRes.json() : null;

    const rawWorkers: unknown[] = Array.isArray(capData.workers) ? capData.workers : [];
    const workers: ServerWorkerInfo[] = rawWorkers.map((w: any, i: number) => ({
      worker_id: String(w.worker_id ?? w.id ?? `worker-${i + 1}`),
      accelerator: String(w.accelerator ?? w.kind ?? "cpu"),
      kinds: Array.isArray(w.kinds) ? w.kinds : [],
      runtimes: Array.isArray(w.runtimes) ? w.runtimes : [],
      max_parallel: Number(w.max_parallel ?? 1),
      status: String(w.status ?? "online"),
      last_heartbeat: w.last_heartbeat ?? null,
    }));

    const rawAudits: unknown[] = Array.isArray(auditJson.items) ? auditJson.items : [];
    const auditLogs: AuditEntry[] = rawAudits.map((a: any, idx: number) => ({
      id: String(a.id ?? a.audit_id ?? `aud-${idx}`),
      timestamp: String(a.created_at ?? a.timestamp ?? ""),
      client: String(a.client ?? a.principal ?? "unknown"),
      tool_or_action: String(a.tool_name ?? a.tool_or_action ?? a.action ?? ""),
      target_id: String(a.target_id ?? "-"),
      result_count: Number(a.result_count ?? 0),
      outcome:
        a.outcome === "denied" ? "denied" : a.outcome === "allowed" ? "allowed" : "unknown",
    }));

    return {
      live: true,
      authError: null,
      capabilities: capData as ServerCapabilities,
      devices: Array.isArray(devicesJson.items) ? devicesJson.items : devicesJson,
      sessions: Array.isArray(sessionsJson.items) ? sessionsJson.items : sessionsJson,
      jobs: Array.isArray(jobsJson.items) ? jobsJson.items : [],
      workers,
      auditLogs,
      storageUsedMb: statsJson?.total_audio_bytes ? statsJson.total_audio_bytes / (1024 * 1024) : 0,
      lastBackupAt: statsJson?.last_backup_at ?? "-",
    };
  },

  async createPairingCode(token: string, locale: Locale = "ja"): Promise<{ code: string; expires_at: string }> {
    const res = await fetch("/v1/devices/pairing-codes", {
      method: "POST",
      headers: authHeaders(token, true),
      body: JSON.stringify({}),
    });
    if (!res.ok) throw new Error(fillToken(getMessages(locale).errors.pairingCodeFailed, "{detail}", await parseError(res)));
    return res.json();
  },

  async revokeDevice(token: string, deviceId: string, locale: Locale = "ja"): Promise<void> {
    const res = await fetch(`/v1/devices/${encodeURIComponent(deviceId)}`, {
      method: "DELETE",
      headers: authHeaders(token),
    });
    if (!res.ok && res.status !== 204) {
      throw new Error(fillToken(getMessages(locale).errors.revokeFailed, "{detail}", await parseError(res)));
    }
  },

  async setSessionMcpAllowed(token: string, sessionId: string, mcpAllowed: boolean, locale: Locale = "ja"): Promise<SessionMetadata> {
    const res = await fetch(`/v1/sessions/${encodeURIComponent(sessionId)}/mcp`, {
      method: "PATCH",
      headers: authHeaders(token, true),
      body: JSON.stringify({ mcp_allowed: mcpAllowed }),
    });
    if (!res.ok) throw new Error(fillToken(getMessages(locale).errors.mcpUpdateFailed, "{detail}", await parseError(res)));
    return res.json();
  },

  async search(query: string, token: string, live: boolean, sessions: SessionMetadata[], locale: Locale = "ja"): Promise<SearchHit[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    if (live) {
      const res = await fetch("/v1/search", {
        method: "POST",
        headers: authHeaders(token, true),
        body: JSON.stringify({ query: trimmed, mode: "hybrid", limit: 20 }),
      });
      if (!res.ok) throw new Error(fillToken(getMessages(locale).errors.searchFailed, "{detail}", await parseError(res)));
      const data = await res.json();
      return data.results ?? [];
    }
    const q = trimmed.toLowerCase();
    return sessions
      .filter((s) => s.title.toLowerCase().includes(q) || s.tags.some((t) => t.toLowerCase().includes(q)))
      .map((s) => ({
        session_id: s.session_id,
        revision_id: s.current_revision_id ?? "none",
        segment_id: `demo-${s.session_id.slice(0, 8)}`,
        title: s.title,
        start_ms: 0,
        end_ms: 0,
        excerpt: fillToken(getMessages(locale).searchOfflineExcerpt, "{title}", s.title),
        score: 0.5,
      }));
  },
};
