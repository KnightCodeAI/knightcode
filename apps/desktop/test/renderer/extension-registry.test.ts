import {
	defineDesktopExtension,
	type experimental_CommandContext,
	type experimental_DesktopApp,
} from "@knightcodeai/cli/desktop";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SurfaceHost } from "../../src/renderer/extensions/surface.tsx";
import { expect, test, vi } from "vitest";
import { ExtensionRegistry } from "../../src/renderer/extensions/registry.ts";

test("a selected throwing provider is quarantined before diagnostics can reenter selection", async () => {
	const context = { sidebarOpen: false };
	const error = new Error("availability failed");
	const report = vi.fn(() => registry.resolveProvider("layout", "builtin.layout/default", undefined, context));
	const registry = new ExtensionRegistry(report);
	const available = vi.fn(() => {
		throw error;
	});
	registry
		.prepare(
			"external",
			defineDesktopExtension((app) => {
				app.experimental_registerProvider({
					id: "unselected",
					surface: "layout",
					experimental_available: available,
					experimental_render: () => null,
				});
			}),
			"reviewed-revision",
		)
		.commit();
	const declaration = registry.getSnapshot()[0]!;
	registry.resolveProvider("layout", "builtin.layout/default", "external/unselected", context);
	await Promise.resolve();
	expect(available).toHaveBeenCalledOnce();
	expect(report).toHaveBeenCalledExactlyOnceWith("external", error, "reviewed-revision");
	expect(registry.getSnapshot()).not.toContain(declaration);
	expect(declaration.signal.aborted).toBe(true);
});

test("conditional hides use the current command context and never become startup hints", () => {
	const registry = new ExtensionRegistry();
	registry
		.prepare(
			"external",
			defineDesktopExtension((app) => {
				app.experimental_hideNavigation({
					id: "home",
					target: "home",
					experimental_available: (context) => !!context.thread,
				});
			}),
			"reviewed-revision",
		)
		.commit();
	expect(registry.hiddenNavigation({ sidebarOpen: false })).toEqual([]);
	expect(registry.hiddenNavigation({ sidebarOpen: false, thread: { id: "t", cwd: "/repo" } })).toMatchObject([
		{ target: "home" },
	]);
	expect(registry.hiddenNavigation()).toEqual([]);
});

test.each(["layout", "settings", "settingsNav"] as const)(
	"recovery mounts only built-in %s contributions",
	(surface) => {
		const registry = new ExtensionRegistry();
		const render = vi.fn(() => null);
		const available = vi.fn(() => true);
		registry.register(
			"builtin.recovery",
			defineDesktopExtension((app) => {
				app.experimental_registerProvider({
					id: "default",
					surface,
					experimental_render: () => createElement("b", null, "Recovery"),
				});
			}),
		);
		registry.register(
			"external",
			defineDesktopExtension((app) => {
				app.experimental_registerProvider({
					id: "favorite",
					surface,
					experimental_available: available,
					experimental_render: render,
				});
				app.experimental_registerSlot({
					id: "slot",
					surface,
					experimental_available: available,
					experimental_render: render,
				});
			}),
		);
		const html = renderToStaticMarkup(
			createElement(SurfaceHost, {
				registry,
				surface,
				builtin: "builtin.recovery/default",
				preferred: "external/favorite",
				context: { sidebarOpen: false },
				builtinOnly: true,
			}),
		);
		expect(html).toContain("Recovery");
		expect(render).not.toHaveBeenCalled();
		expect(available).not.toHaveBeenCalled();
	},
);

test("a prepared candidate stays stale even if a newer publication is disposed", () => {
	const registry = new ExtensionRegistry();
	registry.register(
		"owner",
		defineDesktopExtension((app) => app.experimental_registerCommand(command("A"))),
	);
	const stale = registry.prepare(
		"owner",
		defineDesktopExtension((app) => app.experimental_registerCommand(command("B"))),
	);
	const current = registry
		.prepare(
			"owner",
			defineDesktopExtension((app) => app.experimental_registerCommand(command("C"))),
		)
		.commit();
	current.dispose();
	expect(() => stale.commit()).toThrow(/newer registration/);
	expect(registry.getSnapshot()).toEqual([]);
});

test("a prepared revision stays inert until commit and a stale disposer cannot remove its replacement", () => {
	const registry = new ExtensionRegistry();
	const snapshots: string[][] = [];
	const old = registry.register(
		"owner",
		defineDesktopExtension((app) => app.experimental_registerCommand(command("old"))),
	);
	registry.subscribe(() => snapshots.push(registry.commands({ sidebarOpen: true }).map((entry) => entry.id)));
	const candidate = registry.prepare(
		"owner",
		defineDesktopExtension((app) => app.experimental_registerCommand(command("new"))),
		"new-revision",
	);
	expect(snapshots).toEqual([]);
	expect(registry.commands({ sidebarOpen: true })[0]!.id).toBe("owner/old");
	const next = candidate.commit();
	expect(snapshots).toEqual([["owner/new"]]);
	expect(registry.getSnapshot()[0]!.revision).toBe("new-revision");
	old.dispose();
	expect(registry.commands({ sidebarOpen: true })[0]!.id).toBe("owner/new");
	next.dispose();
	expect(registry.getSnapshot()).toEqual([]);
});

test("a failed or abandoned candidate preserves the old working revision", () => {
	const registry = new ExtensionRegistry();
	registry.register(
		"owner",
		defineDesktopExtension((app) => app.experimental_registerCommand(command("old"))),
	);
	expect(() =>
		registry.prepare(
			"owner",
			defineDesktopExtension(() => {
				throw new Error("bad candidate");
			}),
			"bad",
		),
	).toThrow("bad candidate");
	const candidate = registry.prepare(
		"owner",
		defineDesktopExtension((app) => app.experimental_registerCommand(command("new"))),
		"new",
	);
	candidate.dispose();
	expect(() => candidate.commit()).toThrow(/closed/);
	expect(registry.commands({ sidebarOpen: true }).map((entry) => entry.id)).toEqual(["owner/old"]);
});

test("pages and hidden rail entries publish atomically, retain hidden pages, and disappear on disposal", () => {
	const registry = new ExtensionRegistry();
	const candidate = registry.prepare(
		"pages",
		defineDesktopExtension((app) => {
			app.experimental_registerPage({
				id: "workspace",
				label: "Workspace",
				hidden: true,
				experimental_render: () => "workspace",
			});
			app.experimental_hideNavigation({ id: "hide-home", target: "home" });
		}),
		"rev",
	);
	expect(registry.pages(context)).toEqual([]);
	expect(registry.hiddenNavigation()).toEqual([]);
	const handle = candidate.commit();
	expect(registry.pages(context).map((entry) => entry.id)).toEqual(["pages/workspace"]);
	expect(registry.pages(context)[0]!.contribution.hidden).toBe(true);
	expect(registry.hiddenNavigation()).toEqual([{ owner: "pages", revision: "rev", target: "home" }]);
	handle.dispose();
	expect(registry.pages(context)).toEqual([]);
	expect(registry.hiddenNavigation()).toEqual([]);
});

test("panel tabs stage inertly and retire with their exact registration set", () => {
	const registry = new ExtensionRegistry();
	const candidate = registry.prepare(
		"panels",
		defineDesktopExtension((app) => {
			app.experimental_registerPanelTab({ id: "live", label: "Live", experimental_render: () => "live" });
		}),
	);
	expect(registry.panelTabs(context)).toEqual([]);
	const handle = candidate.commit();
	expect(registry.panelTabs(context).map((entry) => entry.id)).toEqual(["panels/live"]);
	handle.dispose();
	expect(registry.panelTabs(context)).toEqual([]);
});

const context: experimental_CommandContext = { sidebarOpen: true };
const command = (id: string, order = 0) => ({ id, order, label: () => id, experimental_run: () => {} });

test("declarations stay inert until registration, then publish once in order, owner and registration order", () => {
	const registry = new ExtensionRegistry();
	const changed = vi.fn();
	registry.subscribe(changed);
	const setup = vi.fn((app: experimental_DesktopApp) => {
		app.experimental_registerCommand(command("second"));
		app.experimental_registerCommand(command("first"));
	});
	const extension = defineDesktopExtension(setup);
	expect(setup).not.toHaveBeenCalled();
	registry.register("z", extension);
	registry.register(
		"a",
		defineDesktopExtension((app) => {
			app.experimental_registerCommand(command("normal"));
			app.experimental_registerCommand(command("early", -1));
		}),
	);
	expect(registry.commands(context).map((entry) => entry.id)).toEqual(["a/early", "a/normal", "z/second", "z/first"]);
	expect(changed).toHaveBeenCalledTimes(2);
});

test("duplicate ids across kinds reject the whole set without publishing and clean up setup", () => {
	const registry = new ExtensionRegistry();
	const cleanup = vi.fn();
	const changed = vi.fn();
	registry.subscribe(changed);
	expect(() =>
		registry.register(
			"bad",
			defineDesktopExtension((app) => {
				app.experimental_onDispose(cleanup);
				app.experimental_registerCommand(command("same"));
				app.experimental_registerSlot({ id: "same", surface: "feedback", experimental_render: () => null });
			}),
		),
	).toThrow(/duplicate.*bad\/same/i);
	expect(registry.getSnapshot()).toEqual([]);
	expect(changed).not.toHaveBeenCalled();
	expect(cleanup).toHaveBeenCalledOnce();
});

test("promise-returning setup rejects the whole set, cleans up and reports its eventual rejection", async () => {
	const report = vi.fn();
	const registry = new ExtensionRegistry(report);
	const cleanup = vi.fn();
	const changed = vi.fn();
	registry.subscribe(changed);
	const failure = new Error("async setup failed");
	let result!: Promise<void>;
	let signal!: AbortSignal;
	let rejection: unknown;
	try {
		registry.register(
			"async",
			defineDesktopExtension((app) => {
				signal = app.experimental_signal;
				result = (async () => {
					app.experimental_onDispose(cleanup);
					app.experimental_registerCommand(command("partial"));
					throw failure;
				})();
				return result;
			}),
		);
	} catch (error) {
		rejection = error;
	}
	await expect(result).rejects.toBe(failure);
	expect(rejection).toEqual(expect.objectContaining({ message: expect.stringMatching(/setup.*synchronous/i) }));
	expect(registry.getSnapshot()).toEqual([]);
	expect(changed).not.toHaveBeenCalled();
	expect(cleanup).toHaveBeenCalledOnce();
	expect(signal.aborted).toBe(true);
	expect(report).toHaveBeenCalledWith("async", failure);
	registry.register(
		"async",
		defineDesktopExtension((app) => {
			app.experimental_registerCommand(command("replacement"));
		}),
	);
	expect(registry.commands(context).map((entry) => entry.id)).toEqual(["async/replacement"]);
});

test("resolved promises and thenables also reject synchronous setup without publication", async () => {
	for (const result of [
		Promise.resolve(),
		{
			then(resolve: () => void) {
				resolve();
			},
		},
	]) {
		const registry = new ExtensionRegistry();
		const cleanup = vi.fn();
		expect(() =>
			registry.register(
				"async",
				defineDesktopExtension((app) => {
					app.experimental_onDispose(cleanup);
					app.experimental_registerCommand(command("partial"));
					return result;
				}),
			),
		).toThrow(/setup.*synchronous/i);
		expect(registry.getSnapshot()).toEqual([]);
		expect(cleanup).toHaveBeenCalledOnce();
		await Promise.resolve(result);
	}
});

test("async setup cannot register entries after its first await", async () => {
	const report = vi.fn();
	const registry = new ExtensionRegistry(report);
	let result!: Promise<void>;
	let rejection: unknown;
	try {
		registry.register(
			"async",
			defineDesktopExtension((app) => {
				result = (async () => {
					app.experimental_registerCommand(command("partial"));
					await Promise.resolve();
					app.experimental_registerCommand(command("late"));
				})();
				return result;
			}),
		);
	} catch (error) {
		rejection = error;
	}
	await expect(result).rejects.toThrow(/closed/i);
	expect(rejection).toEqual(expect.objectContaining({ message: expect.stringMatching(/setup.*synchronous/i) }));
	expect(registry.getSnapshot()).toEqual([]);
	expect(report).toHaveBeenCalledWith("async", expect.objectContaining({ message: expect.stringMatching(/closed/i) }));
});

test("duplicate owners cannot replace a published set", () => {
	const registry = new ExtensionRegistry();
	const extension = defineDesktopExtension((app) => {
		app.experimental_registerCommand(command("one"));
	});
	registry.register("owner", extension);
	expect(() => registry.register("owner", extension)).toThrow(/owner/i);
	expect(registry.commands(context).map((entry) => entry.id)).toEqual(["owner/one"]);
});

test("untyped declarations cannot offer a slot-only surface as a selectable provider", () => {
	const registry = new ExtensionRegistry();
	expect(() =>
		registry.register(
			"bad-surface",
			defineDesktopExtension((app) => {
				// External JavaScript can ignore the SDK's provider-surface vocabulary.
				app.experimental_registerProvider({
					id: "wrong",
					surface: "homeSection",
					experimental_render: () => null,
				} as unknown as Parameters<typeof app.experimental_registerProvider>[0]);
			}),
		),
	).toThrow(/provider surface/);
	expect(registry.getSnapshot()).toEqual([]);
});

test("unsupported apiVersion rejects before setup or publication", () => {
	const registry = new ExtensionRegistry();
	const setup = vi.fn();
	expect(() => registry.register("future", defineDesktopExtension(setup, { apiVersion: 2 }))).toThrow(/apiVersion/);
	expect(setup).not.toHaveBeenCalled();
	expect(registry.getSnapshot()).toEqual([]);
});

test("disposal is idempotent, aborts async work, removes entries and continues after a throwing disposer", () => {
	const errors = vi.fn();
	const registry = new ExtensionRegistry(errors);
	const cleanup = vi.fn();
	let signal!: AbortSignal;
	const handle = registry.register(
		"owner",
		defineDesktopExtension((app) => {
			signal = app.experimental_signal;
			app.experimental_registerCommand(command("one"));
			app.experimental_onDispose(cleanup);
			app.experimental_onDispose(() => {
				throw new Error("cleanup failed");
			});
		}),
	);
	handle.dispose();
	handle.dispose();
	expect(signal.aborted).toBe(true);
	expect(registry.getSnapshot()).toEqual([]);
	expect(cleanup).toHaveBeenCalledOnce();
	expect(errors).toHaveBeenCalledWith("owner", expect.objectContaining({ message: "cleanup failed" }));
	registry.register(
		"owner",
		defineDesktopExtension((app) => {
			app.experimental_registerCommand(command("two"));
		}),
	);
	handle.dispose();
	expect(registry.commands(context).map((entry) => entry.id)).toEqual(["owner/two"]);
});

test("set disposal revokes every command before setup or registration abort listeners run", () => {
	const registry = new ExtensionRegistry();
	const run = vi.fn();
	let setupSignal!: AbortSignal;
	const handle = registry.register(
		"owner",
		defineDesktopExtension((app) => {
			setupSignal = app.experimental_signal;
			app.experimental_registerCommand({ ...command("first"), experimental_run: run });
			app.experimental_registerCommand({ ...command("second"), experimental_run: run });
		}),
	);
	const entries = registry.commands(context);
	const snapshots: string[][] = [];
	for (const signal of [setupSignal, ...entries.map((entry) => entry.signal)]) {
		signal.addEventListener("abort", () => {
			snapshots.push(registry.commands(context).map((entry) => entry.id));
			for (const entry of entries) registry.runCommand(entry, context);
		});
	}
	handle.dispose();
	handle.dispose();
	expect(snapshots).toEqual([[], [], []]);
	expect(run).not.toHaveBeenCalled();
});

test("individual disposal revokes its command before abort listeners while other commands remain usable", () => {
	const registry = new ExtensionRegistry();
	const run = vi.fn();
	const other = vi.fn();
	let remove!: () => void;
	registry.register(
		"owner",
		defineDesktopExtension((app) => {
			const first = app.experimental_registerCommand({ ...command("first"), experimental_run: run });
			remove = () => first.dispose();
			app.experimental_registerCommand({ ...command("second"), experimental_run: other });
		}),
	);
	const [first, second] = registry.commands(context);
	const snapshots: string[][] = [];
	first!.signal.addEventListener("abort", () => {
		snapshots.push(registry.commands(context).map((entry) => entry.id));
		registry.runCommand(first!, context);
		registry.runCommand(second!, context);
	});
	remove();
	remove();
	expect(snapshots).toEqual([["owner/second"]]);
	expect(run).not.toHaveBeenCalled();
	expect(other).toHaveBeenCalledOnce();
});

test("registration handles dispose individual entries before or after publication", () => {
	const registry = new ExtensionRegistry();
	let remove!: () => void;
	registry.register(
		"owner",
		defineDesktopExtension((app) => {
			app.experimental_registerCommand(command("staged")).dispose();
			const handle = app.experimental_registerCommand(command("live"));
			remove = () => handle.dispose();
		}),
	);
	expect(registry.commands(context).map((entry) => entry.id)).toEqual(["owner/live"]);
	remove();
	remove();
	expect(registry.getSnapshot()).toEqual([]);
});

test("disposing an individual registration aborts only its async work", () => {
	const registry = new ExtensionRegistry();
	let remove!: () => void;
	registry.register(
		"owner",
		defineDesktopExtension((app) => {
			const first = app.experimental_registerCommand(command("first"));
			remove = () => first.dispose();
			app.experimental_registerCommand(command("second"));
		}),
	);
	const [first, second] = registry.commands(context);
	remove();
	expect(first!.signal.aborted).toBe(true);
	expect(second!.signal.aborted).toBe(false);
});

test("setup failure rolls back registrations and cleanup; retained registration callbacks cannot publish later", () => {
	const registry = new ExtensionRegistry();
	const cleanup = vi.fn();
	let late!: () => void;
	expect(() =>
		registry.register(
			"bad",
			defineDesktopExtension((app) => {
				app.experimental_onDispose(cleanup);
				late = () => {
					app.experimental_registerCommand(command("late"));
				};
				app.experimental_registerCommand(command("one"));
				throw new Error("setup failed");
			}),
		),
	).toThrow("setup failed");
	expect(cleanup).toHaveBeenCalledOnce();
	expect(late).toThrow(/closed/i);
	expect(registry.getSnapshot()).toEqual([]);
});

test("commands receive the supplied context, availability and signal; disposed commands cannot run", () => {
	const registry = new ExtensionRegistry();
	const run = vi.fn();
	const handle = registry.register(
		"owner",
		defineDesktopExtension((app) => {
			app.experimental_registerCommand({
				...command("one"),
				experimental_available: (ctx) => !!ctx.thread,
				experimental_run: run,
			});
		}),
	);
	expect(registry.commands(context)).toEqual([]);
	const explicit = { ...context, thread: { id: "A", cwd: "/A" } };
	const entry = registry.commands(explicit)[0]!;
	registry.runCommand(entry, explicit);
	expect(run).toHaveBeenCalledWith(explicit, entry.signal);
	handle.dispose();
	registry.runCommand(entry, { ...context, thread: { id: "B", cwd: "/B" } });
	expect(run).toHaveBeenCalledOnce();
});

test("a command rejection after disposal cannot report against a newer activation", async () => {
	const report = vi.fn();
	const registry = new ExtensionRegistry(report);
	let reject!: (error: Error) => void;
	const old = registry.register(
		"owner",
		defineDesktopExtension((app) => {
			app.experimental_registerCommand({
				...command("async"),
				experimental_run: () =>
					new Promise<void>((_resolve, rejectRun) => {
						reject = rejectRun;
					}),
			});
		}),
	);
	registry.runCommand(registry.commands(context)[0]!, context);
	old.dispose();
	registry.register(
		"owner",
		defineDesktopExtension((app) => {
			app.experimental_registerCommand(command("new"));
		}),
	);
	reject(new Error("Old asynchronous work failed"));
	await Promise.resolve();
	expect(report).not.toHaveBeenCalled();
	expect(registry.commands(context).map((entry) => entry.id)).toEqual(["owner/new"]);
});

test("a retained command label callback cannot run after its registration retires", () => {
	const registry = new ExtensionRegistry();
	let reads = 0;
	const handle = registry.register(
		"owner",
		defineDesktopExtension((app) => {
			app.experimental_registerCommand({
				id: "label",
				label: () => {
					reads++;
					return "Label";
				},
				experimental_run() {},
			});
		}),
	);
	const entry = registry.commands(context)[0]!;
	expect(registry.commandLabel(entry, context)).toBe("Label");
	handle.dispose();
	expect(registry.commandLabel(entry, context)).toBeUndefined();
	expect(reads).toBe(1);
});

test("a throwing command label is contained instead of crashing the palette", async () => {
	const report = vi.fn();
	const registry = new ExtensionRegistry(report);
	registry.register(
		"bad",
		defineDesktopExtension((app) => {
			app.experimental_registerCommand({
				...command("one"),
				label: () => {
					throw new Error("bad label");
				},
			});
		}),
	);
	expect(registry.commandLabel(registry.commands(context)[0]!, context)).toBeUndefined();
	// The palette reads labels while it renders, when reporting would update another view.
	expect(report).not.toHaveBeenCalled();
	await Promise.resolve();
	expect(report).toHaveBeenCalledWith("bad", expect.objectContaining({ message: "bad label" }));
	expect(registry.commands(context)).toEqual([]);
});

test("a command that returns a plain value ran; it did not fail", async () => {
	const report = vi.fn();
	const registry = new ExtensionRegistry(report);
	registry.register(
		"plain",
		defineDesktopExtension((app) => {
			app.experimental_registerCommand({ ...command("one"), experimental_run: (() => true) as unknown as () => void });
		}),
	);
	registry.runCommand(registry.commands(context)[0]!, context);
	await Promise.resolve();
	expect(report).not.toHaveBeenCalled();
});

test.each(["a", "shift+a", "enter", "mod+", "mod+shift", "ctrl shift a", "hyper+k"])(
	"a command cannot claim the shortcut %j",
	(keys) => {
		const registry = new ExtensionRegistry(() => {});
		const extension = defineDesktopExtension((app) => {
			app.experimental_registerCommand({ ...command("one"), defaultKeys: [keys] });
		});
		expect(() => registry.register("keys", extension)).toThrow(/Invalid shortcut/);
	},
);

test("a command may claim a modified key or a function key", () => {
	const registry = new ExtensionRegistry(() => {});
	registry.register(
		"keys",
		defineDesktopExtension((app) => {
			app.experimental_registerCommand({ ...command("one"), defaultKeys: ["mod+shift+y", "alt+k", "f9", "shift+f9"] });
		}),
	);
	expect(registry.commands(context)).toHaveLength(1);
});

test("provider default ignores import order; missing and unavailable choices fall back without changing preference", () => {
	for (const owners of [
		["external", "builtin"],
		["builtin", "external"],
	]) {
		const registry = new ExtensionRegistry();
		for (const owner of owners)
			registry.register(
				owner,
				defineDesktopExtension((app) => {
					app.experimental_registerProvider({ id: "toasts", surface: "feedback", experimental_render: () => null });
				}),
			);
		registry.register(
			"unavailable",
			defineDesktopExtension((app) => {
				app.experimental_registerProvider({
					id: "toasts",
					surface: "feedback",
					experimental_available: () => false,
					experimental_render: () => null,
				});
			}),
		);
		const preference = { provider: "missing/toasts" };
		for (const preferred of [undefined, preference.provider, "unavailable/toasts"])
			expect(registry.resolveProvider("feedback", "builtin/toasts", preferred, context)?.id).toBe("builtin/toasts");
		expect(preference.provider).toBe("missing/toasts");
		expect(registry.resolveProvider("feedback", "builtin/toasts", "external/toasts", context)?.id).toBe(
			"external/toasts",
		);
	}
});
