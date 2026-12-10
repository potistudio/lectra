import React from "react";
import { Job, SessionMetadata } from "@lectra/schema";
import { Activity, RefreshCw } from "lucide-react";
import { Locale, getMessages } from "../i18n";

interface JobsPageProps {
  locale: Locale;
  jobs: Job[];
  sessions: SessionMetadata[];
  onRefresh: () => void;
}

export const JobsPage: React.FC<JobsPageProps> = ({ locale, jobs, sessions, onRefresh }) => {
  const t = getMessages(locale);

  return (
    <section className="card stack">
      <div className="card-header" style={{ marginBottom: 4 }}>
        <h2 className="card-title">
          <Activity size={16} />
          {t.jobs.title}
        </h2>
        <div className="row">
          <button className="btn btn-sm" onClick={onRefresh}>
            <RefreshCw size={12} />
            {t.jobs.refresh}
          </button>
        </div>
      </div>

      {jobs.length === 0 ? (
        <div className="empty-state">{t.jobs.empty}</div>
      ) : (
        <div className="stack" style={{ gap: 10 }}>
          {jobs.map((job) => {
            const pct = Math.round((job.progress ?? 0) * 100);
            return (
              <div
                key={job.job_id}
                style={{
                  padding: 14,
                  borderRadius: 10,
                  border: "1px solid var(--border)",
                  background: "var(--bg-app)",
                }}
              >
                <div className="row" style={{ justifyContent: "space-between" }}>
                  <div className="row">
                    <strong>{t.jobs.kinds[job.kind] ?? job.kind}</strong>
                    <span className="tag accent">{t.jobs.statuses[job.status] ?? job.status}</span>
                    {job.execution_target && job.execution_target !== "local" && (
                      <span className="tag">{t.jobs.onServer}</span>
                    )}
                  </div>
                  <span className="muted mono">{pct}%</span>
                </div>

                <div
                  style={{
                    height: 6,
                    borderRadius: 999,
                    background: "var(--bg-subtle)",
                    overflow: "hidden",
                    margin: "10px 0 8px",
                  }}
                >
                  <div
                    style={{
                      width: `${pct}%`,
                      height: "100%",
                      background: job.status === "failed" ? "var(--recording)" : "var(--accent)",
                    }}
                  />
                </div>

                <div className="muted">
                  {sessions.find((s) => s.session_id === job.session_id)?.title ?? ""}
                </div>
                {job.error && (
                  <div className="status-pill recording" style={{ marginTop: 8, borderRadius: 6 }}>
                    {job.error}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};
