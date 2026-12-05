// `/__dev/seed` (development and the browser tests only): loads a seed world, the one the in-memory fake starts from,
// into the signed-in account, so the real-backend browser suite runs on the same bots, chats and settings. Copied from
// the Worker's dev/seed.ts with the user and bot objects' importSeed; their edges changed from D1 and the objects'
// SQLite to the account's Postgres rows, and the bot's own conversation is written through the process that holds it.
import { AccountState, type Sidebar, writeDoc } from "@knightcode/bots-core/account";
import { recordAction } from "@knightcode/bots-core/actions";
import { APPROVAL_TTL_MS, createApproval } from "@knightcode/bots-core/approvals";
import { applyBilling, grantCredits, setCountry } from "@knightcode/bots-core/billing";
import { botModel, createBot, setMeta, SettingsStore } from "@knightcode/bots-core/bots";
import { curatedEntries } from "@knightcode/bots-core/connectors";
import { Inbox } from "@knightcode/bots-core/inbox";
import { NotesStore, OpenWork } from "@knightcode/bots-core/memory";
import { setLimit } from "@knightcode/bots-core/payments";
import { indexRoutine, RoutineStore } from "@knightcode/bots-core/routines";
import { SkillLibrary } from "@knightcode/bots-core/skills";
import { addHostEntry, withAttachments } from "@knightcode/bots-core/threads";
import { vaultPut, type VaultInput } from "@knightcode/bots-core/vault";
import type { BotRunner } from "@knightcode/bots-adapters";
import type { Database } from "@knightcode/bots-ports";
import type { Approval, FakeSeed } from "@knightcode/bots-protocol";
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import { AssistantEntry, UserEntry } from "@knightcode/durable";

/** What seeding needs from the server. */
export interface DevSeedConfig {
	database: Database;
	kek: CryptoKey;
	/** Local origins a seeded credential may name (BOTS_DEV_VAULT_ORIGINS). */
	devVaultOrigins: readonly string[];
	runner: () => BotRunner;
}

/** The policy version every approval is recorded under (the gate's). */
const POLICY_VERSION = 1;

export async function importSeed(config: DevSeedConfig, accountId: string, seed: FakeSeed): Promise<{ bots: number }> {
	const { database } = config;
	// A seeded world is past sign-up: its handle, or a made-up one when the seed has none.
	const handle = seed.account.handle ?? `seed-${crypto.randomUUID().slice(0, 8)}`;
	await database.system("dev seed: handle", (sql) =>
		sql.query("INSERT INTO handles (handle, account_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [
			handle,
			accountId,
			Date.now(),
		]),
	);

	for (const bot of seed.bots) {
		await database.account(accountId, async (sql) => {
			await createBot(sql, accountId, { ...bot, name: bot.name, model: bot.model }, undefined, bot.id);
			await setMeta(sql, accountId, bot.id, "created_at", String(bot.createdAt));
			const thread = seed.threads[`bot:${bot.id}`];
			// Approval cards come from real approvals (projected), so the thread's own copies are not stored.
			const approvals = new Map<string, Approval>(
				seed.approvals.filter((approval) => approval.botId === bot.id).map((approval) => [approval.id, approval]),
			);
			for (const entry of thread?.entries ?? []) {
				if (entry.kind === "card" && entry.card.type === "approval") approvals.set(entry.card.approval.id, entry.card.approval);
				else await addHostEntry(sql, accountId, bot.id, entry);
			}
			const reactions = Object.fromEntries(
				(thread?.entries ?? []).flatMap((entry) =>
					entry.kind === "message" && entry.reactions?.length ? [[entry.id, entry.reactions]] : [],
				),
			);
			await setMeta(sql, accountId, bot.id, "reactions", JSON.stringify(reactions));
			const notes = new NotesStore(sql, accountId, bot.id);
			// Written when the seed says, not now.
			for (const note of seed.notes[bot.id] ?? [])
				await notes.write(
					{ name: note.name, description: note.description, type: note.type, body: note.body, outside: note.outside },
					note.updatedAt,
				);
			const openWork = new OpenWork(sql, accountId, bot.id);
			for (const item of seed.openWork[bot.id] ?? []) await openWork.add(item.text);
			const routines = new RoutineStore(sql, accountId, bot.id);
			for (const routine of seed.routines.filter((candidate) => candidate.botId === bot.id)) {
				const created = await routines.create({
					name: routine.name,
					prompt: routine.prompt,
					triggers: routine.triggers,
					grant: routine.grant,
					active: routine.active,
					...(routine.note ? { note: routine.note } : {}),
				});
				await indexRoutine(sql, created, accountId);
			}
			// Seeded approvals become real pending approvals with their cards.
			for (const approval of approvals.values()) {
				if (approval.state !== "pending") continue;
				const intent = { ...approval.action, args: {} };
				const record = await recordAction(sql, accountId, bot.id, intent);
				const created = await createApproval(sql, {
					accountId,
					botId: bot.id,
					actionId: record.id,
					action: intent,
					policyVersion: POLICY_VERSION,
					ttlMs: APPROVAL_TTL_MS,
				});
				await sql.query("UPDATE actions SET approval_id = $1 WHERE id = $2", [created.id, record.id]);
			}
		});
		await seedHistory(config, accountId, bot.id, seed.history?.[bot.id] ?? []);
	}

	await database.account(accountId, async (sql) => {
		// A bot that manages others is a Chief of Staff (when the seed has that bot).
		for (const [manager, managed] of Object.entries(seed.managed)) {
			if (seed.bots.some((bot) => bot.id === manager)) {
				const settings = new SettingsStore(sql, accountId, manager);
				await settings.write({ ...(await settings.read()), manager: true });
			}
			// As the Worker did: a bot the seed does not have is simply not updated.
			for (const id of managed)
				await sql.query("UPDATE bots SET managed_by = $1 WHERE id = $2 AND account_id = $3", [manager, id, accountId]);
		}
		for (const group of seed.groups) {
			await sql.query(
				`INSERT INTO bot_groups (id, account_id, name, lead_bot, members, turn_budget, created_at)
				 VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)
				 ON CONFLICT (id) DO UPDATE SET name = excluded.name, lead_bot = excluded.lead_bot, members = excluded.members,
				   turn_budget = excluded.turn_budget`,
				[group.id, accountId, group.name, group.leadId, JSON.stringify(group.memberIds), group.turnBudget, group.createdAt],
			);
			let seq = 0;
			for (const entry of seed.threads[`group:${group.id}`]?.entries ?? []) {
				if (entry.kind !== "message") continue;
				await sql.query(
					"INSERT INTO group_messages (account_id, group_id, seq, author, text, at) VALUES ($1, $2, $3, $4, $5, $6)",
					[
						accountId,
						group.id,
						++seq,
						entry.role === "user" ? "user" : (entry.botId ?? group.leadId),
						// The owner's files are kept with the message, as a group message keeps them when sent.
						entry.role === "user" && entry.attachments?.length
							? withAttachments(
									entry.text,
									entry.attachments.map((file) => ({ ...file, kind: "attachment" as const })),
									[],
								)
							: entry.text,
						entry.createdAt,
					],
				);
			}
		}

		// The account's own state, last: creating the bots above marked onboarding and the main bot.
		const state = new AccountState(sql, accountId);
		await state.updateProfile({
			name: seed.account.name,
			timeZone: seed.account.timeZone,
			helperModels: seed.account.helperModels,
			favoriteModels: seed.account.favoriteModels ?? [],
			...(seed.account.defaultModel ? { defaultModel: seed.account.defaultModel } : {}),
		});
		await writeDoc(sql, accountId, "sidebar", {
			sections: seed.sections,
			bots: Object.fromEntries(
				seed.bots.map((bot) => [
					bot.id,
					{
						pinned: bot.pinned,
						archived: bot.archived,
						unread: bot.unread,
						needsYou: bot.needsYou,
						...(bot.sectionId ? { sectionId: bot.sectionId } : {}),
						...(bot.main ? { main: true } : {}),
					},
				]),
			),
			groups: Object.fromEntries(
				seed.groups.map((group) => [group.id, { pinned: group.pinned, unread: group.unread, needsYou: group.needsYou }]),
			),
		} satisfies Sidebar);
		await writeDoc(sql, accountId, "approvals", seed.approvalSettings);
		await writeDoc(sql, accountId, "home-routing", seed.homeRouting);
		await writeDoc(sql, accountId, "tailscale", seed.tailscale);
		await writeDoc(sql, accountId, "shared-memory", seed.sharedMemory);
		await writeDoc(sql, accountId, "auto-top-up", seed.billing.autoTopUp);
		await writeDoc(sql, accountId, "receipts", seed.billing.receipts);
		await writeDoc(
			sql,
			accountId,
			"onboarding",
			Object.fromEntries(seed.onboarding.items.map((item) => [item.id, item.done])),
		);
		// The world's own "last here": the catch-up shows what happened since.
		if (seed.catchUp) await writeDoc(sql, accountId, "last_activity", Math.min(seed.catchUp.since, Date.now() - 60 * 60_000));

		for (const page of seed.pages) {
			await sql.query(
				`INSERT INTO pages (id, account_id, title, owner_bot, pinned, version, blocks, updated_at)
				 VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
				 ON CONFLICT (id) DO UPDATE SET title = excluded.title, owner_bot = excluded.owner_bot, pinned = excluded.pinned,
				   version = excluded.version, blocks = excluded.blocks, updated_at = excluded.updated_at`,
				[page.id, accountId, page.title, page.ownerBotId, page.pinned, page.version, JSON.stringify(page.blocks), page.updatedAt],
			);
			await sql.query(
				`INSERT INTO page_versions (account_id, page_id, version, title, blocks, author, at)
				 VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7) ON CONFLICT (page_id, version) DO NOTHING`,
				[accountId, page.id, page.version, page.title, JSON.stringify(page.blocks), page.ownerBotId, page.updatedAt],
			);
		}
		const skills = new SkillLibrary(sql, accountId);
		for (const skill of seed.skills)
			await skills.add({
				name: skill.name,
				description: skill.description,
				content: skill.content,
				scope: skill.scope,
				...(skill.botId ? { botId: skill.botId } : {}),
				...(skill.appId ? { appId: skill.appId } : {}),
			});
		const inbox = new Inbox(sql, accountId);
		for (const item of seed.inbox)
			await inbox.add({
				kind: item.kind,
				botId: item.botId,
				title: item.title,
				...(item.detail ? { detail: item.detail } : {}),
				...(item.entryId ? { entryId: item.entryId } : {}),
				...(item.approvalId ? { approvalId: item.approvalId } : {}),
			});
		for (const task of seed.tasks)
			await inbox.addTask({
				title: task.title,
				...(task.ownerBotId ? { ownerBotId: task.ownerBotId } : {}),
				...(task.due ? { due: task.due } : {}),
				source: task.source,
			});
		const curated = new Set(curatedEntries().map((entry) => entry.id));
		await writeDoc(
			sql,
			accountId,
			"custom-servers",
			seed.catalog.filter((entry) => !curated.has(entry.id)),
		);
		await writeDoc(
			sql,
			accountId,
			"connections",
			Object.fromEntries(
				seed.catalog
					.filter((entry) => entry.connection)
					.map((entry) => [entry.id, { status: "connected", connectedAt: entry.connection!.connectedAt ?? Date.now() }]),
			),
		);
		for (const item of seed.vault)
			await vaultPut(sql, config.kek, accountId, { ...item, value: `seeded-${item.id}` } as VaultInput, config.devVaultOrigins);
		await setCountry(sql, accountId, "US");
		if (seed.billing.credits > 0)
			await grantCredits(sql, accountId, Math.round(seed.billing.credits * 100), `seed:${accountId}`);
		await applyBilling(sql, accountId, [
			{ type: "plan", status: seed.billing.plan === "trial" ? "trialing" : seed.billing.plan, at: Date.now() },
		]);
		for (const limit of seed.payments.limits)
			await setLimit(sql, accountId, limit.botId, { perPurchase: limit.perPurchase * 100, perMonth: limit.perMonth * 100 });
	});
	return { bots: seed.bots.length };
}

/** Development seeding: messages appended to the bot's own conversation, as if they had been said. */
async function seedHistory(
	config: DevSeedConfig,
	accountId: string,
	botId: string,
	messages: { role: "user" | "assistant"; text: string; at: number }[],
): Promise<void> {
	if (messages.length === 0) return;
	const ref = await config.database.account(accountId, (sql) => botModel(sql, botId));
	if (!ref) throw new Error(`bot ${botId} has no model`);
	const usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const woken = await config.runner().wake(botId, accountId, async (bot) => {
		const root = await bot.harness.root(BACKGROUND_CONTEXT);
		for (let start = 0; start < messages.length; start += 500)
			await root.commit(async (tx) => {
				for (const message of messages.slice(start, start + 500))
					await tx.appendEntry(root.id, {
						kind: message.role === "user" ? UserEntry.kind : AssistantEntry.kind,
						model: [
							message.role === "user"
								? { role: "user", content: message.text, timestamp: message.at }
								: {
										role: "assistant",
										content: [{ type: "text", text: message.text }],
										api: ref.provider,
										provider: ref.provider,
										model: ref.modelId,
										usage,
										stopReason: "stop",
										timestamp: message.at,
									},
						],
					});
			}, BACKGROUND_CONTEXT);
	});
	if (woken.where !== "here") throw new Error(`bot ${botId} is held by another process; seed its history there`);
}
