import React, { useEffect, useMemo, useState } from "react";
import { Job, SessionMetadata } from "@lectra/schema";
import { Banner, Button, ProgressIndicator } from "@serendie/ui";
import { Locale, getMessages } from "../i18n";
import { EmptyState, StatusBadge, SymIcon } from "../components/SerendieControls";

type JobFilter = "all" | "active" | "succeeded" | "failed";

interface JobsPageProps {
  locale: Locale;
  jobs: Job[];
  sessions: SessionMetadata[];
  onRefresh: () => void;
  onOpenSession: (sessionId: string) => void;
}

export const JobsPage: React.FC<JobsPageProps> = ({
  locale,
  jobs,
  sessions,
  onRefresh,
  onOpenSession,
}) => {
  const t = getMessages(locale);
  const [filter, setFilter] = useState<JobFilter>("all");

  const counts = useMemo(
    () => ({
      all: jobs.length,
      active: jobs.filter((j) => j.status === "queued" || j.status === "running").length,
      succeeded: jobs.filter((j) => j.status === "succeeded").length,
      failed: jobs.filter((j) => j.status === "failed").length,
    }),
    [jobs]
  );

  // Auto-refresh while any job is queued or running
  useEffect(() => {
    if (counts.active === 0) return;
    const timer = window.setInterval(() => {
      onRefresh();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [counts.active, onRefresh]);

  const filtered = useMemo(() => {
    switch (filter) {
      case "active":
        return jobs.filter((j) => j.status === "queued" || j.status === "running");
      case "succeeded":
        return jobs.filter((j) => j.status === "succeeded");
      case "failed":
        return jobs.filter((j) => j.status === "failed");
      case "all":
      default:
        return jobs;
    }
  }, [filter, jobs]);

  const filterOptions: { id: JobFilter; label: string; count: number }[] = [
    { id: "all", label: t.jobs.filterAll, count: counts.all },
    { id: "active", label: t.jobs.filterActive, count: counts.active },
    { id: "succeeded", label: t.jobs.filterSucceeded, count: counts.succeeded },
    { id: "failed", label: t.jobs.filterFailed, count: counts.failed },
  ];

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

      {jobs.length > 0 && (
        <div className="filter-chip-row" role="group" aria-label={t.jobs.title}>
          {filterOptions.map((opt) => (
            <button
              key={opt.id}
              type="button"
              className={`toggle-chip tabular-nums${filter === opt.id ? " active" : ""}`}
              onClick={() => setFilter(opt.id)}
              aria-pressed={filter === opt.id}
            >
              <span>{opt.label}</span>
              <span className="muted mono">{opt.count}</span>
            </button>
          ))}
        </div>
      )}

      {filtered.length === 0 ? (
        <EmptyState icon="activity" title={t.jobs.empty} />
      ) : (
        <div className="stack-xs">
          {filtered.map((job) => {
            const pct = Math.min(100, Math.max(0, Math.round((job.progress ?? 0) * 100)));
            const tone =
              job.status === "succeeded"
                ? "positive"
                : job.status === "failed"
                  ? "negative"
                  : "notice";
            const targetSession = sessions.find((s) => s.session_id === job.session_id);
            return (
              <article key={job.job_id} className="card-subtle stack-xs">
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
                  <div className="row">
                    <span className="muted mono tabular-nums">{pct}%</span>
                    {targetSession && (
                      <Button
                        styleType="ghost"
                        size="small"
                        rightIcon={<SymIcon name="arrow-right" size="xs" />}
                        onClick={() => onOpenSession(targetSession.session_id)}
                      >
                        {t.jobs.openSession}
                      </Button>
                    )}
                  </div>
                </div>

                <ProgressIndicator
                  type="linear"
                  size="small"
                  value={pct}
                  max={100}
                  className="sd-progress-full"
                />

                {targetSession && <div className="muted">{targetSession.title}</div>}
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
