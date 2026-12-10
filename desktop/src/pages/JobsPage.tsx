import React from "react";
import { Job, SessionMetadata } from "@lectra/schema";
import { Banner, Button, ProgressIndicator } from "@serendie/ui";
import { Locale, getMessages } from "../i18n";
import { StatusBadge, SymIcon } from "../components/SerendieControls";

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
      <div className="card-header card-header-tight">
        <h2 className="card-title">
          <SymIcon name="activity" size="sm" className="sd-icon-primary" />
          {t.jobs.title}
        </h2>
        <Button
          styleType="outlined"
          size="small"
          leftIcon={<SymIcon name="refresh" size="xs" />}
          onClick={onRefresh}
        >
          {t.jobs.refresh}
        </Button>
      </div>

      {jobs.length === 0 ? (
        <div className="empty-state">{t.jobs.empty}</div>
      ) : (
        <div className="stack-sm">
          {jobs.map((job) => {
            const pct = Math.min(100, Math.max(0, Math.round((job.progress ?? 0) * 100)));
            const tone =
              job.status === "succeeded"
                ? "positive"
                : job.status === "failed"
                  ? "negative"
                  : "notice";
            return (
              <article key={job.job_id} className="card-subtle stack-sm">
                <div className="row-between">
                  <div className="row">
                    <strong className="section-label">{t.jobs.kinds[job.kind] ?? job.kind}</strong>
                    <StatusBadge tone={tone} size="small">
                      {t.jobs.statuses[job.status] ?? job.status}
                    </StatusBadge>
                    {job.execution_target && job.execution_target !== "local" && (
                      <StatusBadge tone="neutral" size="small">
                        {t.jobs.onServer}
                      </StatusBadge>
                    )}
                  </div>
                  <span className="muted mono tabular-nums">{pct}%</span>
                </div>

                <ProgressIndicator
                  type="linear"
                  size="small"
                  value={pct}
                  max={100}
                  className="sd-progress-full"
                />

                <div className="muted">
                  {sessions.find((s) => s.session_id === job.session_id)?.title ?? ""}
                </div>
                {job.error && (
                  <Banner
                    type="error"
                    title={locale === "ja" ? "ジョブエラー" : "Job Error"}
                    description={job.error}
                  />
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
};
