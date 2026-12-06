/** Per-process directory watches only for explicitly approved, enabled development sources. */
import { watch, type FSWatcher } from "node:fs";
import type { ResultOf } from "@knightcode/app-server-protocol";

export class DesktopDevelopmentWatcher {
	private readonly watches = new Map<string, FSWatcher>();
	/** Sources whose watch failed. Watching one again on the reload that follows would fail and reload without end. */
	private readonly failed = new Set<string>();
	private readonly changed: () => void;
	private pending: ReturnType<typeof setTimeout> | undefined;
	private disposed = false;

	constructor(changed: () => void) {
		this.changed = changed;
	}

	update(status: ResultOf<"desktopExtension/list">): void {
		if (this.disposed) return;
		const sources = new Set(
			status.safeMode || !status.preview
				? []
				: status.extensions
						.filter((entry) => entry.approved && entry.enabled && entry.dev)
						.map((entry) => entry.source),
		);
		for (const [source, watcher] of this.watches) {
			if (sources.has(source)) continue;
			watcher.close();
			this.watches.delete(source);
		}
		for (const source of this.failed) if (!sources.has(source)) this.failed.delete(source);
		for (const source of sources) {
			if (this.watches.has(source) || this.failed.has(source)) continue;
			try {
				const watcher = watch(source, { recursive: true, persistent: false }, () => this.schedule());
				watcher.on("error", (error) => {
					watcher.close();
					this.watches.delete(source);
					this.fail(source, error);
					this.schedule();
				});
				this.watches.set(source, watcher);
			} catch (error) {
				// Filesystem boundary: the folder is gone, or the system is out of watches.
				this.fail(source, error);
			}
		}
	}

	/** Let the next update watch again what failed before, as after an explicit reload. */
	retry(): void {
		this.failed.clear();
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		for (const watcher of this.watches.values()) watcher.close();
		this.watches.clear();
		if (this.pending) clearTimeout(this.pending);
	}

	private fail(source: string, error: unknown): void {
		this.failed.add(source);
		process.stderr.write(`Desktop extension watch ${source} stopped until Reload extensions: ${String(error)}\n`);
	}

	private schedule(): void {
		if (this.disposed) return;
		if (this.pending) clearTimeout(this.pending);
		this.pending = setTimeout(() => {
			this.pending = undefined;
			this.changed();
		}, 100);
		this.pending.unref();
	}
}
