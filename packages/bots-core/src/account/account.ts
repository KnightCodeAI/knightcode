// The account as the client sees it, and its getting-started checklist and catch-up. Copied from the Worker's
// UserObject (account, updateAccount, onboarding, markOnboarding, catchUpNow, touch); the plan and the inbox
// arrive with billing and the inbox topics in phase 3b, so a new account reads as on no plan with nothing waiting.
import { type Account, KEPT_OUT_MAX, keptOutAppName, type Onboarding } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";
import { capLimits } from "../billing/caps.ts";
import { readDoc, updateDoc, writeDoc } from "./docs.ts";
import { AccountState, type Profile } from "./state.ts";

export const ONBOARDING = ["providers", "bot", "app", "approvals", "chat-app"] as const;

/** The account record, its handle, and its profile. */
export async function readAccount(sql: Sql, accountId: string): Promise<Account> {
	const { rows } = await sql.query<{
		id: string;
		name: string | null;
		email: string | null;
		workspace_id: string | null;
		created_at: string;
	}>("SELECT id, name, email, workspace_id, created_at FROM accounts WHERE id = $1", [accountId]);
	const row = rows[0];
	const handle = (await sql.query<{ handle: string }>("SELECT handle FROM handles WHERE account_id = $1", [accountId]))
		.rows[0];
	const profile = await new AccountState(sql, accountId).profile();
	const plan = await readDoc<string>(sql, accountId, "plan", () => "none");
	return {
		id: accountId,
		workspaceId: row?.workspace_id ?? accountId,
		name: profile.name ?? row?.name ?? "",
		...(row?.email ? { email: row.email } : {}),
		...(handle ? { handle: handle.handle } : {}),
		timeZone: profile.timeZone,
		plan: (plan === "trialing" ? "trial" : plan) as Account["plan"],
		...(profile.defaultModel ? { defaultModel: profile.defaultModel } : {}),
		helperModels: profile.helperModels,
		favoriteModels: profile.favoriteModels ?? [],
		...(profile.keptOutApps?.length ? { keptOutApps: profile.keptOutApps } : {}),
		...(profile.usageCaps ? { usageCaps: profile.usageCaps } : {}),
		createdAt: Number(row?.created_at ?? 0),
	};
}

/** Changes the profile's preferences (one entry per favorite model, whatever the client sent). */
export async function updateAccount(
	sql: Sql,
	accountId: string,
	patch: Partial<
		Pick<
			Account,
			"name" | "timeZone" | "defaultModel" | "helperModels" | "favoriteModels" | "keptOutApps" | "usageCaps"
		>
	>,
): Promise<Account> {
	const { favoriteModels, keptOutApps, usageCaps, ...rest } = patch;
	const seen = new Set<string>();
	const unique = favoriteModels?.filter(({ provider, modelId }) => {
		const key = JSON.stringify([provider, modelId]);
		return !seen.has(key) && Boolean(seen.add(key));
	});
	const change: Partial<Profile> = {
		...rest,
		...(unique ? { favoriteModels: unique.map(({ provider, modelId }) => ({ provider, modelId })) } : {}),
		...(keptOutApps ? { keptOutApps: keptOutList(keptOutApps) } : {}),
		...(usageCaps
			? {
					usageCaps: {
						account: capLimits(usageCaps.account),
						...(usageCaps.stops === "everything" ? { stops: "everything" as const } : {}),
					},
				}
			: {}),
	};
	await new AccountState(sql, accountId).updateProfile(change);
	return readAccount(sql, accountId);
}

/** The keep-out list as saved: each name as keptOutAppName writes it, text that is no app name left out, once each. */
export function keptOutList(names: readonly string[]): string[] {
	const kept = names.map(keptOutAppName).filter((name): name is string => name !== undefined);
	return [...new Set(kept)].slice(0, KEPT_OUT_MAX);
}

/** The getting-started checklist: what the user has done since signing up, each step marked when it happens. */
export async function onboarding(sql: Sql, accountId: string): Promise<Onboarding> {
	const done = await readDoc(sql, accountId, "onboarding", () => ({}) as Record<string, boolean>);
	return { items: ONBOARDING.map((id) => ({ id, done: done[id] === true })) };
}

export async function markOnboarding(sql: Sql, accountId: string, id: (typeof ONBOARDING)[number]): Promise<void> {
	await updateDoc(
		sql,
		accountId,
		"onboarding",
		() => ({}) as Record<string, boolean>,
		(done) => {
			done[id] = true;
		},
	);
}

/** Records activity now and returns when the user was last active (now, the first time). */
export async function touch(sql: Sql, accountId: string, now = Date.now()): Promise<number> {
	const previous = await readDoc<number>(sql, accountId, "last_activity", () => now);
	await writeDoc(sql, accountId, "last_activity", now);
	return previous;
}
