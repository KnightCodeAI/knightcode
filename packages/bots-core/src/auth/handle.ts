// The handle (spec section 4): chosen once, lowercase letters, digits and hyphens, 3 to 20 characters, unique, never a
// reserved word. It appears in every bot's email address. Copied from the Worker's auth/handle.ts; its edge changed
// from D1 to `Database`. Uniqueness spans accounts, so the claim runs in the system scope.
import { checkName } from "@knightcode/bots-protocol";
import type { Database } from "@knightcode/bots-ports";

/** Claims `handle` for the account. Claiming the handle it already holds is "ok"; any other conflict is "taken". */
export async function claimHandle(
	db: Database,
	accountId: string,
	handle: string,
): Promise<"ok" | "taken" | "invalid" | "reserved"> {
	const shape = checkName(handle);
	if (shape !== "ok") return shape;
	return db.system("claim handle", async (sql) => {
		const inserted = await sql.query(
			"INSERT INTO handles (handle, account_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
			[handle, accountId, Date.now()],
		);
		if (inserted.rowCount === 1) return "ok";
		const { rows } = await sql.query<{ account_id: string }>("SELECT account_id FROM handles WHERE handle = $1", [
			handle,
		]);
		return rows[0]?.account_id === accountId ? "ok" : "taken";
	});
}
