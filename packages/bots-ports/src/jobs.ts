// Background jobs: the names, the payload each takes, and the job keys that keep one pending job per thing. The
// worker registers a handler per name; any process may add a job. Payloads are plain JSON.

/** Every job the worker runs, by name, with its payload. */
export interface JobPayloads {
	/** Does nothing: proves a job added by one process runs in the worker. */
	"no-op": { note: string };
	/**
	 * A bot's one timer: its harness's earliest sleep, the recovery heartbeat while it works, its routine deadlines.
	 * One job per bot, replaced on every change (job key `bot-alarm:<botId>`), so the earliest wins.
	 */
	"bot-alarm": { botId: string; accountId: string };
	/**
	 * The backup delivery of one approved outward action (runtime rule 2): added when it is approved, it delivers the
	 * action again if the direct delivery was lost, until it settles (job key `action-delivery:<botId>:<actionId>`).
	 */
	"action-delivery": { botId: string; accountId: string; actionId: string };
	/**
	 * The daily index of the official plugin marketplaces (the Worker's cron, 17 4 * * *), run by the worker's
	 * crontab; its payload is graphile's own (`_cron`), unread.
	 */
	"plugin-index": Record<string, unknown>;
	/**
	 * Revokes the integration provider's connections an account no longer uses, after the provider did not answer a
	 * disconnect; it comes back until they are gone (job key `connector-revoke:<accountId>`).
	 */
	"connector-revoke": { accountId: string };
	/**
	 * Makes the integration provider's event registrations match an account's routines, after the provider did not
	 * answer; it comes back until they match (job key `app-triggers:<accountId>`).
	 */
	"app-triggers": { accountId: string };
	/**
	 * Sends the pushes an account's bots held while the owner was active, once they are away: due when the owner's
	 * activity runs out (job key `push-flush:<accountId>`).
	 */
	"push-flush": { accountId: string };
	/**
	 * Pays the account's bank links that are due for their next month, and removes one unpaid for seven days: due when
	 * the next link is (job key `bank-renewal:<accountId>`).
	 */
	"bank-renewal": { accountId: string };
	/**
	 * A computer's one timer: the end of its block of time, each hold's expiry, the end of its idle time; it settles and
	 * reserves blocks, drops lapsed holds, sleeps an idle or overtime computer and moves the provider's own deadline
	 * (job key `computer-alarm:<computer>`).
	 */
	"computer-alarm": { computer: string };
	/**
	 * A bot's automatic preparation heartbeat: tidies its prepared work, queues an observer check when sources or
	 * matters are due, and comes back at the next due time (job key `nudges:<botId>`). Only while preparation is on.
	 */
	nudges: { botId: string; accountId: string };
}

export type JobName = keyof JobPayloads;

/** The job names, for the worker to check its handlers against; a name missing here fails type-checking. */
export const JOB_NAMES = Object.keys({
	"no-op": true,
	"bot-alarm": true,
	"action-delivery": true,
	"plugin-index": true,
	"connector-revoke": true,
	"app-triggers": true,
	"push-flush": true,
	"bank-renewal": true,
	"computer-alarm": true,
	nudges: true,
} satisfies Record<JobName, true>) as JobName[];

/** Job keys: one pending job per key; adding a job with a key replaces the pending one. */
export const jobKeys = {
	botAlarm: (botId: string) => `bot-alarm:${botId}`,
	actionDelivery: (botId: string, actionId: string) => `action-delivery:${botId}:${actionId}`,
	connectorRevoke: (accountId: string) => `connector-revoke:${accountId}`,
	appTriggers: (accountId: string) => `app-triggers:${accountId}`,
	pushFlush: (accountId: string) => `push-flush:${accountId}`,
	bankRenewal: (accountId: string) => `bank-renewal:${accountId}`,
	computerAlarm: (computer: string) => `computer-alarm:${computer}`,
	nudges: (botId: string) => `nudges:${botId}`,
};
