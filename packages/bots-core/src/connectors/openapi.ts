// OpenAPI servers: an API described by an OpenAPI 3 document becomes a server whose
// tools are its operations, one per operationId. GET and HEAD are reads; anything else is a write, so it asks first as
// any app write does. A tool's input is its path and query parameters by name, and `body` for a JSON request body.
// Header and cookie parameters are left out: the sign-in is the only header a call sets. Documents are JSON or YAML.
import { destroysByName } from "@knightcode/bots-protocol";
import type { ServerTool } from "./mcp-servers.ts";

/** Where and how an operation is called. */
export interface OpenApiOperation {
	method: string;
	path: string;
	params: { name: string; in: "path" | "query" }[];
	body: boolean;
}

/** An OpenAPI server's tools, each carrying its operation. */
export type OpenApiTool = ServerTool & { op: OpenApiOperation };

const METHODS = ["get", "put", "post", "delete", "patch", "head", "options"];
const TOOLS_MAX = 200;
/** How deep `$ref`s are followed, and how many schema nodes one document may expand to. */
const REF_DEPTH = 8;
const NODES_MAX = 50_000;
const BASE_MAX = 2_048;

type Node = Record<string, unknown>;
const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && !Array.isArray(value);

/** The API's base address and its operations as tools; throws, saying what is wrong, when the document is not usable. */
export function importOpenApi(document: unknown, documentUrl: string): { base: string; tools: OpenApiTool[] } {
	if (!isNode(document) || typeof document.openapi !== "string" || !document.openapi.startsWith("3."))
		throw new Error("That is not an OpenAPI 3 document.");
	const base = baseOf(document, documentUrl);
	if (!isNode(document.paths) || Object.keys(document.paths).length === 0)
		throw new Error("The OpenAPI document has no paths.");
	const budget = { nodes: 0 };
	const tools: OpenApiTool[] = [];
	const names = new Set<string>();
	for (const [path, item] of Object.entries(document.paths)) {
		if (!isNode(item)) continue;
		const shared = Array.isArray(item.parameters) ? item.parameters : [];
		for (const method of METHODS) {
			const operation = item[method];
			if (!isNode(operation) || typeof operation.operationId !== "string") continue;
			const name = operation.operationId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
			if (!name || names.has(name) || tools.length >= TOOLS_MAX) continue;
			names.add(name);
			const properties: Node = {};
			const required: string[] = [];
			const params: OpenApiOperation["params"] = [];
			// An operation's own parameter replaces the path item's of the same name and place.
			const all = new Map<string, Node>();
			for (const raw of [...shared, ...(Array.isArray(operation.parameters) ? operation.parameters : [])]) {
				const parameter = resolve(document, raw, budget);
				if (isNode(parameter) && typeof parameter.name === "string")
					all.set(`${parameter.in}:${parameter.name}`, parameter);
			}
			for (const parameter of all.values()) {
				const where = parameter.in;
				if ((where !== "path" && where !== "query") || properties[parameter.name as string]) continue;
				const key = parameter.name as string;
				params.push({ name: key, in: where });
				const schema = isNode(parameter.schema) ? expand(document, parameter.schema, budget, 0) : { type: "string" };
				properties[key] = {
					...(isNode(schema) ? schema : {}),
					...(typeof parameter.description === "string" ? { description: parameter.description.slice(0, 500) } : {}),
				};
				if (parameter.required === true || where === "path") required.push(key);
			}
			const requestBody = resolve(document, operation.requestBody, budget);
			const json =
				isNode(requestBody) && isNode(requestBody.content) ? requestBody.content["application/json"] : undefined;
			const body = isNode(json);
			if (body) {
				properties.body = isNode(json.schema) ? expand(document, json.schema, budget, 0) : { type: "object" };
				if (isNode(requestBody) && requestBody.required === true) required.push("body");
			}
			const summary = [operation.summary, operation.description].find((text) => typeof text === "string") as
				string | undefined;
			tools.push({
				name,
				description: `${method.toUpperCase()} ${path}${summary ? `: ${summary}` : ""}`.slice(0, 1000),
				read: method === "get" || method === "head",
				...(method === "delete" || (method !== "get" && method !== "head" && destroysByName(name))
					? { destructive: true }
					: {}),
				inputSchema: { type: "object", properties, ...(required.length ? { required } : {}) },
				op: { method: method.toUpperCase(), path, params, body },
			});
		}
	}
	if (tools.length === 0) throw new Error("The OpenAPI document has no operations with an operationId.");
	return { base, tools };
}

/** The first server's address, its variables at their defaults, read against the document's own address. */
function baseOf(document: Node, documentUrl: string): string {
	const server = Array.isArray(document.servers) && isNode(document.servers[0]) ? document.servers[0] : undefined;
	let raw = typeof server?.url === "string" ? server.url : "/";
	if (raw.length > BASE_MAX) throw new Error("The OpenAPI server address is too long.");
	const variables = isNode(server?.variables) ? server.variables : {};
	raw = raw.replace(/\{([^}]+)\}/g, (whole, key: string) => {
		const variable = variables[key];
		return isNode(variable) && typeof variable.default === "string" ? variable.default : whole;
	});
	let url: URL;
	try {
		url = new URL(raw, documentUrl);
	} catch {
		throw new Error("The OpenAPI server address is not a URL.");
	}
	if (/\{|\}/.test(url.href)) throw new Error("The OpenAPI server address has a variable with no default.");
	return url.href.replace(/\/+$/, "");
}

/** A `$ref` to this document's components, followed; anything else as it is. */
function resolve(document: Node, value: unknown, budget: { nodes: number }, depth = 0): unknown {
	if (!isNode(value) || typeof value.$ref !== "string") return value;
	if (depth >= REF_DEPTH || !value.$ref.startsWith("#/")) return {};
	let target: unknown = document;
	for (const part of value.$ref.slice(2).split("/"))
		target = isNode(target) ? target[part.replace(/~1/g, "/").replace(/~0/g, "~")] : undefined;
	budget.nodes++;
	return resolve(document, target, budget, depth + 1);
}

/** A schema with its `$ref`s inlined (to a depth, within the node budget): models are not given references. */
function expand(document: Node, schema: unknown, budget: { nodes: number }, depth: number): unknown {
	if (++budget.nodes > NODES_MAX) throw new Error("The OpenAPI document is too large to use.");
	if (Array.isArray(schema)) return schema.map((item) => expand(document, item, budget, depth));
	if (!isNode(schema)) return schema;
	if (typeof schema.$ref === "string")
		return depth >= REF_DEPTH
			? { type: "object" }
			: expand(document, resolve(document, schema, budget), budget, depth + 1);
	return Object.fromEntries(
		Object.entries(schema).map(([key, value]) => [key, expand(document, value, budget, depth)]),
	);
}

/** The request for one call: its address (path and query filled in) and its JSON body, if any. */
export function openApiRequest(
	base: string,
	op: OpenApiOperation,
	args: Record<string, unknown>,
): { url: string; method: string; body?: string } {
	let path = op.path;
	const query = new URLSearchParams();
	for (const param of op.params) {
		const value = args[param.name];
		if (value === undefined || value === null) {
			if (param.in === "path") throw new Error(`${param.name} is needed.`);
			continue;
		}
		const text = typeof value === "object" ? JSON.stringify(value) : String(value);
		if (param.in === "path") path = path.replaceAll(`{${param.name}}`, encodeURIComponent(text));
		else if (Array.isArray(value)) for (const item of value) query.append(param.name, String(item));
		else query.append(param.name, text);
	}
	const search = query.toString();
	return {
		url: `${base}${path}${search ? `?${search}` : ""}`,
		method: op.method,
		...(op.body && args.body !== undefined ? { body: JSON.stringify(args.body) } : {}),
	};
}
