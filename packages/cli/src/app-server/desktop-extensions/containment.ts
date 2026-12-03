/** Keep one extension backend's stray asynchronous error from ending the app server and every running thread. */
import { AsyncLocalStorage } from "node:async_hooks";

const backendCode = new AsyncLocalStorage<string>();

/** Run an extension's own code so work it leaves behind can be traced back to it. */
export function runBackendCode<T>(owner: string, work: () => T): T {
	return backendCode.run(owner, work);
}

/**
 * The owner whose staged backend the error's stack names, else the one whose code started the work when the stack
 * names no code at all (an aborted fetch). An error whose stack is in our own code is never blamed on an extension.
 */
export function backendErrorOwner(error: unknown, started = backendCode.getStore()): string | undefined {
	const stack = error instanceof Error ? (error.stack ?? "") : "";
	const staged = /desktop-artifacts[\\/]+([a-zA-Z0-9._-]+)[\\/]+[a-f0-9]{64}[\\/]+__backend[\\/]/.exec(stack)?.[1];
	if (staged) return staged;
	const namesCode = stack.split("\n").some((line) => /^\s+at /.test(line) && !/node:|\(native/.test(line));
	return namesCode ? undefined : started;
}

/** Report errors that belong to a backend; anything else still ends the process, as it does without this handler. */
export function containBackendErrors(report: (owner: string, message: string) => void): () => void {
	const handle = (error: unknown) => {
		const owner = backendErrorOwner(error);
		const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
		if (owner === undefined) {
			process.stderr.write(`${text}\n`);
			process.exit(1);
		}
		process.stderr.write(`Desktop extension ${owner}: uncaught error: ${text}\n`);
		report(owner, error instanceof Error ? error.message : String(error));
	};
	process.on("uncaughtException", handle);
	process.on("unhandledRejection", handle);
	return () => {
		process.off("uncaughtException", handle);
		process.off("unhandledRejection", handle);
	};
}
