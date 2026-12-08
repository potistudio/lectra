import React from "react";
import { Job } from "@lectra/schema";
import { Activity, RefreshCw, XCircle } from "lucide-react";
import { Locale, getMessages } from "../i18n";

interface JobsPageProps {
  locale: Locale;
  jobs: Job[];
  onRetryJob: (jobId: string) => void;
  onCancelJob: (jobId: string) => void;
}

export const JobsPage: React.FC<JobsPageProps> = ({
  locale,
  jobs,
  onRetryJob,
  onCancelJob,
}) => {
  const t = getMessages(locale);

  return (
    <section className="card stack">
      <div className="card-header" style={{ marginBottom: 4 }}>
        <h2 className="card-title">
          <Activity size={16} />
          {t.jobs.title}
        </h2>
        <span className="muted">{jobs.length} total</span>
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
                    <strong style={{ textTransform: "uppercase" }}>{job.kind}</strong>
                    <span className="tag accent">{job.status}</span>
                    <span className="tag">{job.execution_target ?? "local"}</span>
                  </div>
                  <div className="row">
                    {(job.status === "failed" || job.status === "queued") && (
                      <button className="btn btn-sm" onClick={() => onRetryJob(job.job_id)}>
                        <RefreshCw size={12} />
                        {t.jobs.retry}
                      </button>
                    )}
                    {(job.status === "queued" || job.status === "running") && (
                      <button className="btn btn-sm" onClick={() => onCancelJob(job.job_id)}>
                        <XCircle size={12} />
                        {t.jobs.cancel}
                      </button>
                    )}
                  </div>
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

                <div className="row muted mono" style={{ justifyContent: "space-between" }}>
                  <span>
                    job {job.job_id.slice(0, 8)} · session {job.session_id.slice(0, 8)} · attempts{" "}
                    {job.attempts}
                  </span>
                  <span>{pct}%</span>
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
