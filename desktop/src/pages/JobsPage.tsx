import React, { useEffect, useMemo, useState } from "react";
import { SessionMetadata } from "@lectra/schema";
import { Banner, Button, IconButton, ProgressIndicator } from "@serendie/ui";
import { Locale, getMessages } from "../i18n";
import { EmptyState, StatusBadge, SymIcon } from "../components/SerendieControls";
import { UiJob, isUpdateCheckJob } from "../updateCheckJobs";

type JobFilter = "all" | "active" | "succeeded" | "failed";

interface JobsPageProps {
  locale: Locale;
  jobs: UiJob[];
  sessions: SessionMetadata[];
  onRefreshJobs: () => void;
  onRetryJob: (jobId: string) => Promise<void> | void;
  onDeleteJob: (jobId: string) => void;
  onClearFinishedJobs: () => void;
  onOpenSession: (sessionId: string) => void;
}

export const JobsPage: React.FC<JobsPageProps> = ({
  locale,
  jobs,
  sessions,
  onRefreshJobs,
  onRetryJob,
  onDeleteJob,
  onClearFinishedJobs,
  onOpenSession,
}) => {
  const t = getMessages(locale);
  const [filter, setFilter] = useState<JobFilter>("all");
  const [retryingId, setRetryingId] = useState<string | null>(null);

  // Treat any job carrying an error (including legacy fallback-errored rows) as failed.
  const effectiveStatus = (job: UiJob): UiJob["status"] =>
    job.status === "succeeded" && job.error ? "failed" : job.status;

  const counts = useMemo(
    () => ({
      all: jobs.length,
      active: jobs.filter((j) => {
        const st = effectiveStatus(j);
        return st === "queued" || st === "running";
      }).length,
      succeeded: jobs.filter((j) => effectiveStatus(j) === "succeeded").length,
      failed: jobs.filter((j) => effectiveStatus(j) === "failed").length,
      finished: jobs.filter((j) => {
        const st = effectiveStatus(j);
        return st === "succeeded" || st === "failed" || st === "cancelled";
      }).length,
    }),
    [jobs]
  );

  // Poll jobs list only (not all 6 core IPCs) while any job is queued or running.
  useEffect(() => {
    if (counts.active === 0) return;
    const timer = window.setInterval(() => {
      onRefreshJobs();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [counts.active, onRefreshJobs]);

  const filtered = useMemo(() => {
    switch (filter) {
      case "active":
        return jobs.filter((j) => {
          const st = effectiveStatus(j);
          return st === "queued" || st === "running";
        });
      case "succeeded":
        return jobs.filter((j) => effectiveStatus(j) === "succeeded");
      case "failed":
        return jobs.filter((j) => effectiveStatus(j) === "failed");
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

  const handleRetry = async (jobId: string) => {
    setRetryingId(jobId);
    try {
      await onRetryJob(jobId);
    } finally {
      setRetryingId(null);
    }
  };

  return (
    <section className="card stack">
      <div className="card-header card-header-tight">
        <h2 className="card-title">
          <SymIcon name="activity" size="sm" className="sd-icon-primary" />
          {t.jobs.title}
        </h2>
        <div className="row">
          {counts.finished > 0 && (
            <Button
              styleType="ghost"
              size="small"
              leftIcon={<SymIcon name="trash" size="xs" />}
              onClick={onClearFinishedJobs}
            >
              {t.jobs.clearFinished}
            </Button>
          )}
          <Button
            styleType="outlined"
            size="small"
            leftIcon={<SymIcon name="refresh" size="xs" />}
            onClick={onRefreshJobs}
          >
            {t.jobs.refresh}
          </Button>
        </div>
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
            const status = effectiveStatus(job);
            const isActive = status === "queued" || status === "running";
            const pct = Math.min(100, Math.max(0, Math.round((job.progress ?? 0) * 100)));
            const tone =
              status === "succeeded"
                ? "positive"
                : status === "failed"
                  ? "negative"
                  : "notice";
            const targetSession = sessions.find((s) => s.session_id === job.session_id);
            const canRetry =
              job.status === "failed" &&
              (job.kind === "asr" || job.kind === "summarize" || isUpdateCheckJob(job));
            const updateCheckResult =
              isUpdateCheckJob(job) && job.status === "succeeded"
                ? job.result_ref
                  ? t.jobs.updateAvailable.replace("{version}", job.result_ref)
                  : t.jobs.upToDate
                : null;
            return (
              <article key={job.job_id} className="card-subtle stack-xs">
                <div className="row-between">
                  <div className="row">
                    <strong className="section-label">{t.jobs.kinds[job.kind] ?? job.kind}</strong>
                    <StatusBadge tone={tone} size="small">
                      {t.jobs.statuses[status] ?? status}
                    </StatusBadge>
                    {isActive && <span className="muted mono tabular-nums">{pct}%</span>}
                  </div>
                  <div className="row">
                    {canRetry && (
                      <Button
                        styleType="outlined"
                        size="small"
                        leftIcon={<SymIcon name="refresh" size="xs" />}
                        disabled={retryingId === job.job_id}
                        onClick={() => void handleRetry(job.job_id)}
                      >
                        {retryingId === job.job_id ? t.jobs.retrying : t.jobs.retry}
                      </Button>
                    )}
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
                    <IconButton
                      shape="rectangle"
                      styleType="ghost"
                      size="small"
                      className="sd-btn-ghost-danger"
                      icon={<SymIcon name="trash" size="xs" />}
                      onClick={() => onDeleteJob(job.job_id)}
                      title={t.jobs.deleteJob}
                      aria-label={t.jobs.deleteJob}
                    />
                  </div>
                </div>

                {isActive && (
                  <ProgressIndicator
                    type="linear"
                    size="small"
                    value={pct}
                    max={100}
                    className="sd-progress-full"
                  />
                )}

                {targetSession && <div className="muted">{targetSession.title}</div>}
                {updateCheckResult && <div className="muted">{updateCheckResult}</div>}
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
