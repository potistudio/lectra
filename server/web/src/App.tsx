import React, { useEffect, useState } from "react";
import { SearchHit, SessionMetadata, formatMsShort } from "@lectra/schema";
import {
  Activity,
  Cpu,
  Database,
  FileText,
  Globe,
  KeyRound,
  LayoutDashboard,
  Library,
  Lock,
  Moon,
  RefreshCw,
  Search,
  Server,
  Settings,
  Shield,
  Sun,
  Trash2,
} from "lucide-react";
import { ServerDashboardSnapshot, serverApi } from "./api/client";

type ServerPage = "dashboard" | "library" | "detail" | "jobs" | "privacy" | "settings";

export const App: React.FC = () => {
  const [page, setPage] = useState<ServerPage>("dashboard");
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [locale, setLocale] = useState<"ja" | "en">("ja");
  const [snapshot, setSnapshot] = useState<ServerDashboardSnapshot | null>(null);
  const [selectedSession, setSelectedSession] = useState<SessionMetadata | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [deviceFilter, setDeviceFilter] = useState("all");
  const [pairingCode, setPairingCode] = useState<string | null>(null);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  const reload = async () => {
    const snap = await serverApi.loadSnapshot();
    setSnapshot(snap);
    setSelectedSession((prev) => prev ?? snap.sessions[0] ?? null);
  };

  useEffect(() => {
    void reload();
  }, []);

  if (!snapshot) {
    return <div style={{ padding: 32 }}>Loading Lectra Server Console...</div>;
  }

  const runSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    setSearchHits(await serverApi.search(searchQuery, snapshot.sessions));
  };

  const generatePairingCode = () => {
    const code = `LCT-${Math.random().toString(36).slice(2, 6).toUpperCase()}-${Math.random()
      .toString(36)
      .slice(2, 6)
      .toUpperCase()}`;
    setPairingCode(code);
  };

  const revokeDevice = (deviceId: string) => {
    setSnapshot((prev) =>
      prev
        ? {
            ...prev,
            devices: prev.devices.map((d) =>
              d.device_id === deviceId ? { ...d, revoked_at: new Date().toISOString() } : d
            ),
          }
        : prev
    );
  };

  const toggleMcpAllowed = (sessionId: string) => {
    setSnapshot((prev) =>
      prev
        ? {
            ...prev,
            sessions: prev.sessions.map((s) =>
              s.session_id === sessionId
                ? { ...s, policy: { ...s.policy, mcp_allowed: !s.policy.mcp_allowed } }
                : s
            ),
          }
        : prev
    );
  };

  const navItems: { id: ServerPage; ja: string; en: string; icon: React.ReactNode }[] = [
    { id: "dashboard", ja: "ダッシュボード", en: "Dashboard", icon: <LayoutDashboard size={16} /> },
    { id: "library", ja: "ライブラリ・検索", en: "Library & Search", icon: <Library size={16} /> },
    { id: "detail", ja: "セッション詳細", en: "Session Detail", icon: <FileText size={16} /> },
    { id: "jobs", ja: "ジョブ・ワーカー", en: "Jobs & Workers", icon: <Activity size={16} /> },
    { id: "privacy", ja: "プライバシー・監査", en: "Privacy & Audit", icon: <Shield size={16} /> },
    { id: "settings", ja: "設定・端末管理", en: "Settings & Devices", icon: <Settings size={16} /> },
  ];

  const filteredSessions = snapshot.sessions.filter(
    (s) => deviceFilter === "all" || s.device_id === deviceFilter
  );

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-icon">
            <Server size={16} />
          </div>
          <div>
            <div style={{ fontWeight: 700, fontSize: 15 }}>Lectra Server</div>
            <div className="muted">{locale === "ja" ? "任意ホスト管理画面" : "Optional Host Console"}</div>
          </div>
        </div>

        <nav className="nav" aria-label="Server navigation">
          {navItems.map((item) => (
            <button
              key={item.id}
              className={`nav-btn ${page === item.id ? "active" : ""}`}
              onClick={() => setPage(item.id)}
            >
              {item.icon}
              <span>{locale === "ja" ? item.ja : item.en}</span>
            </button>
          ))}
        </nav>

        <div className="stack" style={{ gap: 6, borderTop: "1px solid var(--border)", paddingTop: 12 }}>
          <span className={`pill ${snapshot.live ? "ok" : "warn"}`}>
            {snapshot.live ? "REST API v1 Connected" : "Preview Mode (API Offline)"}
          </span>
          <span className="muted">LAN / Private VPN Recommended</span>
        </div>
      </aside>

      <div className="main">
        <header className="topbar">
          <strong style={{ fontSize: 15 }}>
            {locale === "ja"
              ? navItems.find((n) => n.id === page)?.ja
              : navItems.find((n) => n.id === page)?.en}
          </strong>
          <div className="row">
            <button className="btn btn-sm" onClick={() => void reload()}>
              <RefreshCw size={13} />
              Refresh
            </button>
            <button className="btn btn-sm" onClick={() => setLocale((l) => (l === "ja" ? "en" : "ja"))}>
              <Globe size={13} />
              {locale === "ja" ? "EN" : "日本語"}
            </button>
            <button
              className="btn btn-sm"
              onClick={() => setTheme((t) => (t === "light" ? "dark" : "light"))}
            >
              {theme === "light" ? <Moon size={13} /> : <Sun size={13} />}
            </button>
          </div>
        </header>

        <main className="content">
          {page === "dashboard" && (
            <div className="stack">
              <div className="stats-grid">
                <div className="card">
                  <div className="muted">登録端末</div>
                  <div className="mono" style={{ fontSize: 24, fontWeight: 700, marginTop: 4 }}>
                    {snapshot.devices.filter((d) => !d.revoked_at).length}
                  </div>
                </div>
                <div className="card">
                  <div className="muted">同期済みセッション</div>
                  <div className="mono" style={{ fontSize: 24, fontWeight: 700, marginTop: 4 }}>
                    {snapshot.sessions.length}
                  </div>
                </div>
                <div className="card">
                  <div className="muted">稼働ワーカー</div>
                  <div className="mono" style={{ fontSize: 24, fontWeight: 700, marginTop: 4 }}>
                    {snapshot.workers.filter((w) => w.status === "online").length} / {snapshot.workers.length}
                  </div>
                </div>
                <div className="card">
                  <div className="muted">保存容量 / 最終バックアップ</div>
                  <div className="mono" style={{ fontSize: 20, fontWeight: 700, marginTop: 4 }}>
                    {(snapshot.storageUsedMb / 1024).toFixed(2)} GB
                  </div>
                  <div className="muted mono">{snapshot.lastBackupAt.slice(0, 10)}</div>
                </div>
              </div>

              <div className="grid-2">
                <section className="card stack">
                  <h2 style={{ margin: 0, fontSize: 15, display: "flex", alignItems: "center", gap: 8 }}>
                    <Cpu size={16} /> 推論ワーカー状態（CPU / 任意GPU）
                  </h2>
                  {snapshot.workers.map((w) => (
                    <div
                      key={w.worker_id}
                      style={{
                        padding: 12,
                        borderRadius: 8,
                        border: "1px solid var(--border)",
                        background: "var(--bg-app)",
                      }}
                    >
                      <div className="row" style={{ justifyContent: "space-between" }}>
                        <strong>
                          {w.host} ({w.kind.toUpperCase()})
                        </strong>
                        <span className={`pill ${w.status === "online" ? "ok" : "warn"}`}>
                          {w.status}
                        </span>
                      </div>
                      <div className="muted mono" style={{ marginTop: 6 }}>
                        Models: {w.models.join(", ")}
                      </div>
                    </div>
                  ))}
                </section>

                <section className="card stack">
                  <h2 style={{ margin: 0, fontSize: 15, display: "flex", alignItems: "center", gap: 8 }}>
                    <Database size={16} /> 有効なサーバー機能 (`GET /v1/capabilities`)
                  </h2>
                  <div className="row">
                    {Object.entries(snapshot.capabilities.features).map(([k, enabled]) => (
                      <span key={k} className={`pill ${enabled ? "ok" : ""}`}>
                        {k}: {enabled ? "ON" : "OFF"}
                      </span>
                    ))}
                  </div>
                  <div className="muted">
                    API v{snapshot.capabilities.api_version} · Schema v{snapshot.capabilities.schema_version} ·
                    Max Chunk {Math.round(snapshot.capabilities.limits.max_audio_chunk_bytes / (1024 * 1024))} MiB
                  </div>
                </section>
              </div>
            </div>
          )}

          {page === "library" && (
            <div className="stack">
              <form className="card row" onSubmit={runSearch}>
                <Search size={16} style={{ color: "var(--text-muted)" }} />
                <input
                  className="input"
                  style={{ flex: 1 }}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="同期済みセッションを横断検索（日本語全文 + 意味検索）..."
                />
                <select
                  className="select"
                  style={{ width: 200 }}
                  value={deviceFilter}
                  onChange={(e) => setDeviceFilter(e.target.value)}
                >
                  <option value="all">すべての端末</option>
                  {snapshot.devices.map((d) => (
                    <option key={d.device_id} value={d.device_id}>
                      {d.name}
                    </option>
                  ))}
                </select>
                <button type="submit" className="btn btn-primary">
                  検索
                </button>
              </form>

              {searchHits.length > 0 && (
                <section className="card stack">
                  <strong style={{ fontSize: 13 }}>検索結果 ({searchHits.length})</strong>
                  {searchHits.map((h) => (
                    <div
                      key={h.segment_id}
                      style={{
                        padding: 10,
                        borderRadius: 8,
                        border: "1px solid var(--border)",
                        background: "var(--bg-app)",
                      }}
                    >
                      <div className="row" style={{ justifyContent: "space-between" }}>
                        <strong>{h.title}</strong>
                        <span className="pill mono">{formatMsShort(h.start_ms)}</span>
                      </div>
                      <div className="muted" style={{ marginTop: 4 }}>
                        {h.excerpt}
                      </div>
                    </div>
                  ))}
                </section>
              )}

              <section className="card">
                <table className="table">
                  <thead>
                    <tr>
                      <th>タイトル</th>
                      <th>送信元</th>
                      <th>時間長</th>
                      <th>MCP公開</th>
                      <th>版</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredSessions.map((s) => (
                      <tr key={s.session_id}>
                        <td>
                          <button
                            className="btn btn-sm"
                            style={{ border: "none", background: "transparent", padding: 0, fontWeight: 600 }}
                            onClick={() => {
                              setSelectedSession(s);
                              setPage("detail");
                            }}
                          >
                            {s.title}
                          </button>
                        </td>
                        <td className="mono">{s.source}</td>
                        <td className="mono">{formatMsShort(s.duration_ms)}</td>
                        <td>
                          <span className={`pill ${s.policy.mcp_allowed ? "ok" : ""}`}>
                            {s.policy.mcp_allowed ? "MCP Allowed" : "Private"}
                          </span>
                        </td>
                        <td className="mono">v{s.version}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            </div>
          )}

          {page === "detail" && selectedSession && (
            <div className="card stack">
              <div className="row" style={{ justifyContent: "space-between" }}>
                <div>
                  <h2 style={{ margin: 0, fontSize: 17 }}>{selectedSession.title}</h2>
                  <div className="muted mono">
                    session {selectedSession.session_id} · device {selectedSession.device_id.slice(0, 8)} · ETag v
                    {selectedSession.version}
                  </div>
                </div>
                <span className="pill">閲覧中心モード（編集はPCアプリ側）</span>
              </div>
              <div className="row">
                <span className="pill ok">Server Sync: {String(selectedSession.policy.server_sync_allowed)}</span>
                <span className="pill">Audio Uploaded: {String(selectedSession.policy.remote_audio_allowed)}</span>
                <span className={`pill ${selectedSession.policy.mcp_allowed ? "ok" : ""}`}>
                  MCP Exposed: {String(selectedSession.policy.mcp_allowed)}
                </span>
              </div>
              <div className="muted">
                不変リビジョン履歴は `parent_revision_id` により分岐保持されます。遅延したリモート推論結果でPC側の手動編集版が上書きされることはありません。
              </div>
            </div>
          )}

          {page === "jobs" && (
            <section className="card stack">
              <h2 style={{ margin: 0, fontSize: 15 }}>分散ジョブキュー（PostgreSQL Lease / Heartbeat）</h2>
              <table className="table">
                <thead>
                  <tr>
                    <th>Job ID</th>
                    <th>種別</th>
                    <th>状態</th>
                    <th>試行回数</th>
                    <th>進捗</th>
                  </tr>
                </thead>
                <tbody>
                  {snapshot.jobs.map((j) => (
                    <tr key={j.job_id}>
                      <td className="mono">{j.job_id}</td>
                      <td style={{ textTransform: "uppercase" }}>{j.kind}</td>
                      <td>
                        <span className={`pill ${j.status === "succeeded" ? "ok" : "warn"}`}>{j.status}</span>
                      </td>
                      <td className="mono">{j.attempts}</td>
                      <td className="mono">{Math.round((j.progress ?? 0) * 100)}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}

          {page === "privacy" && (
            <div className="stack">
              <section className="card stack">
                <h2 style={{ margin: 0, fontSize: 15, display: "flex", alignItems: "center", gap: 8 }}>
                  <Lock size={16} /> MCP 読み取り専用公開制御（許可取り消しは即時反映）
                </h2>
                {snapshot.sessions.map((s) => (
                  <div
                    key={s.session_id}
                    className="row"
                    style={{
                      justifyContent: "space-between",
                      padding: "10px 0",
                      borderBottom: "1px solid var(--border)",
                    }}
                  >
                    <div>
                      <div style={{ fontWeight: 500 }}>{s.title}</div>
                      <div className="muted mono">{s.session_id}</div>
                    </div>
                    <button
                      className={`btn btn-sm ${s.policy.mcp_allowed ? "btn-primary" : ""}`}
                      onClick={() => toggleMcpAllowed(s.session_id)}
                    >
                      {s.policy.mcp_allowed ? "MCP公開中（クリックで停止）" : "非公開（MCP完全除外）"}
                    </button>
                  </div>
                ))}
              </section>

              <section className="card stack">
                <h2 style={{ margin: 0, fontSize: 15 }}>監査ログ（本文・トークン非記録）</h2>
                <table className="table">
                  <thead>
                    <tr>
                      <th>時刻 (UTC)</th>
                      <th>クライアント</th>
                      <th>操作 / ツール</th>
                      <th>対象ID</th>
                      <th>件数</th>
                      <th>判定</th>
                    </tr>
                  </thead>
                  <tbody>
                    {snapshot.auditLogs.map((a) => (
                      <tr key={a.id}>
                        <td className="mono">{a.timestamp}</td>
                        <td>{a.client}</td>
                        <td className="mono">{a.tool_or_action}</td>
                        <td className="mono">{a.target_id.slice(0, 12)}...</td>
                        <td className="mono">{a.result_count}</td>
                        <td>
                          <span className={`pill ${a.outcome === "allowed" ? "ok" : "danger"}`}>
                            {a.outcome}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            </div>
          )}

          {page === "settings" && (
            <div className="stack">
              <section className="card stack">
                <div className="row" style={{ justifyContent: "space-between" }}>
                  <h2 style={{ margin: 0, fontSize: 15, display: "flex", alignItems: "center", gap: 8 }}>
                    <KeyRound size={16} /> 端末ペアリング・失効管理
                  </h2>
                  <button className="btn btn-primary btn-sm" onClick={generatePairingCode}>
                    ワンタイム登録コード発行
                  </button>
                </div>

                {pairingCode && (
                  <div className="pill ok mono" style={{ padding: "8px 12px", borderRadius: 8 }}>
                    One-time Pairing Code (5 min TTL): <strong>{pairingCode}</strong>
                  </div>
                )}

                <table className="table">
                  <thead>
                    <tr>
                      <th>端末名</th>
                      <th>OS</th>
                      <th>最終通信</th>
                      <th>状態</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {snapshot.devices.map((d) => (
                      <tr key={d.device_id}>
                        <td>{d.name}</td>
                        <td className="mono">{d.platform}</td>
                        <td className="mono">{d.last_seen_at ?? "-"}</td>
                        <td>
                          <span className={`pill ${d.revoked_at ? "danger" : "ok"}`}>
                            {d.revoked_at ? "Revoked" : "Active"}
                          </span>
                        </td>
                        <td>
                          {!d.revoked_at && (
                            <button
                              className="btn btn-sm btn-danger"
                              onClick={() => revokeDevice(d.device_id)}
                            >
                              <Trash2 size={12} />
                              失効
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            </div>
          )}
        </main>
      </div>
    </div>
  );
};
