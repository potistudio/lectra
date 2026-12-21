import { Job } from "@lectra/schema";
import { UpdateCheckRun } from "./hooks/useAppUpdater";

/** A Jobs-list row: a backend job, or an app update check that lives only in the UI. */
export type UiJob = Omit<Job, "kind"> & { kind: Job["kind"] | "update_check" };

export const UPDATE_CHECK_JOB_PREFIX = "update-check:";

export function isUpdateCheckJob(job: UiJob): boolean {
  return job.kind === "update_check";
}

export function updateCheckRunId(jobId: string): string | null {
  return jobId.startsWith(UPDATE_CHECK_JOB_PREFIX) ? jobId.slice(UPDATE_CHECK_JOB_PREFIX.length) : null;
}

function runToJob(run: UpdateCheckRun): UiJob {
  return {
    job_id: `${UPDATE_CHECK_JOB_PREFIX}${run.id}`,
    session_id: "",
    kind: "update_check",
    input_revision_id: null,
    status: run.status,
    attempts: 1,
    progress: null,
    result_ref: run.status === "succeeded" ? run.availableVersion ?? "" : null,
    error: run.error,
    created_at: run.startedAt,
    updated_at: run.finishedAt ?? run.startedAt,
  };
}

/** Merge update checks into the backend job list, newest first. */
export function mergeUpdateCheckJobs(jobs: Job[], runs: UpdateCheckRun[]): UiJob[] {
  if (runs.length === 0) return jobs;
  const time = (j: UiJob) => (j.created_at ? Date.parse(j.created_at) || 0 : 0);
  return [...jobs, ...runs.map(runToJob)].sort((a, b) => time(b) - time(a));
}
