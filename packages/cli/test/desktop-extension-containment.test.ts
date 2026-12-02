/** A backend's stray errors are reported as its own; every other error still ends the process. */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { backendErrorOwner } from "../src/app-server/desktop-extensions/containment.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const withStack = (stack: string) => Object.assign(new Error("x"), { stack });
const staged = `C:\\agent\\desktop-artifacts\\external-a1\\${"f".repeat(64)}\\__backend\\server.ts`;

describe("backendErrorOwner", () => {
	it("names the owner of a staged backend in the stack, on either path separator", () => {
		expect(backendErrorOwner(withStack(`Error: x\n    at tick (${staged}:3:9)`))).toBe("external-a1");
		expect(backendErrorOwner(withStack(`Error: x\n    at tick (${staged.replaceAll("\\", "/")}:3:9)`))).toBe(
			"external-a1",
		);
	});

	it("blames the code that started the work only when the stack names no code", () => {
		const aborted = "AbortError: This operation was aborted\n    at node:internal/deps/undici/undici:13502:13";
		expect(backendErrorOwner(withStack(aborted), "external-a1")).toBe("external-a1");
		expect(backendErrorOwner(withStack(aborted), undefined)).toBeUndefined();
		expect(backendErrorOwner(withStack("Error: x\n    at run (/app/server.ts:1:1)"), "external-a1")).toBeUndefined();
	});
});

describe("containBackendErrors", () => {
	// Runs in the same Bun the desktop ships, where rejections and timers behave differently from Node.
	const run = (entry: string, code: string) => {
		const root = mkdtempSync(join(tmpdir(), "kc-contain-"));
		roots.push(root);
		const directory = join(root, "desktop-artifacts", "external-a1", "f".repeat(64), "__backend");
		mkdirSync(directory, { recursive: true });
		writeFileSync(join(directory, "server.mjs"), code);
		writeFileSync(join(root, "core.mjs"), code);
		const source = pathToFileURL(join(import.meta.dirname, "../src/app-server/desktop-extensions/containment.ts")).href;
		const host = join(root, "host.ts");
		writeFileSync(
			host,
			`import { containBackendErrors } from ${JSON.stringify(source)};
import ${JSON.stringify(pathToFileURL(entry === "backend" ? join(directory, "server.mjs") : join(root, "core.mjs")).href)};
containBackendErrors((owner, message) => console.log("reported", owner, message));
setTimeout(() => { console.log("alive"); process.exit(0); }, 300);`,
		);
		const result = spawnSync("bun", [host], { encoding: "utf8" });
		return { code: result.status, out: result.stdout };
	};

	it.each([
		["a timer's throw", `setTimeout(() => { throw new Error("stray"); }, 20);`],
		["an unhandled rejection", `setTimeout(() => { void Promise.reject(new Error("stray")); }, 20);`],
	])("keeps the server alive after %s in a backend", (_name, code) => {
		const result = run("backend", code);
		expect(result.out).toContain("reported external-a1 stray");
		expect(result.out).toContain("alive");
		expect(result.code).toBe(0);
	});

	it.each([
		["a timer's throw", `setTimeout(() => { throw new Error("core"); }, 20);`],
		["an unhandled rejection", `setTimeout(() => { void Promise.reject(new Error("core")); }, 20);`],
	])("still exits after %s in our own code", (_name, code) => {
		const result = run("core", code);
		expect(result.out).not.toContain("alive");
		expect(result.code).toBe(1);
	});
});
