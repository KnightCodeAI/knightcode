// For checks by hand on the live stack (live-stack.ts): gives an account a trial plan and credits, so its computer can
// start. Usage: bun e2e/live-plan.ts <accountId>. Uses the newest test database on the test server.
import { applyBilling, grantCredits, setCountry } from "@knightcode/bots-core/billing";
import { scopedDatabase } from "@knightcode/bots-db";
import pg from "pg";

const accountId = process.argv[2];
if (!accountId) throw new Error("usage: bun e2e/live-plan.ts <accountId>");
const server = "postgres://bots_owner:owner_test_pw@127.0.0.1:55433";
const admin = new pg.Client({ connectionString: `${server}/postgres` });
await admin.connect();
const { rows } = await admin.query<{ datname: string }>("SELECT datname FROM pg_database WHERE datname LIKE 'bots_test_%' ORDER BY oid DESC LIMIT 1");
await admin.end();
const pool = new pg.Pool({ connectionString: `${server}/${rows[0]!.datname}` });
await scopedDatabase(pool).account(accountId, async (sql) => {
	await setCountry(sql, accountId, "US");
	await grantCredits(sql, accountId, 2_000, `live:${accountId}:${Date.now()}`);
	await applyBilling(sql, accountId, [{ type: "plan", status: "trialing", at: Date.now() }]);
});
await pool.end();
console.log(`trial plan for ${accountId} in ${rows[0]!.datname}`);
