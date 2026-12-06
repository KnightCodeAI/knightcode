/** Window-local, atomic contribution sets and their owned lifetimes. Built-ins use this same path. */
import type {
	experimental_Command,
	experimental_CommandContext,
	experimental_DesktopApp,
	experimental_DesktopExtension,
	experimental_Disposable,
	experimental_Page,
	experimental_FileOpener,
	experimental_FileIntent,
	experimental_NavigationVisibility,
	experimental_SettingsPage,
	experimental_SettingsSection,
	experimental_Surface,
	experimental_SurfaceContribution,
	experimental_ThemePreset,
} from "@knightcodeai/cli/desktop";
import { isCommandShortcut } from "../../shared/keybindings.ts";
import { STRUCTURAL_BUILTINS } from "./providers.ts";
import type { DesktopActivationBinding } from "@knightcode/app-server-protocol";
import type { FrontendActivation } from "./activation.ts";

export type Registration = {
	id: string;
	owner: string;
	revision?: string;
	activation?: FrontendActivation;
	sequence: number;
	signal: AbortSignal;
	quarantine(error: unknown, recovery?: "fallback"): void;
	reportError(error: unknown, recovery?: "fallback"): void;
} & (
	| { kind: "command"; contribution: experimental_Command }
	| { kind: "slot" | "provider"; contribution: experimental_SurfaceContribution }
	| { kind: "page"; contribution: experimental_Page }
	| { kind: "panelTab"; contribution: experimental_Page }
	| { kind: "fileOpener"; contribution: experimental_FileOpener }
	| { kind: "navigationVisibility"; contribution: experimental_NavigationVisibility }
	| { kind: "settingsSection"; contribution: experimental_SettingsSection }
	| { kind: "themePreset"; contribution: experimental_ThemePreset }
);

export type CommandRegistration = Extract<Registration, { kind: "command" }>;
export type SurfaceRegistration = Extract<Registration, { kind: "slot" | "provider" | "page" | "panelTab" }>;
export type SettingsSectionRegistration = Extract<Registration, { kind: "settingsSection" }>;
export type ThemePresetRegistration = Extract<Registration, { kind: "themePreset" }>;

export class ExtensionRegistry {
	private entries: readonly Registration[] = [];
	/** Surfaces some slot fills, so the many empty slot hosts need not look for entries or a context. */
	private slotSurfaces: ReadonlySet<experimental_Surface> = new Set();
	private quarantined = new WeakSet<Registration>();
	/** Registrations that threw where the built-in took over, by their own signal. */
	private fallen = new WeakSet<AbortSignal>();
	private owners = new Map<string, () => void>();
	private ownership = new Map<string, { token: object; references: number }>();
	private preparing = new Set<string>();
	private listeners = new Set<() => void>();
	private sequence = 0;
	private report: (owner: string, error: unknown, revision?: string, binding?: DesktopActivationBinding) => void;

	constructor(
		report: (owner: string, error: unknown, revision?: string, binding?: DesktopActivationBinding) => void = (
			owner,
			error,
		) => console.error(owner, error),
	) {
		this.report = (owner, error, revision, binding) => {
			if (binding) report(owner, error, revision, binding);
			else if (revision === undefined) report(owner, error);
			else report(owner, error, revision);
		};
	}

	getSnapshot = (): readonly Registration[] => this.entries;

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	};

	/** Gate changes invalidate readers without replacing registrations or their retained editor lifetimes. */
	invalidate(): void {
		this.entries = [...this.entries];
		for (const listener of this.listeners) listener();
	}

	/** Register a new owner; replacement requires an explicitly prepared revision. */
	register(owner: string, extension: experimental_DesktopExtension): experimental_Disposable {
		if (this.owners.has(owner)) throw new Error(`Extension owner already registered: ${owner}`);
		return this.prepare(owner, extension).commit();
	}

	/** Validate a candidate without disturbing the live set; commit is a single publication. */
	prepare(
		owner: string,
		extension: experimental_DesktopExtension,
		revision?: string,
		activation?: FrontendActivation,
	): experimental_Disposable & { commit(): experimental_Disposable } {
		// Declaration-policy boundary: identities and supported versions cannot be expressed by these string/number types.
		if (!/^[a-zA-Z0-9._-]+$/.test(owner)) throw new Error(`Invalid extension owner: ${owner}`);
		if (extension.apiVersion !== 1) throw new Error(`Unsupported desktop apiVersion: ${extension.apiVersion}`);
		if (this.preparing.has(owner)) throw new Error(`Extension owner is preparing: ${owner}`);
		const previous = this.owners.get(owner);
		const ownership = this.ownership.get(owner) ?? { token: {}, references: 0 };
		ownership.references++;
		this.ownership.set(owner, ownership);
		const publication = ownership.token;
		this.preparing.add(owner);
		const lifetime = new AbortController();
		const staged: Registration[] = [];
		const signals = new Map<AbortSignal, AbortController>();
		const disposers: (() => void)[] = [];
		let phase: "preparing" | "prepared" | "published" | "closed" = "preparing";
		const dispose = () => {
			if (phase === "closed") return;
			const published = phase === "published";
			phase = "closed";
			// Abort listeners may re-enter command dispatch, so revoke the whole set before invoking them.
			if (published) this.publish(this.entries.filter((entry) => !staged.includes(entry)));
			lifetime.abort();
			for (const controller of signals.values()) controller.abort();
			signals.clear();
			if (this.owners.get(owner) === dispose) this.owners.delete(owner);
			if (--ownership.references === 0) this.ownership.delete(owner);
			for (const cleanup of disposers.reverse()) {
				try {
					cleanup();
				} catch (error) {
					this.report(owner, error, revision);
				}
			}
		};
		const add = (entry: Registration): experimental_Disposable => {
			if (phase !== "preparing") throw new Error("The registration set is closed.");
			staged.push(entry);
			entry.quarantine = (error, recovery) => {
				if (this.quarantined.has(entry) || entry.signal.aborted) return;
				this.quarantined.add(entry);
				// Availability can run during render. Fence it immediately, then notify outside render.
				queueMicrotask(() => {
					entry.reportError(error, recovery);
					this.publish(this.entries.filter((other) => other !== entry));
					signals.get(entry.signal)?.abort();
					signals.delete(entry.signal);
				});
			};
			let disposed = false;
			return {
				dispose: () => {
					if (disposed) return;
					disposed = true;
					const controller = signals.get(entry.signal);
					const at = staged.indexOf(entry);
					if (at >= 0) staged.splice(at, 1);
					if (phase === "published") this.publish(this.entries.filter((other) => other !== entry));
					controller?.abort();
					signals.delete(entry.signal);
				},
			};
		};
		const metadata = (id: string) => {
			if (phase !== "preparing") throw new Error("The registration set is closed.");
			const controller = new AbortController();
			const signal = activation ? AbortSignal.any([controller.signal, activation.signal]) : controller.signal;
			signals.set(signal, controller);
			return {
				id: `${owner}/${id}`,
				owner,
				revision,
				activation,
				sequence: this.sequence++,
				signal,
				quarantine: (_error: unknown, _recovery?: "fallback") => {},
				reportError: (error: unknown, recovery?: "fallback") => {
					if (phase !== "published" || signal.aborted) return;
					// A ready host-owned fallback is not a failed activation; preserve S5 sibling controls and their epoch.
					const recovered = recovery === "fallback" && activation?.admitted();
					if (recovery === "fallback") this.fallen.add(signal);
					if (!recovered) activation?.fail(error);
					this.report(owner, error, revision, recovered ? undefined : activation?.binding);
				},
			};
		};
		const app: experimental_DesktopApp = {
			experimental_signal: activation ? AbortSignal.any([lifetime.signal, activation.signal]) : lifetime.signal,
			experimental_registerPage: (contribution) => add({ ...metadata(contribution.id), kind: "page", contribution }),
			experimental_registerPanelTab: (contribution) =>
				add({ ...metadata(contribution.id), kind: "panelTab", contribution }),
			experimental_registerFileOpener: (contribution) =>
				add({ ...metadata(contribution.id), kind: "fileOpener", contribution }),
			experimental_hideNavigation: (contribution) =>
				add({ ...metadata(contribution.id), kind: "navigationVisibility", contribution }),
			experimental_registerCommand: (contribution) =>
				add({ ...metadata(contribution.id), kind: "command", contribution }),
			experimental_registerSlot: (contribution) => add({ ...metadata(contribution.id), kind: "slot", contribution }),
			experimental_registerItemRenderer: (contribution) =>
				add({
					...metadata(contribution.id),
					kind: "slot",
					contribution: { ...contribution, surface: "transcriptItem" },
				}),
			experimental_registerMessageAction: (contribution) =>
				add({
					...metadata(contribution.id),
					kind: "slot",
					contribution: { ...contribution, surface: "messageActions" },
				}),
			experimental_registerProvider: (contribution) =>
				add({ ...metadata(contribution.id), kind: "provider", contribution }),
			experimental_registerSettingsSection: (contribution) =>
				add({ ...metadata(contribution.id), kind: "settingsSection", contribution }),
			experimental_registerThemePreset: (contribution) =>
				add({ ...metadata(contribution.id), kind: "themePreset", contribution }),
			experimental_onDispose: (cleanup) => {
				if (phase !== "preparing") throw new Error("The registration set is closed.");
				disposers.push(cleanup);
			},
		};
		try {
			const result: unknown = extension.experimental_setup(app);
			// Declaration-policy boundary: a void callback can return a promise, including another realm's thenable.
			if (
				result !== null &&
				(typeof result === "object" || typeof result === "function") &&
				"then" in result &&
				typeof result.then === "function"
			) {
				// Observe rejected async work even though its registration set is rejected synchronously.
				void Promise.resolve(result).catch((error: unknown) => this.report(owner, error, revision));
				throw new Error("Desktop extension setup must be synchronous.");
			}
			const ids = new Set<string>();
			for (const entry of staged) {
				// Declaration-policy boundary: local ids cannot contain another owner's namespace; order must be sortable.
				if (!/^[a-zA-Z0-9._-]+$/.test(entry.contribution.id)) throw new Error(`Invalid local id: ${entry.id}`);
				if (!Number.isFinite(entry.contribution.order ?? 0)) throw new Error(`Invalid order: ${entry.id}`);
				// Declaration-policy boundary: slot-only locations cannot be selected as replacement surfaces.
				if (entry.kind === "provider" && !Object.hasOwn(STRUCTURAL_BUILTINS, entry.contribution.surface))
					throw new Error(`Unsupported provider surface: ${entry.contribution.surface}`);
				// Declaration-policy boundary: a string type cannot say that a shortcut may not be a key people type.
				const invalid =
					entry.kind === "command" && entry.contribution.defaultKeys?.find((keys) => !isCommandShortcut(keys));
				if (invalid !== undefined && invalid !== false)
					throw new Error(
						`Invalid shortcut ${JSON.stringify(invalid)}: ${entry.id}. Use a modifier and a key, such as "mod+shift+y".`,
					);
				if (ids.has(entry.id)) throw new Error(`Duplicate registration: ${entry.id}`);
				ids.add(entry.id);
			}
			for (const entry of staged) {
				if (
					entry.kind === "fileOpener" &&
					!staged.some((tab) => tab.kind === "panelTab" && tab.contribution.id === entry.contribution.tab)
				)
					throw new Error(`File opener has no panel tab: ${entry.id}`);
			}
			phase = "prepared";
			return {
				dispose,
				commit: () => {
					if (phase !== "prepared") throw new Error("The registration set is closed.");
					if (ownership.token !== publication) {
						dispose();
						throw new Error("A newer registration set replaced this candidate.");
					}
					phase = "published";
					this.owners.set(owner, dispose);
					ownership.token = {};
					this.publish([...this.entries.filter((entry) => entry.owner !== owner), ...staged]);
					previous?.();
					return { dispose };
				},
			};
		} catch (error) {
			dispose();
			throw error;
		} finally {
			this.preparing.delete(owner);
		}
	}

	hasSlots(surface: experimental_Surface): boolean {
		return this.slotSurfaces.has(surface);
	}

	pages(context: experimental_CommandContext): Extract<Registration, { kind: "page" }>[] {
		return this.entries.filter(
			(entry): entry is Extract<Registration, { kind: "page" }> =>
				entry.kind === "page" && this.available(entry, context),
		);
	}

	panelTabs(context: experimental_CommandContext): Extract<Registration, { kind: "panelTab" }>[] {
		return this.entries.filter(
			(entry): entry is Extract<Registration, { kind: "panelTab" }> =>
				entry.kind === "panelTab" && this.available(entry, context),
		);
	}

	fileOpeners(intent: experimental_FileIntent): Extract<Registration, { kind: "fileOpener" }>[] {
		return this.entries.filter((entry): entry is Extract<Registration, { kind: "fileOpener" }> => {
			if (entry.kind !== "fileOpener" || !this.isAdmitted(entry)) return false;
			try {
				return entry.contribution.experimental_matches?.(intent) ?? true;
			} catch (error) {
				entry.reportError(error, "fallback");
				return false;
			}
		});
	}

	/** A page's admitted sections; the recovery page passes `builtinOnly`. */
	settingsSections(
		page: experimental_SettingsPage,
		context: experimental_CommandContext,
		builtinOnly: boolean,
	): SettingsSectionRegistration[] {
		return this.entries.filter(
			(entry): entry is SettingsSectionRegistration =>
				entry.kind === "settingsSection" &&
				entry.contribution.page === page &&
				(!builtinOnly || entry.owner.startsWith("builtin.")) &&
				(!entry.activation || entry.activation.admitted()) &&
				this.available(entry, context),
		);
	}

	themePresets(): ThemePresetRegistration[] {
		return this.entries.filter(
			(entry): entry is ThemePresetRegistration => entry.kind === "themePreset" && this.isAdmitted(entry),
		);
	}

	isAdmitted(entry: Registration): boolean {
		return (
			this.entries.includes(entry) &&
			!this.quarantined.has(entry) &&
			!entry.signal.aborted &&
			(entry.activation?.admitted() ?? true)
		);
	}

	hiddenNavigation(
		context?: experimental_CommandContext,
	): { owner: string; revision?: string; target: "home" | "profile" }[] {
		return this.entries.flatMap((entry) =>
			entry.kind === "navigationVisibility" &&
			this.isAdmitted(entry) &&
			(context ? this.available(entry, context) : !entry.contribution.experimental_available)
				? [{ owner: entry.owner, revision: entry.revision, target: entry.contribution.target }]
				: [],
		);
	}

	commands(context: experimental_CommandContext): CommandRegistration[] {
		return this.entries.filter(
			(entry): entry is CommandRegistration =>
				entry.kind === "command" &&
				(!entry.activation || entry.activation.admitted()) &&
				this.available(entry, context),
		);
	}

	commandLabel(entry: CommandRegistration, context: experimental_CommandContext): string | undefined {
		if (!this.entries.includes(entry) || entry.signal.aborted) return;
		try {
			return entry.contribution.label(context);
		} catch (error) {
			entry.quarantine(error);
			return undefined;
		}
	}

	runCommand(entry: CommandRegistration, context: experimental_CommandContext): void {
		if (
			!this.entries.includes(entry) ||
			(entry.activation && !entry.activation.admitted()) ||
			!this.available(entry, context)
		)
			return;
		try {
			// Executable author code: an arrow function that returns a boolean or a thenable is not a failed command.
			void Promise.resolve(entry.contribution.experimental_run(context, entry.signal)).catch((error: unknown) => {
				if (!entry.signal.aborted) this.report(entry.owner, error, entry.revision);
			});
		} catch (error) {
			if (!entry.signal.aborted) this.report(entry.owner, error, entry.revision);
		}
	}

	slots(
		surface: experimental_Surface,
		context: experimental_CommandContext,
		builtinOnly = false,
	): SurfaceRegistration[] {
		return this.entries.filter(
			(entry): entry is SurfaceRegistration =>
				entry.kind === "slot" &&
				entry.contribution.surface === surface &&
				(!builtinOnly || entry.owner.startsWith("builtin.")) &&
				this.available(entry, context),
		);
	}

	/** Explicit choice only; absence or unavailability never rewrites the caller's preference. */
	resolveProvider(
		surface: experimental_Surface,
		builtin: string,
		preferred: string | undefined,
		context: experimental_CommandContext,
		builtinOnly = false,
	): SurfaceRegistration | undefined {
		const find = (id: string | undefined) =>
			this.entries.find(
				(entry): entry is SurfaceRegistration =>
					entry.kind === "provider" &&
					entry.id === id &&
					entry.contribution.surface === surface &&
					(!builtinOnly || entry.owner.startsWith("builtin.")),
			);
		const preferredEntry = find(preferred);
		if (preferredEntry && this.available(preferredEntry, context)) return preferredEntry;
		const fallback = find(builtin);
		return fallback && fallback !== preferredEntry && this.available(fallback, context) ? fallback : undefined;
	}

	/** Whether the chosen provider is registered but threw, so its surface draws the built-in. */
	fellBack(entry: SurfaceRegistration): boolean {
		return this.fallen.has(entry.signal);
	}

	private available(entry: Registration, context: experimental_CommandContext): boolean {
		if (entry.signal.aborted || this.quarantined.has(entry)) return false;
		try {
			return (
				(entry.kind === "fileOpener" || entry.kind === "themePreset"
					? undefined
					: entry.contribution.experimental_available?.(context)) ?? true
			);
		} catch (error) {
			entry.quarantine(error);
			return false;
		}
	}

	private publish(entries: readonly Registration[]): void {
		if (entries.length === this.entries.length && entries.every((entry, index) => entry === this.entries[index]))
			return;
		this.entries = [...entries].sort(
			(a, b) =>
				(a.contribution.order ?? 0) - (b.contribution.order ?? 0) ||
				(a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0) ||
				a.sequence - b.sequence,
		);
		this.slotSurfaces = new Set(
			this.entries.flatMap((entry) => (entry.kind === "slot" ? [entry.contribution.surface] : [])),
		);
		for (const listener of this.listeners) listener();
	}
}
