// Background jobs: the names, the payload each takes, and the job keys that keep one pending job per thing. The
// worker registers a handler per name; any process may add a job. Payloads are plain JSON.

/** Every job the worker runs, by name, with its payload. */
export interface JobPayloads {
	/** Does nothing: proves a job added by one process runs in the worker (phase 1). */
	"no-op": { note: string };
}

export type JobName = keyof JobPayloads;

/** The job names, for the worker to check its handlers against; a name missing here fails type-checking. */
export const JOB_NAMES = Object.keys({ "no-op": true } satisfies Record<JobName, true>) as JobName[];
