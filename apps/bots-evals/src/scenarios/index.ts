// Every scenario, the canary first.
import type { Scenario } from "../scenario.ts";
import harnessCanary from "./harness-canary.ts";
import invoicesOverdue from "./invoices-overdue.ts";
import latestEmail from "./latest-email.ts";
import preparationClientRequestNudges from "./preparation-client-request-nudges.ts";
import preparationRoutineMailSilent from "./preparation-routine-mail-silent.ts";

export const SCENARIOS: readonly Scenario[] = [
	harnessCanary,
	latestEmail,
	invoicesOverdue,
	preparationRoutineMailSilent,
	preparationClientRequestNudges,
];
