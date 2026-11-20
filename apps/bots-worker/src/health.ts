// The worker's health endpoint. Railway and compose check `/healthz`: it answers while the job runner is running, and
// says how many jobs this process has run, by name, since it started.
import { Hono } from "hono";

export interface WorkerState {
	running(): boolean;
	jobsRun(): Readonly<Record<string, number>>;
}

/** Builds the health app. */
export function createHealthApp(state: WorkerState): Hono {
	const app = new Hono();
	app.get("/healthz", (c) => {
		const running = state.running();
		return c.json({ ok: running, jobsRun: state.jobsRun() }, running ? 200 : 503);
	});
	app.notFound((c) => c.json({ error: "not_found" }, 404));
	return app;
}
