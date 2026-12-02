// Development only (untracked): posts a coding run's report to the local stack as the run on the computer would, with a
// run token signed by the stack's session secret (read from infra/bots/compose/.env, never printed).
// Run: bun coding-report.ts <accountId> <botId> <runId> <state> [error]
import { readFileSync } from "node:fs";
import { signRunToken } from "@knightcode/bots-core/runs";

const [accountId, botId, runId, state, error] = process.argv.slice(2);
const secret = /^SESSION_SECRET=(.*)$/m.exec(readFileSync("infra/bots/compose/.env", "utf8"))?.[1]?.trim();
if (!accountId || !botId || !runId || !state || !secret)
	throw new Error("usage: bun coding-report.ts <accountId> <botId> <runId> <state> [error]");
const token = await signRunToken(secret, { accountId, botId, runId, providers: ["anthropic"] });
const response = await fetch("http://localhost:18080/api/coding/status", {
	method: "POST",
	headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
	body: JSON.stringify({ state, ...(error ? { error } : {}) }),
});
console.log(state, response.status);
