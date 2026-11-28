// The account's client-facing state that no richer store owns, kept as documents: the profile's preferences and the
// sidebar (sections and per-bot and per-group flags). Copied from the Worker's user/account-state.ts, the parts the
// first slice reads; reactions, approvals, home routing, Tailscale, shared memory and billing preferences follow with
// their topics in phase 3b. Its edge changed from the object's SqlStorage to `Sql`, scoped to the account.
import type { Account, Section } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";
import { readDoc, updateDoc } from "./docs.ts";

export type BotFlags = {
	pinned?: boolean;
	archived?: boolean;
	/** Paused by the owner: nothing new starts until they resume it. */
	paused?: boolean;
	sectionId?: string;
	unread?: number;
	needsYou?: boolean;
	main?: boolean;
};
export type GroupFlags = { pinned?: boolean; unread?: number; needsYou?: boolean; autoAnswer?: boolean };
export type Sidebar = {
	sections: Section[];
	/** The pinned items' order; absent in sidebars saved before it existed. */
	pins?: string[];
	bots: Record<string, BotFlags>;
	groups: Record<string, GroupFlags>;
};
export type Profile = Pick<Account, "timeZone" | "helperModels"> & {
	name?: string;
	defaultModel?: Account["defaultModel"];
	/** Absent in profiles saved before favorites existed. */
	favoriteModels?: Account["favoriteModels"];
	keptOutApps?: string[];
	usageCaps?: Account["usageCaps"];
};

const SIDEBAR = (): Sidebar => ({ sections: [], bots: {}, groups: {} });
const PROFILE = (): Profile => ({ timeZone: "UTC", helperModels: {} });

/** One account's documents, in the transaction `sql` belongs to. */
export class AccountState {
	readonly #sql: Sql;
	readonly #accountId: string;

	constructor(sql: Sql, accountId: string) {
		this.#sql = sql;
		this.#accountId = accountId;
	}

	profile(): Promise<Profile> {
		return readDoc(this.#sql, this.#accountId, "profile", PROFILE);
	}
	updateProfile(patch: Partial<Profile>): Promise<Profile> {
		return updateDoc(this.#sql, this.#accountId, "profile", PROFILE, (profile) => ({ ...profile, ...patch }));
	}

	sidebar(): Promise<Sidebar> {
		return readDoc(this.#sql, this.#accountId, "sidebar", SIDEBAR);
	}
	async setBotFlags(botId: string, flags: BotFlags): Promise<void> {
		await updateDoc(this.#sql, this.#accountId, "sidebar", SIDEBAR, (sidebar) => {
			sidebar.bots[botId] = { ...sidebar.bots[botId], ...flags };
			// A bot lives in at most one section.
			if (flags.sectionId !== undefined)
				for (const section of sidebar.sections) {
					section.itemIds = section.itemIds.filter((id) => id !== botId);
					if (section.id === flags.sectionId) section.itemIds.push(botId);
				}
		});
	}
	async setGroupFlags(groupId: string, flags: GroupFlags): Promise<void> {
		await updateDoc(this.#sql, this.#accountId, "sidebar", SIDEBAR, (sidebar) => {
			sidebar.groups[groupId] = { ...sidebar.groups[groupId], ...flags };
		});
	}
	async setPins(itemIds: string[]): Promise<string[]> {
		await updateDoc(this.#sql, this.#accountId, "sidebar", SIDEBAR, (sidebar) => {
			sidebar.pins = itemIds;
		});
		return itemIds;
	}
	async setSections(sections: Section[]): Promise<Section[]> {
		await updateDoc(this.#sql, this.#accountId, "sidebar", SIDEBAR, (sidebar) => {
			sidebar.sections = sections;
			const placed = new Map(sections.flatMap((section) => section.itemIds.map((id) => [id, section.id] as const)));
			for (const [id, flags] of Object.entries(sidebar.bots)) {
				const sectionId = placed.get(id);
				if (sectionId) flags.sectionId = sectionId;
				else delete flags.sectionId;
			}
		});
		return sections;
	}
}
