// Provider-neutral interfaces between bots-core and the adapters, and the background job definitions.
export { JOB_NAMES, type JobName, type JobPayloads, jobKeys } from "./jobs.ts";
export type {
	IntegrationProvider,
	IntegrationTool,
	IntegrationTriggerInstance,
	IntegrationTriggerType,
} from "./integrations.ts";
export type { MailSender, OutgoingMail } from "./mail.ts";
export type { ObjectStorage } from "./object-storage.ts";
export type { Database, Sql, SqlValue } from "./sql.ts";
