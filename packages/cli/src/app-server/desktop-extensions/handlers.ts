/** App-server endpoints for frontend-only native artifacts, consent and per-window diagnostics. */
import type { AppServerContext } from "../context.ts";
import { AppServerError } from "../errors.ts";
import type { Handlers } from "../server.ts";
import { containBackendErrors } from "./containment.ts";
import { DesktopExtensionManager } from "./manager.ts";
import { startDesktopControl } from "./control.ts";
import { DesktopDevelopmentWatcher } from "./watch.ts";
import { DesktopBackendRuntime } from "./runtime.ts";

const hosts = new WeakMap<AppServerContext, Handlers>();

export function desktopExtensionHandlers(ctx: AppServerContext): Handlers {
	const existing = hosts.get(ctx);
	if (existing) return existing;
	const manager = new DesktopExtensionManager(ctx.agentDir, {
		safeMode: process.env.KNIGHTCODE_DESKTOP_SAFE_MODE === "1",
		...(process.env.KNIGHTCODE_DESKTOP_VERSION ? { appVersion: process.env.KNIGHTCODE_DESKTOP_VERSION } : {}),
	});
	const runtime = new DesktopBackendRuntime(manager, ctx);
	let stopContaining = () => {};
	// A backend's cleanup may leave a stray rejection too, so containment ends only after every backend stopped.
	ctx.onDispose(() => runtime.dispose().finally(() => stopContaining()));
	ctx.onDispose(() => manager.dispose());
	const reload = (cause: "source" | "explicit") => {
		if (cause === "explicit") watcher.retry();
		ctx.broadcast("desktopExtension/changed", { reload: true });
		void runtime
			.reconcile(undefined, cause === "explicit")
			.catch((error: unknown) => process.stderr.write(`Desktop extension reload: ${String(error)}\n`));
	};
	const watcher = new DesktopDevelopmentWatcher(() => reload("source"));
	ctx.onDispose(() => watcher.dispose());
	if (process.env.KNIGHTCODE_CLIENT === "desktop") {
		stopContaining = containBackendErrors((owner, message) => runtime.reportBackend(owner, message));
		void startDesktopControl(ctx.agentDir, manager, () => reload("explicit"))
			.then((close) => ctx.onDispose(close))
			.catch((error: unknown) => process.stderr.write(`Desktop authoring controls: ${String(error)}\n`));
	}
	const handlers: Handlers = {
		"desktopExtension/window/connect": async (params, connection) => {
			await runtime.connect(params, connection);
			return {};
		},
		"desktopExtension/window/disconnect": async (params, connection) => {
			runtime.disconnect(params, connection);
			return {};
		},
		"desktopExtension/reconcile": async (params, connection) => {
			await runtime.reconcileWindow(params, connection);
			return {};
		},
		"desktopExtension/ack": async (params, connection) => {
			runtime.ack(params, connection);
			return {};
		},
		"desktopExtension/fail": async (params, connection) => {
			runtime.fail(params, connection);
			return {};
		},
		"desktopExtension/call": async (params, connection) => runtime.call(params, connection),
		"desktopExtension/cancel": async (params, connection) => {
			runtime.cancel(params, connection);
			return {};
		},
		"desktopExtension/subscribe": async (params, connection) => runtime.subscribe(params, connection),
		"desktopExtension/unsubscribe": async (params, connection) => {
			runtime.unsubscribe(params, connection);
			return {};
		},
		"desktopExtension/list": async ({ cwd, review }) => {
			const status = await manager.list(cwd, review).catch(async (error: unknown) => {
				// Stops what can no longer be shown or turned off; it fails with the same reason.
				await runtime.reconcile(cwd).catch(() => {});
				throw error;
			});
			if (review !== undefined) return status;
			watcher.update(status);
			// A removed package folder emits no watch event on Windows; retire what the inventory no longer finds.
			if (runtime.outlives(status)) {
				ctx.broadcast("desktopExtension/changed", {});
				void runtime
					.reconcile(cwd)
					.catch((error: unknown) => process.stderr.write(`Desktop extension removal: ${String(error)}\n`));
			}
			return status;
		},
		"desktopExtension/set": async (params) => {
			try {
				await manager.set(params);
			} catch (error) {
				throw new AppServerError("invalidParams", error instanceof Error ? error.message : String(error));
			}
			watcher.update(await manager.list(params.cwd));
			ctx.broadcast("desktopExtension/changed", {});
			await runtime.reconcile(params.cwd);
			return {};
		},
		// Off retires every live owner in every window through the coordinator; on activates approved ones again.
		"desktopExtension/preview/set": async ({ enabled }) => {
			manager.setPreview(enabled);
			ctx.broadcast("desktopExtension/changed", {});
			await runtime.reconcile(undefined, enabled);
			watcher.update(await manager.list());
			return {};
		},
		"desktopExtension/reload": async () => {
			watcher.retry();
			ctx.broadcast("desktopExtension/changed", { reload: true });
			await runtime.reconcile(undefined, true);
			return {};
		},
		"desktopExtension/diagnostic": async ({ owner, diagnostic }) => {
			manager.report(owner, diagnostic);
			return {};
		},
	};
	hosts.set(ctx, handlers);
	return handlers;
}
