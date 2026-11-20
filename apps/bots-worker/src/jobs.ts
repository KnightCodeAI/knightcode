// The job handlers. Phase 1 has the no-op job only; the bot, account and computer alarms and the recovery scan arrive
// in phase 2.
import type { JobHandlers } from "@knightcode/bots-adapters/providers/jobs/graphile";

/** What the handlers report to, so `/healthz` and tests can see that jobs ran. */
export interface JobRecord {
	ran(name: string): void;
}

/** One handler per job name. */
export function jobHandlers(record: JobRecord): JobHandlers {
	return {
		"no-op": async ({ note }) => {
			console.info(`no-op job: ${note}`);
			record.ran("no-op");
		},
	};
}
