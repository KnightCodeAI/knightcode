// Holds the KnightCode Bots server packages to their layering (apps/bots/docs/plans/node-runtime.md, section 7.2, and
// the layout it follows). Walks every tracked source file of those packages, reads its imports, and fails on any that
// crosses a boundary. Old violations that predate a rule are frozen in bots-import-boundaries.allowlist.json with a
// reason; anything new fails. Run: node --test scripts/checks/bots-import-boundaries.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ALLOWLIST_FILE = "scripts/checks/bots-import-boundaries.allowlist.json";
const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const MAX_FILES_PER_FOLDER = 40;
const MAX_LINES_PER_FILE = 1000;

/** The workspace packages the rules know, by import name. */
const PACKAGES = {
	"@knightcode/bots-protocol": "packages/bots-protocol",
	"@knightcode/bots-core": "packages/bots-core",
	"@knightcode/bots-ports": "packages/bots-ports",
	"@knightcode/bots-adapters": "packages/bots-adapters",
	"@knightcode/bots-db": "packages/bots-db",
	"@knightcode/bots-ui": "packages/bots-ui",
	"@knightcode/bots-api": "apps/bots-api",
	"@knightcode/bots-worker": "apps/bots-worker",
};

/** The shared libraries bots-core may import at runtime, through their portable entry points only. */
const ENGINE_LIBRARIES = ["@knightcode/durable", "@knightcode/chord", "@knightcode/ai", "@knightcode/mcp", "@knightcode/env"];
/** An entry point that only works on one runtime: `.../node`, `.../bun`, `.../cloudflare`, or a path under one. */
const RUNTIME_SPECIFIC_ENTRY = /\/(?:node|bun|cloudflare)(?:\/|$)/;

/** Code these rules cover; everything else in the repository is out of scope. */
const SCOPE = [
	"packages/bots-protocol/src",
	"packages/bots-core/src",
	"packages/bots-ports/src",
	"packages/bots-adapters/src",
	"packages/bots-db/src",
	"apps/bots-api/src",
	"apps/bots-worker/src",
	"infra/bots/src",
];

const isTestCode = (file) => /(?:^|\/)test\//.test(file) || /\.(?:test|spec)\.[^/]+$/.test(file) || /\/testing\//.test(file);
const isGenerated = (file) => file.startsWith("packages/bots-db/src/generated/");
const packageOf = (file) => Object.values(PACKAGES).find((dir) => file.startsWith(`${dir}/`)) ?? (file.startsWith("infra/bots/") ? "infra/bots" : undefined);
const scopedName = (specifier) => (specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0]);
const isBuiltin = (specifier) => specifier.startsWith("node:") || builtinModules.includes(scopedName(specifier));
const isWorkspace = (specifier) => specifier.startsWith("@knightcode/");
const isVendor = (specifier) => !specifier.startsWith(".") && !isBuiltin(specifier) && !isWorkspace(specifier);

/** Which workspace packages each package may import, and whether only as types. `runtime: false` means types only. */
const MAY_IMPORT = {
	"packages/bots-protocol": { "@knightcode/schema": true, "@knightcode/chord": true },
	"packages/bots-core": {
		"@knightcode/bots-protocol": true,
		"@knightcode/bots-ports": false,
		"@knightcode/schema": true,
		...Object.fromEntries(ENGINE_LIBRARIES.map((name) => [name, true])),
	},
	"packages/bots-ports": { "@knightcode/bots-protocol": true },
	// The per-bot harness storage (src/harness-storage.ts) opens durable's Postgres storage: that entry point only.
	"packages/bots-db": { "@knightcode/bots-protocol": true, "@knightcode/bots-ports": false, "@knightcode/durable": true },
};
/** Packages that may import any workspace package. */
const ANYTHING = new Set(["packages/bots-adapters", "apps/bots-api", "apps/bots-worker", "infra/bots"]);
/** Vendor packages allowed outside `bots-adapters/src/providers/`: runtimes and drivers, not vendor SDKs. */
const VENDOR_ALLOWED_OUTSIDE_PROVIDERS = {
	"packages/bots-protocol": ["typebox"],
	"packages/bots-db": ["pg", "@prisma/adapter-pg", "@prisma/client"],
	"apps/bots-api": ["hono", "@hono/node-server", "ws", "pg"],
	"apps/bots-worker": ["hono", "@hono/node-server", "pg"],
	"infra/bots": [],
};
/** Vendor packages bots-adapters may use in its shared code (outside providers/): drivers, the HTTP client, and the
 * chart renderer (no service behind it). */
const ADAPTERS_SHARED_VENDORS = ["pg", "undici", "@resvg/resvg-wasm"];

// One left-to-right scan: comments and strings are consumed as they are met, so "import" inside them is never read
// as code.
const TOKEN = new RegExp(
	[
		String.raw`\/\/[^\n]*`,
		String.raw`\/\*[\s\S]*?\*\/`,
		String.raw`(?<![\w$.])(import|export)\b\s*(type\s+)?(?:(?:[\w$]+|\*(?:\s*as\s+[\w$]+)?|\{[^}]*\})(?:\s*,\s*(?:\*\s*as\s+[\w$]+|\{[^}]*\}))?\s*from\s*)?["']([^"'\n]+)["']`,
		String.raw`(?<![\w$.])(import|require)\s*\(\s*["']([^"'\n]+)["']`,
		String.raw`"(?:\\.|[^"\\\n])*"`,
		String.raw`'(?:\\.|[^'\\\n])*'`,
		String.raw`\x60(?:\\[\s\S]|[^\\\x60])*\x60`,
	].join("|"),
	"g",
);

/** Every import, re-export, import() and require() in a source text. `type` is true for a type-only one. */
export function extractImports(source) {
	const imports = [];
	for (const match of source.matchAll(TOKEN)) {
		if (match[3]) {
			// `import { type A, type B } from "x"` is type-only too: every specifier is a type.
			const braces = /\{([^}]*)\}/.exec(match[0])?.[1];
			const allTypes = braces !== undefined && /^[^,]+$|,/.test(braces) && braces.split(",").map((s) => s.trim()).filter(Boolean).every((s) => s.startsWith("type "));
			const sideEffectOnly = !/\bfrom\b/.test(match[0]);
			imports.push({ specifier: match[3], type: Boolean(match[2]) || (allTypes && !sideEffectOnly && !/^\s*(?:import|export)\s+[\w$]+\s*,/.test(match[0])) });
		} else if (match[5]) imports.push({ specifier: match[5], type: false });
	}
	return imports;
}

/** The rules: each gets the importing file, its package and one import, and answers with a reason or nothing. */
function violationOf(file, pkg, { specifier, type }) {
	const test = isTestCode(file);
	if (pkg !== "infra/bots" && pkg !== "apps/bots-api" && pkg !== "apps/bots-worker" && /process\.env/.test("")) return undefined;
	if (isWorkspace(specifier)) {
		const name = scopedName(specifier);
		if (name === "@knightcode/bots-ui" && !test) return "server code never imports the UI package";
		if (ANYTHING.has(pkg)) return undefined;
		const rules = MAY_IMPORT[pkg];
		if (!rules || !(name in rules)) return `${pkg} may not import ${name}`;
		if (rules[name] === false && !type) return `${pkg} may import ${name} only as types (use \`import type\`)`;
		if (pkg === "packages/bots-core" && ENGINE_LIBRARIES.includes(name) && RUNTIME_SPECIFIC_ENTRY.test(specifier.slice(name.length)))
			return `${pkg} may import ${name} only through its portable entry points, not ${specifier}`;
		if (pkg === "packages/bots-db" && name === "@knightcode/durable" && specifier !== "@knightcode/durable/storage/postgres")
			return `${pkg} may import only @knightcode/durable/storage/postgres from durable, not ${specifier}`;
		return undefined;
	}
	if (!isVendor(specifier) || test) return undefined;
	const vendor = scopedName(specifier);
	if (pkg === "packages/bots-adapters") {
		if (/^packages\/bots-adapters\/src\/providers\/[^/]+\/[^/]+\//.test(file)) return undefined;
		return ADAPTERS_SHARED_VENDORS.includes(vendor) ? undefined : `vendor SDK ${vendor} outside bots-adapters/src/providers/`;
	}
	if (pkg === "packages/bots-core") return `bots-core imports no vendor package (${vendor})`;
	if (pkg === "packages/bots-ports") return `bots-ports imports no vendor package (${vendor})`;
	return (VENDOR_ALLOWED_OUTSIDE_PROVIDERS[pkg] ?? []).includes(vendor) ? undefined : `vendor SDK ${vendor} outside bots-adapters/src/providers/`;
}

/** A provider folder imports no other provider's folder. */
function crossProviderViolation(file, specifier) {
	const own = /^packages\/bots-adapters\/src\/providers\/([^/]+\/[^/]+)\//.exec(file)?.[1];
	// Only provider code is bound by this; composition roots import whichever providers they pick.
	if (!own) return undefined;
	const target = /^@knightcode\/bots-adapters\/providers\/([^/]+\/[^/]+)/.exec(specifier)?.[1] ?? relativeProvider(file, specifier);
	if (!target) return undefined;
	if (own === target) return undefined;
	return `a provider imports no other provider's folder (${target})`;
}

function relativeProvider(file, specifier) {
	if (!specifier.startsWith(".")) return undefined;
	const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
	return /^packages\/bots-adapters\/src\/providers\/([^/]+\/[^/]+)/.exec(resolved)?.[1];
}

/** Every rule over a set of files: { file, specifier, reason }[]. `sources` maps a file to its text. */
export function findViolations(sources) {
	const found = [];
	for (const [file, text] of Object.entries(sources)) {
		const pkg = packageOf(file);
		if (!pkg || isGenerated(file)) continue;
		for (const imported of extractImports(text)) {
			const reason = violationOf(file, pkg, imported) ?? crossProviderViolation(file, imported.specifier);
			if (reason) found.push({ file, specifier: imported.specifier, reason });
		}
		// Only the composition root reads the environment; core, ports, adapters and db never do.
		const readsEnv = /\bprocess\.env\b/.test(stripCommentsAndStrings(text));
		if (readsEnv && !isTestCode(file) && !/\/(?:composition|main|migrate)\.ts$/.test(file))
			found.push({ file, specifier: "process.env", reason: "only composition.ts (and an app's main) reads process.env" });
		if (!isTestCode(file) && text.split("\n").length > MAX_LINES_PER_FILE)
			found.push({ file, specifier: "", reason: `over ${MAX_LINES_PER_FILE} lines` });
	}
	const perFolder = {};
	for (const file of Object.keys(sources)) if (packageOf(file) && !isTestCode(file) && !isGenerated(file)) perFolder[path.posix.dirname(file)] = (perFolder[path.posix.dirname(file)] ?? 0) + 1;
	for (const [folder, count] of Object.entries(perFolder))
		if (count > MAX_FILES_PER_FOLDER) found.push({ file: folder, specifier: "", reason: `over ${MAX_FILES_PER_FOLDER} code files in one folder` });
	return found;
}

function stripCommentsAndStrings(text) {
	return text.replace(TOKEN, (match) => (match.startsWith("/") || /^["'\x60]/.test(match) ? "" : match));
}

function trackedSources() {
	const listed = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "--", ...SCOPE], { cwd: root, encoding: "utf8" });
	const files = listed.split("\n").filter((file) => SOURCE.test(file));
	return Object.fromEntries(files.map((file) => [file, readFileSync(path.join(root, file), "utf8")]));
}

const key = ({ file, specifier, reason }) => `${file} | ${specifier} | ${reason}`;

test("the Bots server packages keep their layering", () => {
	const allowlist = JSON.parse(readFileSync(path.join(root, ALLOWLIST_FILE), "utf8"));
	const allowed = new Set(allowlist.entries.map((entry) => entry.key));
	const fresh = findViolations(trackedSources()).filter((violation) => !allowed.has(key(violation)));
	assert.deepEqual(fresh.map(key), [], `New layering violations. Fix them, or (old code only) add each to ${ALLOWLIST_FILE} with a reason.`);
});

test("every allowlist entry still names a real violation", () => {
	const allowlist = JSON.parse(readFileSync(path.join(root, ALLOWLIST_FILE), "utf8"));
	const current = new Set(findViolations(trackedSources()).map(key));
	const stale = allowlist.entries.filter((entry) => !current.has(entry.key)).map((entry) => entry.key);
	assert.deepEqual(stale, [], "Remove these allowlist entries: the violations are gone.");
	for (const entry of allowlist.entries) assert.ok(entry.reason?.trim(), `allowlist entry without a reason: ${entry.key}`);
});

// The rules themselves, on made-up files.
const rule = (file, text) => findViolations({ [file]: text }).map((violation) => violation.reason);

test("bots-core may import the engine libraries at runtime, through portable entry points only", () => {
	assert.deepEqual(rule("packages/bots-core/src/runs/a.ts", 'import { defineTool } from "@knightcode/durable";'), []);
	assert.deepEqual(rule("packages/bots-core/src/runs/a.ts", 'import { diffRevisions } from "@knightcode/chord/delta";'), []);
	assert.deepEqual(rule("packages/bots-core/src/runs/a.ts", 'import { McpClient } from "@knightcode/mcp";'), []);
	assert.match(rule("packages/bots-core/src/runs/a.ts", 'import { openNodeSqliteStorage } from "@knightcode/durable/storage/sqlite/node";')[0] ?? "", /portable entry points/);
	assert.match(rule("packages/bots-core/src/runs/a.ts", 'import { x } from "@knightcode/chord/sqlite/cloudflare";')[0] ?? "", /portable entry points/);
	assert.match(rule("packages/bots-core/src/runs/a.ts", 'import { registerBunOAuthFlows } from "@knightcode/ai/bun";')[0] ?? "", /portable entry points/);
});

test("bots-core imports bots-ports as types only, and nothing server-side", () => {
	assert.deepEqual(rule("packages/bots-core/src/a.ts", 'import type { JobName } from "@knightcode/bots-ports";'), []);
	assert.deepEqual(rule("packages/bots-core/src/a.ts", 'import { type JobName } from "@knightcode/bots-ports";'), []);
	assert.match(rule("packages/bots-core/src/a.ts", 'import { JOB_NAMES } from "@knightcode/bots-ports";')[0] ?? "", /only as types/);
	assert.match(rule("packages/bots-core/src/a.ts", 'import { openDatabase } from "@knightcode/bots-db";')[0] ?? "", /may not import/);
	assert.match(rule("packages/bots-core/src/a.ts", 'import { S3Client } from "@aws-sdk/client-s3";')[0] ?? "", /no vendor package/);
});

test("bots-db imports durable's Postgres storage and nothing else of it", () => {
	assert.deepEqual(rule("packages/bots-db/src/a.ts", 'import { PostgresStorage } from "@knightcode/durable/storage/postgres";'), []);
	assert.match(rule("packages/bots-db/src/a.ts", 'import { Harness } from "@knightcode/durable";')[0] ?? "", /only @knightcode\/durable\/storage\/postgres/);
});

test("vendor SDKs stay in their own provider folder", () => {
	assert.deepEqual(rule("packages/bots-adapters/src/providers/object-storage/s3/index.ts", 'import { S3Client } from "@aws-sdk/client-s3";'), []);
	assert.match(rule("packages/bots-adapters/src/files/a.ts", 'import { S3Client } from "@aws-sdk/client-s3";')[0] ?? "", /outside bots-adapters/);
	assert.match(rule("apps/bots-api/src/a.ts", 'import { S3Client } from "@aws-sdk/client-s3";')[0] ?? "", /outside bots-adapters/);
	assert.match(rule("packages/bots-adapters/src/providers/email/smtp/index.ts", 'import { x } from "../cloudflare/index.ts";')[0] ?? "", /other provider/);
	assert.match(rule("packages/bots-adapters/src/providers/email/smtp/index.ts", 'import { x } from "@knightcode/bots-adapters/providers/email/resend";')[0] ?? "", /other provider/);
});

test("only composition roots read process.env; comments and strings do not count", () => {
	assert.match(rule("packages/bots-db/src/a.ts", "const url = process.env.DATABASE_URL;")[0] ?? "", /process\.env/);
	assert.deepEqual(rule("packages/bots-db/src/a.ts", '// process.env is read in composition.ts\nconst s = "process.env";'), []);
	assert.deepEqual(rule("apps/bots-api/src/composition.ts", "const url = process.env.DATABASE_URL;"), []);
});

test("server code never imports the UI package, and type-only imports are told apart", () => {
	assert.match(rule("apps/bots-api/src/a.ts", 'import { App } from "@knightcode/bots-ui";')[0] ?? "", /UI package/);
	assert.deepEqual(
		extractImports('import type { A } from "a"; import { type B, type C } from "b"; import { D, type E } from "c"; export * from "d";').map((i) => i.type),
		[true, true, false, false],
	);
});
