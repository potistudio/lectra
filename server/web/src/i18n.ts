import { createInstance } from "i18next";

export type Locale = "ja" | "en";

export const dict = {
  ja: {
    maxParallel: "最大並列数",
    navigation: "サーバーナビゲーション",
    connected: "REST API v1 接続中",
    disconnected: "未接続（デモ表示）",
    network: "LAN またはプライベート VPN を推奨",
    tokenHint: "Bearer トークン（管理者 / 端末）",
    tokenLabel: "Bearer トークン",
    clearToken: "トークンを消去",
    toggleTheme: "配色を切り替え",
    filterDevices: "端末で絞り込み",
    jobId: "ジョブ ID",
    backup: "バックアップ",
    kinds: "種類",
    runtimes: "ランタイム",
    syncPolicy: "サーバー同期",
    audioPolicy: "音声のリモート保存",
    allowed: "許可",
    denied: "不許可",
    privateStatus: "非公開",
    navDashboard: "ダッシュボード",
    navLibrary: "ライブラリ・検索",
    navDetail: "セッション詳細",
    navJobs: "ジョブ・ワーカー",
    navPrivacy: "プライバシー・監査",
    navSettings: "設定・端末管理",
    allDevices: "すべての端末",
    connect: "接続",
    languageToggle: "EN",
    errorTitle: "エラー",
    authStatusTitle: "認証ステータス",
    registeredDevices: "登録端末",
    syncedSessions: "同期済みセッション",
    activeWorkers: "稼働ワーカー",
    storageUsed: "保存音声容量",
    workersTitle: "推論ワーカー状態（CPU / 任意GPU）",
    noWorkers: "登録されたワーカーはありません（API/DBのみで稼働中）。",
    capabilitiesTitle: "有効なサーバー機能 (`GET /v1/capabilities`)",
    searchPlaceholder: "同期済みセッションを横断検索（日本語全文 + 意味検索）...",
    search: "検索",
    searchResults: "検索結果",
    colTitle: "タイトル",
    colSource: "送信元",
    colDuration: "時間長",
    colMcp: "MCP公開",
    colVersion: "版",
    noSyncedSessions: "同期済みセッションはまだありません。",
    readOnlyMode: "閲覧中心モード（編集はPCアプリ側）",
    immutableRevisionNote:
      "不変リビジョン履歴は `parent_revision_id` により分岐保持されます。遅延したリモート推論結果でPC側の手動編集版が上書きされることはありません。",
    jobsTitle: "分散ジョブキュー（`GET /v1/jobs`）",
    colKind: "種別",
    colStatus: "状態",
    colAttempts: "試行回数",
    colProgress: "進捗",
    noJobs: "ジョブはまだありません。",
    mcpTitle: "MCP 読み取り専用公開制御（`PATCH /v1/sessions/{id}/mcp`）",
    mcpAllowed: "MCP公開中",
    mcpPrivate: "非公開",
    auditTitle: "監査ログ（`GET /v1/audit-logs`・本文/トークン非記録）",
    colTime: "時刻 (UTC)",
    colClient: "クライアント",
    colAction: "操作 / ツール",
    colTarget: "対象ID",
    colCount: "件数",
    colOutcome: "判定",
    noAuditLogs: "監査ログはまだ記録されていません。",
    pairingSectionTitle: "端末ペアリング・失効管理",
    issuePairingCode: "ワンタイム登録コード発行",
    colDeviceName: "端末名",
    colLastSeen: "最終通信",
    colActions: "操作",
    revoke: "失効",
    demoSessionTitle: "科学技術社会論 第10回（デモ表示）",
    searchOfflineExcerpt: "{title}（オフラインデモ検索結果）",
    errors: {
      pairingRequiresLive:
        "ライブサーバー未接続のためペアリングコードを発行できません。トークンで接続してください。",
      revokeRequiresLive: "ライブサーバー未接続のため端末を失効できません。",
      mcpRequiresLive: "ライブサーバー未接続のため MCP 公開設定を変更できません。",
      revokeConfirm: "端末「{name}」の資格情報を失効しますか？この操作は取り消せません。",
      tokenRequired:
        "API へ接続するには管理者またはデバイスの Bearer トークンを入力してください（現在はデモ表示中）。",
      authOrConnection: "認証または接続エラー: {detail}",
      sessionsFetchFailed: "セッション取得失敗: {detail}",
      devicesFetchFailed: "端末一覧取得失敗: {detail}",
      pairingCodeFailed: "ペアリングコード発行失敗: {detail}",
      revokeFailed: "端末失効失敗: {detail}",
      mcpUpdateFailed: "MCP 公開設定の更新失敗: {detail}",
      searchFailed: "検索失敗: {detail}",
    },
  },
  en: {
    maxParallel: "Max parallel",
    navigation: "Server navigation",
    connected: "REST API v1 Connected",
    disconnected: "Disconnected (Demo View)",
    network: "LAN / Private VPN Recommended",
    tokenHint: "Bearer Token (Admin / Device)",
    tokenLabel: "Bearer token",
    clearToken: "Clear token",
    toggleTheme: "Toggle color theme",
    filterDevices: "Filter by device",
    jobId: "Job ID",
    backup: "Backup",
    kinds: "Kinds",
    runtimes: "Runtimes",
    syncPolicy: "Server Sync",
    audioPolicy: "Remote audio storage",
    allowed: "Allowed",
    denied: "Not allowed",
    privateStatus: "Private",
    navDashboard: "Dashboard",
    navLibrary: "Library & Search",
    navDetail: "Session Detail",
    navJobs: "Jobs & Workers",
    navPrivacy: "Privacy & Audit",
    navSettings: "Settings & Devices",
    allDevices: "All devices",
    connect: "Connect",
    languageToggle: "日本語",
    errorTitle: "Error",
    authStatusTitle: "Authentication status",
    registeredDevices: "Registered devices",
    syncedSessions: "Synced sessions",
    activeWorkers: "Active workers",
    storageUsed: "Stored audio size",
    workersTitle: "Inference worker status (CPU / optional GPU)",
    noWorkers: "No workers registered (running with API/DB only).",
    capabilitiesTitle: "Available server features (`GET /v1/capabilities`)",
    searchPlaceholder: "Search synced sessions (Japanese full-text + semantic search)...",
    search: "Search",
    searchResults: "Search results",
    colTitle: "Title",
    colSource: "Source",
    colDuration: "Duration",
    colMcp: "MCP exposure",
    colVersion: "Version",
    noSyncedSessions: "No synced sessions yet.",
    readOnlyMode: "Read-only mode (edit in the desktop app)",
    immutableRevisionNote:
      "Immutable revision history is branched by `parent_revision_id`. Delayed remote inference results never overwrite a manual edit on the desktop app.",
    jobsTitle: "Distributed job queue (`GET /v1/jobs`)",
    colKind: "Kind",
    colStatus: "Status",
    colAttempts: "Attempts",
    colProgress: "Progress",
    noJobs: "No jobs yet.",
    mcpTitle: "MCP read-only exposure control (`PATCH /v1/sessions/{id}/mcp`)",
    mcpAllowed: "MCP exposed",
    mcpPrivate: "Private",
    auditTitle: "Audit log (`GET /v1/audit-logs`; body/token not recorded)",
    colTime: "Time (UTC)",
    colClient: "Client",
    colAction: "Action / Tool",
    colTarget: "Target ID",
    colCount: "Count",
    colOutcome: "Outcome",
    noAuditLogs: "No audit logs recorded yet.",
    pairingSectionTitle: "Device pairing & revocation",
    issuePairingCode: "Issue one-time pairing code",
    colDeviceName: "Device",
    colLastSeen: "Last seen",
    colActions: "Actions",
    revoke: "Revoke",
    demoSessionTitle: "Science, Technology & Society #10 (Demo view)",
    searchOfflineExcerpt: "{title} (offline demo search result)",
    errors: {
      pairingRequiresLive:
        "Cannot issue a pairing code without a live server connection. Connect with a token first.",
      revokeRequiresLive: "Cannot revoke a device without a live server connection.",
      mcpRequiresLive: "Cannot change MCP exposure without a live server connection.",
      revokeConfirm:
        "Revoke the credentials for device \"{name}\"? This action cannot be undone.",
      tokenRequired:
        "Enter an admin or device Bearer token to connect to the API (currently showing demo data).",
      authOrConnection: "Authentication or connection error: {detail}",
      sessionsFetchFailed: "Failed to fetch sessions: {detail}",
      devicesFetchFailed: "Failed to fetch devices: {detail}",
      pairingCodeFailed: "Failed to issue pairing code: {detail}",
      revokeFailed: "Failed to revoke device: {detail}",
      mcpUpdateFailed: "Failed to update MCP exposure: {detail}",
      searchFailed: "Search failed: {detail}",
    },
  },
} as const;

type WidenMessages<T> = T extends string
  ? string
  : T extends readonly unknown[]
    ? { readonly [K in keyof T]: WidenMessages<T[K]> }
    : T extends object
      ? { [K in keyof T]: WidenMessages<T[K]> }
      : T;

export type Messages = WidenMessages<typeof dict.ja>;

type MutuallyAssignable<A, B> = WidenMessages<A> extends WidenMessages<B>
  ? WidenMessages<B> extends WidenMessages<A>
    ? true
    : false
  : false;
type AssertTrue<T extends true> = T;
type MessageParity = AssertTrue<MutuallyAssignable<typeof dict.ja, typeof dict.en>>;

// Keep requests bound to the language they started with.
const i18n = createInstance();
void i18n.init({
  resources: { ja: { translation: dict.ja }, en: { translation: dict.en } },
  lng: "ja",
  supportedLngs: ["ja", "en"],
  fallbackLng: "ja",
  interpolation: { escapeValue: false, prefix: "{", suffix: "}" },
});

export function translate(locale: Locale, key: `errors.${keyof Messages["errors"]}` | "searchOfflineExcerpt", values: Record<string, string>): string {
  return i18n.t(key, { lng: locale, ...values });
}

export function getMessages(locale: Locale): Messages {
  return i18n.getResourceBundle(locale, "translation");
}
