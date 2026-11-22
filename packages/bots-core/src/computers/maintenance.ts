// Maintenance actions (spec section 7): Stop shuts down now (after a save), Update saves then rebuilds on the current
// image, Recover recreates a broken computer from the last save, Reset returns to the last save and discards unsaved
// changes. Each is a recorded job that holds off new runs while it works and reports its steps.
// Copied from the Worker's computer/maintenance.ts unchanged.
import type { ComputerProvider } from "./provider.ts";

export type MaintenanceKind = "stop" | "update" | "recover" | "reset";

export interface MaintenanceSteps {
	provider: ComputerProvider;
	id: string;
	running: boolean;
	/** Saves the workspace as a new generation. */
	save(): Promise<void>;
	/**
	 * Wakes a sleeping machine that kept its memory, which holds everything since its last save; false when there is
	 * none. Absent when the machine is running, keeps no memory asleep, or this job is already past its save.
	 */
	wake?(): Promise<boolean>;
	/** Starts the computer from the newest completed save (snapshot or archive). */
	restore(): Promise<void>;
	progress(step: string): void;
}

export async function runMaintenance(kind: MaintenanceKind, steps: MaintenanceSteps): Promise<void> {
	const { provider, id } = steps;
	switch (kind) {
		case "stop":
			if (steps.running) {
				steps.progress("Saving the workspace");
				await steps.save();
			}
			steps.progress("Stopping");
			await provider.stop(id);
			return;
		case "update":
			// Asleep with its memory kept, the machine is woken to be saved too: rebuilding without that would throw
			// away everything since the last save.
			if (steps.running || (await steps.wake?.())) {
				steps.progress("Saving the workspace");
				await steps.save();
			}
			steps.progress("Rebuilding on the current image");
			await provider.destroy(id);
			await provider.provision(id);
			steps.progress("Restoring the workspace");
			await steps.restore();
			return;
		case "recover":
		case "reset":
			// Nothing unsaved is kept: a broken computer cannot be saved, and Reset discards on purpose.
			steps.progress(kind === "recover" ? "Recreating the computer" : "Discarding unsaved changes");
			await provider.destroy(id);
			await provider.provision(id);
			steps.progress("Restoring the last save");
			await steps.restore();
			return;
	}
}
