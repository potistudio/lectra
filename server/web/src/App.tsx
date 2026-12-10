import React, { useCallback, useEffect, useMemo, useState } from "react";
import { SearchHit, SessionMetadata, formatMsShort } from "@lectra/schema";
import {
  Badge,
  Banner,
  Button,
  IconButton,
  PasswordField,
  ProgressIndicator,
  Select,
  SerendieProvider,
  Switch,
  TextField,
} from "@serendie/ui";
import { SerendieSymbol } from "@serendie/symbols";
import {
  ServerDashboardSnapshot,
  getSavedToken,
  saveToken,
  serverApi,
} from "./api/client";

type ServerPage = "dashboard" | "library" | "detail" | "jobs" | "privacy" | "settings";
type SymbolName = React.ComponentProps<typeof SerendieSymbol>["name"];

const SymIcon: React.FC<{
  name: SymbolName;
  size?: "xs" | "sm";
  variant?: "outlined" | "filled";
  className?: string;
}> = ({ name, size = "sm", variant = "outlined", className }) => (
  <SerendieSymbol
    name={name}
    variant={variant}
    className={`sd-icon sd-icon-${size}${className ? ` ${className}` : ""}`}
    aria-hidden="true"
  />
);

export const App: React.FC = () => {
  const [page, setPage] = useState<ServerPage>("dashboard");
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [locale, setLocale] = useState<"ja" | "en">("ja");
  const [token, setToken] = useState<string>(() => getSavedToken());
  const [tokenInput, setTokenInput] = useState<string>(() => getSavedToken());
  const [snapshot, setSnapshot] = useState<ServerDashboardSnapshot>(() =>
    serverApi.demoSnapshot()
  );
  const [selectedSession, setSelectedSession] = useState<SessionMetadata | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [deviceFilter, setDeviceFilter] = useState("all");
  const [pairingInfo, setPairingInfo] = useState<{ code: string; expires_at: string } | null>(null);

  const reload = useCallback(
    async (overrideToken?: string) => {
      const activeToken = overrideToken !== undefined ? overrideToken : token;
      setErrorBanner(null);
      try {
        const snap = await serverApi.loadSnapshot(activeToken);
        setSnapshot(snap);
        setSelectedSession((prev) =>
          prev
            ? snap.sessions.find((s) => s.session_id === prev.session_id) ??
              snap.sessions[0] ??
              null
            : snap.sessions[0] ?? null
        );
      } catch (err) {
        setErrorBanner(err instanceof Error ? err.message : String(err));
        setSnapshot((prev) => ({ ...prev, live: false }));
      }
    },
    [token]
  );

  useEffect(() => {
    void reload();
  }, [reload]);

  const handleConnectToken = async (e: React.FormEvent) => {
    e.preventDefault();
    saveToken(tokenInput);
    setToken(tokenInput.trim());
    await reload(tokenInput.trim());
  };

  const handleDisconnect = async () => {
    saveToken("");
    setToken("");
    setTokenInput("");
    setPairingInfo(null);
    await reload("");
  };

  const runSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorBanner(null);
    try {
      setSearchHits(await serverApi.search(searchQuery, token, snapshot.live, snapshot.sessions));
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const generatePairingCode = async () => {
    setErrorBanner(null);
    if (!snapshot.live) {
      setErrorBanner(
        "ライブサーバー未接続のためペアリングコードを発行できません。トークンで接続してください。"
      );
      return;
    }
    try {
      setPairingInfo(await serverApi.createPairingCode(token));
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const revokeDevice = async (deviceId: string, name: string) => {
    if (!window.confirm(`端末「${name}」の資格情報を失効しますか？この操作は取り消せません。`))
      return;
    setErrorBanner(null);
    if (!snapshot.live) {
      setErrorBanner("ライブサーバー未接続のため端末を失効できません。");
      return;
    }
    try {
      await serverApi.revokeDevice(token, deviceId);
      await reload();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const toggleMcpAllowed = async (session: SessionMetadata, nextAllowed: boolean) => {
    setErrorBanner(null);
    if (!snapshot.live) {
      setErrorBanner("ライブサーバー未接続のため MCP 公開設定を変更できません。");
      return;
    }
    try {
      await serverApi.setSessionMcpAllowed(token, session.session_id, nextAllowed);
      await reload();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const navItems: { id: ServerPage; ja: string; en: string; icon: SymbolName }[] = [
    { id: "dashboard", ja: "ダッシュボード", en: "Dashboard", icon: "layout-grid" },
    { id: "library", ja: "ライブラリ・検索", en: "Library & Search", icon: "book-open" },
    { id: "detail", ja: "セッション詳細", en: "Session Detail", icon: "file-text" },
    { id: "jobs", ja: "ジョブ・ワーカー", en: "Jobs & Workers", icon: "activity" },
    { id: "privacy", ja: "プライバシー・監査", en: "Privacy & Audit", icon: "shield" },
    { id: "settings", ja: "設定・端末管理", en: "Settings & Devices", icon: "gear" },
  ];

  const deviceOptions = useMemo(
    () => [
      { value: "all", label: "すべての端末" },
      ...snapshot.devices.map((d) => ({ value: d.device_id, label: d.name })),
    ],
    [snapshot.devices]
  );

  const filteredSessions = snapshot.sessions.filter(
    (s) => deviceFilter === "all" || s.device_id === deviceFilter
  );

  return (
    <SerendieProvider lang={locale} colorTheme="tsutsuji" colorMode={theme}>
      <div className="shell">
        <aside className="sidebar">
          <div className="brand">
            <div className="brand-icon">
              <SymIcon name="server" size="sm" />
            </div>
            <div>
              <div className="brand-title">Lectra Server</div>
              <div className="muted">
                {locale === "ja" ? "任意ホスト管理画面" : "Optional Host Console"}
              </div>
            </div>
          </div>

          <nav className="nav" aria-label="Server navigation">
            {navItems.map((item) => {
              const active = page === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`nav-btn ${active ? "active" : ""}`}
                  onClick={() => setPage(item.id)}
                  aria-current={active ? "page" : undefined}
                >
                  <SymIcon name={item.icon} size="sm" variant={active ? "filled" : "outlined"} />
                  <span>{locale === "ja" ? item.ja : item.en}</span>
                </button>
              );
            })}
          </nav>

          <div className="sidebar-footer">
            <Badge
              size="medium"
              styleColor={snapshot.live ? "green-subtle" : "yellow-subtle"}
              className="sd-badge-row"
            >
              {snapshot.live ? "REST API v1 Connected" : "Disconnected (Demo View)"}
            </Badge>
            <span className="muted">LAN / Private VPN Recommended</span>
          </div>
        </aside>

        <div className="main">
          <header className="topbar">
            <strong className="topbar-title">
              {locale === "ja"
                ? navItems.find((n) => n.id === page)?.ja
                : navItems.find((n) => n.id === page)?.en}
            </strong>
            <div className="row">
              <form className="row" onSubmit={(e) => void handleConnectToken(e)}>
                <div className="sd-token-field">
                  <PasswordField
                    fullWidth
                    className="mono"
                    value={tokenInput}
                    onChange={(e) => setTokenInput(e.target.value)}
                    placeholder="Bearer Token (Admin / Device)"
                    aria-label="Bearer token"
                  />
                </div>
                <Button type="submit" styleType="filled" size="small">
                  接続
                </Button>
                {token && (
                  <IconButton
                    type="button"
                    shape="rectangle"
                    styleType="outlined"
                    size="small"
                    icon={<SymIcon name="logout" size="xs" />}
                    onClick={() => void handleDisconnect()}
                    title="Clear token"
                    aria-label="Clear token"
                  />
                )}
              </form>
              <IconButton
                type="button"
                shape="rectangle"
                styleType="outlined"
                size="small"
                icon={<SymIcon name="refresh" size="xs" />}
                onClick={() => void reload()}
                aria-label="Reload"
              />
              <Button
                styleType="outlined"
                size="small"
                leftIcon={<SymIcon name="globe" size="xs" />}
                onClick={() => setLocale((l) => (l === "ja" ? "en" : "ja"))}
              >
                {locale === "ja" ? "EN" : "日本語"}
              </Button>
              <IconButton
                type="button"
                shape="rectangle"
                styleType="outlined"
                size="small"
                icon={<SymIcon name={theme === "light" ? "moon" : "sun"} size="xs" />}
                onClick={() => setTheme((th) => (th === "light" ? "dark" : "light"))}
                aria-label="Toggle color theme"
              />
            </div>
          </header>

          <main className="content stack">
            {(errorBanner || snapshot.authError) && (
              <Banner
                type={errorBanner ? "error" : "warning"}
                title={errorBanner ? "エラー" : "認証ステータス"}
                description={errorBanner ?? snapshot.authError ?? ""}
              />
            )}

            {page === "dashboard" && (
              <div className="stack">
                <div className="stats-grid">
                  <div className="card">
                    <div className="muted">登録端末</div>
                    <div className="kpi-value mono tabular-nums">
                      {snapshot.devices.filter((d) => !d.revoked_at).length}
                    </div>
                  </div>
                  <div className="card">
                    <div className="muted">同期済みセッション</div>
                    <div className="kpi-value mono tabular-nums">{snapshot.sessions.length}</div>
                  </div>
                  <div className="card">
                    <div className="muted">稼働ワーカー</div>
                    <div className="kpi-value mono tabular-nums">
                      {snapshot.workers.filter((w) => w.status === "online").length} /{" "}
                      {snapshot.workers.length}
                    </div>
                  </div>
                  <div className="card">
                    <div className="muted">保存音声容量</div>
                    <div className="kpi-value-sm mono tabular-nums">
                      {snapshot.storageUsedMb.toFixed(1)} MB
                    </div>
                    <div className="muted mono tabular-nums">Backup: {snapshot.lastBackupAt}</div>
                  </div>
                </div>

                <div className="grid-2">
                  <section className="card stack">
                    <h2 className="section-title">
                      <SymIcon name="cpu" size="sm" className="sd-icon-primary" />
                      推論ワーカー状態（CPU / 任意GPU）
                    </h2>
                    {snapshot.workers.length === 0 ? (
                      <div className="muted">
                        登録されたワーカーはありません（API/DBのみで稼働中）。
                      </div>
                    ) : (
                      snapshot.workers.map((w) => (
                        <div key={w.worker_id} className="card-subtle stack-xs">
                          <div className="row-between">
                            <strong className="text-strong">
                              {w.worker_id} ({w.accelerator.toUpperCase()})
                            </strong>
                            <Badge
                              size="small"
                              styleColor={w.status === "online" ? "green-subtle" : "yellow-subtle"}
                            >
                              {w.status}
                            </Badge>
                          </div>
                          <div className="muted mono tabular-nums">
                            Kinds: {w.kinds.join(", ") || "-"} · Runtimes:{" "}
                            {w.runtimes.join(", ") || "-"} · Max parallel: {w.max_parallel}
                          </div>
                        </div>
                      ))
                    )}
                  </section>

                  <section className="card stack">
                    <h2 className="section-title">
                      <SymIcon name="data" size="sm" className="sd-icon-primary" />
                      有効なサーバー機能 (`GET /v1/capabilities`)
                    </h2>
                    <div className="row">
                      {Object.entries(snapshot.capabilities.features).map(([k, enabled]) => (
                        <Badge
                          key={k}
                          size="medium"
                          styleColor={enabled ? "green-subtle" : "gray-subtle"}
                        >
                          {k}: {enabled ? "ON" : "OFF"}
                        </Badge>
                      ))}
                    </div>
                    <div className="muted mono tabular-nums">
                      API v{snapshot.capabilities.api_version} · Schema v
                      {snapshot.capabilities.schema_version} · Max Chunk{" "}
                      {Math.round(snapshot.capabilities.limits.max_audio_chunk_bytes / (1024 * 1024))}{" "}
                      MiB
                    </div>
                  </section>
                </div>
              </div>
            )}

            {page === "library" && (
              <div className="stack">
                <form className="card row" onSubmit={(e) => void runSearch(e)}>
                  <div className="sd-field-flex">
                    <TextField
                      fullWidth
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="同期済みセッションを横断検索（日本語全文 + 意味検索）..."
                      leftContent={
                        <SymIcon name="magnifying-glass" size="sm" className="sd-icon-muted" />
                      }
                    />
                  </div>
                  <Select
                    size="small"
                    className="sd-select-field"
                    items={deviceOptions}
                    value={[deviceFilter]}
                    onValueChange={(details) => {
                      const next = details.value[0];
                      if (next) setDeviceFilter(next);
                    }}
                    aria-label="Filter by device"
                  />
                  <Button type="submit" styleType="filled" size="small">
                    検索
                  </Button>
                </form>

                {searchHits.length > 0 && (
                  <section className="card stack-sm">
                    <strong className="text-strong tabular-nums">
                      検索結果 ({searchHits.length})
                    </strong>
                    {searchHits.map((h) => (
                      <div key={`${h.session_id}-${h.segment_id}`} className="card-subtle stack-xs">
                        <div className="row-between">
                          <strong className="text-strong">{h.title}</strong>
                          <Badge size="small" styleColor="gray-subtle" className="mono tabular-nums">
                            {formatMsShort(h.start_ms)}
                          </Badge>
                        </div>
                        <div className="muted">{h.excerpt}</div>
                      </div>
                    ))}
                  </section>
                )}

                <section className="card table-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>タイトル</th>
                        <th>送信元</th>
                        <th className="numeric-col">時間長</th>
                        <th>MCP公開</th>
                        <th className="numeric-col">版</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredSessions.map((s) => (
                        <tr key={s.session_id}>
                          <td>
                            <Button
                              styleType="ghost"
                              size="small"
                              className="title-link-btn"
                              onClick={() => {
                                setSelectedSession(s);
                                setPage("detail");
                              }}
                            >
                              {s.title}
                            </Button>
                          </td>
                          <td className="mono">{s.source}</td>
                          <td className="mono tabular-nums numeric-col">
                            {formatMsShort(s.duration_ms)}
                          </td>
                          <td>
                            <Badge
                              size="small"
                              styleColor={s.policy.mcp_allowed ? "green-subtle" : "gray-subtle"}
                            >
                              {s.policy.mcp_allowed ? "MCP Allowed" : "Private"}
                            </Badge>
                          </td>
                          <td className="mono tabular-nums numeric-col">v{s.version}</td>
                        </tr>
                      ))}
                      {filteredSessions.length === 0 && (
                        <tr>
                          <td colSpan={5} className="muted">
                            同期済みセッションはまだありません。
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </section>
              </div>
            )}

            {page === "detail" && selectedSession && (
              <div className="card stack">
                <div className="row-between">
                  <div className="stack-xs">
                    <h2 className="detail-title">{selectedSession.title}</h2>
                    <div className="muted mono tabular-nums">
                      session {selectedSession.session_id} · device{" "}
                      {selectedSession.device_id.slice(0, 8)} · ETag v{selectedSession.version}
                    </div>
                  </div>
                  <Badge size="medium" styleColor="gray-subtle">
                    閲覧中心モード（編集はPCアプリ側）
                  </Badge>
                </div>
                <div className="row">
                  <Badge size="medium" styleColor="green-subtle">
                    Server Sync: {String(selectedSession.policy.server_sync_allowed)}
                  </Badge>
                  <Badge size="medium" styleColor="gray-subtle">
                    Audio Uploaded: {String(selectedSession.policy.remote_audio_allowed)}
                  </Badge>
                  <Badge
                    size="medium"
                    styleColor={selectedSession.policy.mcp_allowed ? "green-subtle" : "gray-subtle"}
                  >
                    MCP Exposed: {String(selectedSession.policy.mcp_allowed)}
                  </Badge>
                </div>
                <div className="muted">
                  不変リビジョン履歴は `parent_revision_id`
                  により分岐保持されます。遅延したリモート推論結果でPC側の手動編集版が上書きされることはありません。
                </div>
              </div>
            )}

            {page === "jobs" && (
              <section className="card stack">
                <h2 className="section-title">
                  <SymIcon name="activity" size="sm" className="sd-icon-primary" />
                  分散ジョブキュー（`GET /v1/jobs`）
                </h2>
                <div className="table-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>Job ID</th>
                        <th>種別</th>
                        <th>状態</th>
                        <th className="numeric-col">試行回数</th>
                        <th className="numeric-col">進捗</th>
                      </tr>
                    </thead>
                    <tbody>
                      {snapshot.jobs.map((j) => {
                        const pct = Math.min(100, Math.max(0, Math.round((j.progress ?? 0) * 100)));
                        return (
                          <tr key={j.job_id}>
                            <td className="mono">{j.job_id}</td>
                            <td className="uppercase">{j.kind}</td>
                            <td>
                              <Badge
                                size="small"
                                styleColor={
                                  j.status === "succeeded"
                                    ? "green-subtle"
                                    : j.status === "failed"
                                      ? "red-subtle"
                                      : "yellow-subtle"
                                }
                              >
                                {j.status}
                              </Badge>
                            </td>
                            <td className="mono tabular-nums numeric-col">{j.attempts}</td>
                            <td className="numeric-col">
                              <div className="progress-cell">
                                <ProgressIndicator type="linear" size="small" value={pct} max={100} />
                                <span className="mono tabular-nums">{pct}%</span>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                      {snapshot.jobs.length === 0 && (
                        <tr>
                          <td colSpan={5} className="muted">
                            ジョブはまだありません。
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            {page === "privacy" && (
              <div className="stack">
                <section className="card stack">
                  <h2 className="section-title">
                    <SymIcon name="lock" size="sm" className="sd-icon-primary" />
                    MCP 読み取り専用公開制御（`PATCH /v1/sessions/{"{id}"}/mcp`）
                  </h2>
                  <div>
                    {snapshot.sessions.map((s) => (
                      <div key={s.session_id} className="row-between policy-row">
                        <div className="stack-xs">
                          <div className="text-strong">{s.title}</div>
                          <div className="muted mono">{s.session_id}</div>
                        </div>
                        <Switch
                          label={s.policy.mcp_allowed ? "MCP公開中" : "非公開"}
                          checked={s.policy.mcp_allowed}
                          disabled={!snapshot.live}
                          onCheckedChange={(details) => void toggleMcpAllowed(s, details.checked)}
                        />
                      </div>
                    ))}
                  </div>
                </section>

                <section className="card stack">
                  <h2 className="section-title">
                    <SymIcon name="shield" size="sm" className="sd-icon-primary" />
                    監査ログ（`GET /v1/audit-logs`・本文/トークン非記録）
                  </h2>
                  <div className="table-wrap">
                    <table className="table">
                      <thead>
                        <tr>
                          <th>時刻 (UTC)</th>
                          <th>クライアント</th>
                          <th>操作 / ツール</th>
                          <th>対象ID</th>
                          <th className="numeric-col">件数</th>
                          <th>判定</th>
                        </tr>
                      </thead>
                      <tbody>
                        {snapshot.auditLogs.map((a) => (
                          <tr key={a.id}>
                            <td className="mono tabular-nums">{a.timestamp}</td>
                            <td>{a.client}</td>
                            <td className="mono">{a.tool_or_action}</td>
                            <td className="mono">{a.target_id.slice(0, 12)}</td>
                            <td className="mono tabular-nums numeric-col">{a.result_count}</td>
                            <td>
                              <Badge
                                size="small"
                                styleColor={
                                  a.outcome === "allowed"
                                    ? "green-subtle"
                                    : a.outcome === "denied"
                                      ? "red-subtle"
                                      : "gray-subtle"
                                }
                              >
                                {a.outcome}
                              </Badge>
                            </td>
                          </tr>
                        ))}
                        {snapshot.auditLogs.length === 0 && (
                          <tr>
                            <td colSpan={6} className="muted">
                              監査ログはまだ記録されていません。
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </section>
              </div>
            )}

            {page === "settings" && (
              <div className="stack">
                <section className="card stack">
                  <div className="row-between">
                    <h2 className="section-title">
                      <SymIcon name="key" size="sm" className="sd-icon-primary" />
                      端末ペアリング・失効管理
                    </h2>
                    <Button
                      styleType="filled"
                      size="small"
                      disabled={!snapshot.live}
                      onClick={() => void generatePairingCode()}
                    >
                      ワンタイム登録コード発行
                    </Button>
                  </div>

                  {pairingInfo && (
                    <Banner
                      type="information"
                      title={`One-time Pairing Code (expires ${pairingInfo.expires_at})`}
                      description={pairingInfo.code}
                    />
                  )}

                  <div className="table-wrap">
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
                            <td className="mono tabular-nums">{d.last_seen_at ?? "-"}</td>
                            <td>
                              <Badge
                                size="small"
                                styleColor={d.revoked_at ? "red-subtle" : "green-subtle"}
                              >
                                {d.revoked_at ? "Revoked" : "Active"}
                              </Badge>
                            </td>
                            <td>
                              {!d.revoked_at && (
                                <Button
                                  styleType="filled"
                                  size="small"
                                  className="sd-btn-danger"
                                  disabled={!snapshot.live}
                                  leftIcon={<SymIcon name="trash" size="xs" />}
                                  onClick={() => void revokeDevice(d.device_id, d.name)}
                                >
                                  失効
                                </Button>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              </div>
            )}
          </main>
        </div>
      </div>
    </SerendieProvider>
  );
};
