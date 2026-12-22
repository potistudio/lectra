import React, { useEffect, useMemo, useState } from "react";
import { Job, SessionMetadata } from "@lectra/schema";
import { Banner, Button, IconButton, ProgressIndicator, ProgressIndicatorIndeterminate } from "@serendie/ui";
import { Locale, getMessages } from "../i18n";
import { EmptyState, StatusBadge, SymIcon } from "../components/SerendieControls";

type JobFilter = "all" | "active" | "succeeded" | "failed";

interface JobsPageProps {
  locale: Locale;
  jobs: Job[];
  sessions: SessionMetadata[];
  onRefreshJobs: () => void;
  onRetryJob: (jobId: string) => Promise<void> | void;
  onCancelJob: (job: Job) => Promise<void> | void;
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
  onCancelJob,
  onDeleteJob,
  onClearFinishedJobs,
  onOpenSession,
}) => {
  const t = getMessages(locale);
  const [filter, setFilter] = useState<JobFilter>("all");
  const [retryingIds, setRetryingIds] = useState<Set<string>>(() => new Set());
  const [cancellingIds, setCancellingIds] = useState<Set<string>>(() => new Set());

  // Treat any job carrying an error (including legacy fallback-errored rows) as failed.
  const effectiveStatus = (job: Job): Job["status"] =>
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

  // Refresh immediately when opening the Jobs page so any in-flight jobs started elsewhere appear right away.
  useEffect(() => {
    onRefreshJobs();
  }, [onRefreshJobs]);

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
    setRetryingIds((prev) => new Set(prev).add(jobId));
    try {
      await onRetryJob(jobId);
    } finally {
      setRetryingIds((prev) => {
        const next = new Set(prev);
        next.delete(jobId);
        return next;
      });
    }
  };

  const handleCancel = async (job: Job) => {
    setCancellingIds((prev) => new Set(prev).add(job.job_id));
    try {
      await onCancelJob(job);
    } finally {
      setCancellingIds((prev) => {
        const next = new Set(prev);
        next.delete(job.job_id);
        return next;
      });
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
              job.status === "failed" && (job.kind === "asr" || job.kind === "summarize");
            const canCancel =
              isActive && (job.kind === "asr" || job.kind === "summarize");
            const isRetrying = retryingIds.has(job.job_id);
            const isCancelling = cancellingIds.has(job.job_id);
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
                    {canCancel && (
                      <Button
                        styleType="outlined"
                        size="small"
                        leftIcon={<SymIcon name="stop" size="xs" />}
                        disabled={isCancelling}
                        onClick={() => void handleCancel(job)}
                      >
                        {isCancelling ? t.jobs.cancelling : t.jobs.cancel}
                      </Button>
                    )}
                    {canRetry && (
                      <Button
                        styleType="outlined"
                        size="small"
                        leftIcon={<SymIcon name="refresh" size="xs" />}
                        disabled={isRetrying}
                        onClick={() => void handleRetry(job.job_id)}
                      >
                        {isRetrying ? t.jobs.retrying : t.jobs.retry}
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
                  pct > 0 ? (
                    <ProgressIndicator
                      type="linear"
                      size="small"
                      value={pct}
                      max={100}
                      className="sd-progress-full"
                    />
                  ) : (
                    <ProgressIndicatorIndeterminate
                      type="linear"
                      size="small"
                      className="sd-progress-full"
                    />
                  )
                )}

                {targetSession && <div className="muted">{targetSession.title}</div>}
                {job.error && (
                  <Banner
                    type="error"
                    title={locale === "ja" ? "ジョブエラー" : "Job Error"}
                    description={job.error}
                  />
                )}
                {(() => {
                  const history = job.error_history ?? [];
                  const showHistory =
                    history.length > 1 ||
                    (history.length === 1 && (!job.error || history[0].error !== job.error));
                  if (!showHistory) return null;
                  return (
                    <details className="stack-xs">
                      <summary className="muted">
                        {t.jobs.errorHistoryTitle.replace("{count}", String(history.length))}
                      </summary>
                      <div className="stack-xs">
                        {history.map((entry, idx) => (
                          <div key={`${entry.occurred_at}-${idx}`} className="card-subtle stack-xs">
                            <div className="row-between">
                              <span className="muted mono tabular-nums">
                                {t.jobs.attemptLabel.replace("{n}", String(entry.attempt))}
                              </span>
                              <span className="muted mono tabular-nums">
                                {new Date(entry.occurred_at).toLocaleString(locale)}
                              </span>
                            </div>
                            <div className="muted">{entry.error}</div>
                          </div>
                        ))}
                      </div>
                    </details>
                  );
                })()}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
};
