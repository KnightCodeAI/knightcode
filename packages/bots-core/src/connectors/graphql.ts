// GraphQL servers: an endpoint's schema, read by introspection, becomes a server
// whose tools are its root fields. A Query field is a read; a Mutation field is a write, so it asks first as any app
// write does. A tool's input is the field's arguments; what it returns is a fixed selection of the result's scalar
// fields, two levels deep, so a call never asks for the whole graph.
import { destroysByName } from "@knightcode/bots-protocol";
import type { ServerTool } from "./mcp-servers.ts";

/**
 * The introspection query a check sends, reading type references `levels` deep. Gateways limit a query's depth (one
 * public endpoint refuses past 7), so a check asks with 3 levels and then 2; a reference cut short is then unknown.
 */
export function introspection(levels: number): string {
	let ref = "kind name";
	for (let level = 0; level < levels; level++) ref = `kind name ofType { ${ref} }`;
	return `query Introspection {
  __schema {
    queryType { name }
    mutationType { name }
    types {
      kind name description
      fields { name description args { name description type { ...Ref } } type { ...Ref } }
      inputFields { name description type { ...Ref } }
      enumValues { name }
    }
  }
}
fragment Ref on __Type { ${ref} }`;
}

/** Whether a type reference was cut short by the introspection's depth: a wrapper with nothing inside. */
const cutShort = (ref: Ref): boolean =>
	ref.kind === "NON_NULL" || ref.kind === "LIST" ? !ref.ofType || cutShort(ref.ofType) : false;

type Ref = { kind: string; name?: string | null; ofType?: Ref | null };
type Field = { name: string; description?: string | null; args?: InputValue[]; type: Ref };
type InputValue = { name: string; description?: string | null; type: Ref };
type FullType = {
	kind: string;
	name: string;
	fields?: Field[] | null;
	inputFields?: InputValue[] | null;
	enumValues?: { name: string }[] | null;
};

const TOOLS_MAX = 200;
const SELECTION_MAX = 2_000;
const INPUT_DEPTH = 3;

/** The schema's root fields as tools, each carrying the document it sends; throws when the answer is not a schema. */
export function importGraphql(answer: unknown): ServerTool[] {
	const schema = (answer as { data?: { __schema?: unknown } } | undefined)?.data?.__schema as
		{ queryType?: { name: string } | null; mutationType?: { name: string } | null; types?: FullType[] } | undefined;
	if (!schema?.types) {
		const said = (answer as { errors?: { message?: string }[] } | undefined)?.errors?.[0]?.message;
		throw new Error(
			`The server did not answer the GraphQL schema query${said ? `: ${said.slice(0, 200)}` : " (introspection may be off)"}.`,
		);
	}
	const types = new Map(schema.types.map((type) => [type.name, type]));
	const tools: ServerTool[] = [];
	for (const [root, operation] of [
		[schema.queryType?.name, "query"],
		[schema.mutationType?.name, "mutation"],
	] as const) {
		for (const field of (root ? types.get(root)?.fields : undefined) ?? []) {
			if (tools.length >= TOOLS_MAX || field.name.startsWith("__")) continue;
			const args = field.args ?? [];
			// An argument whose type was cut short cannot be declared: the field is left out rather than sent wrong.
			if (args.some((arg) => cutShort(arg.type))) continue;
			const properties = Object.fromEntries(
				args.map((arg) => [arg.name, describe(inputSchema(arg.type, types, 0), arg.description)]),
			);
			const required = args.filter((arg) => arg.type.kind === "NON_NULL").map((arg) => arg.name);
			const variables = args.map((arg) => `$${arg.name}: ${typeText(arg.type)}`).join(", ");
			const call = args.map((arg) => `${arg.name}: $${arg.name}`).join(", ");
			const selection = selectionOf(field.type, types, 0);
			const document = `${operation}${variables ? ` (${variables})` : ""} { ${field.name}${call ? `(${call})` : ""}${selection ? ` ${selection}` : ""} }`;
			tools.push({
				name: `${operation === "mutation" ? "mutate_" : ""}${field.name}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64),
				description:
					`${operation === "query" ? "Query" : "Mutation"} ${field.name}${field.description ? `: ${field.description}` : ""}`.slice(
						0,
						1000,
					),
				read: operation === "query",
				...(operation === "mutation" && destroysByName(field.name) ? { destructive: true } : {}),
				inputSchema: { type: "object", properties, ...(required.length ? { required } : {}) },
				graphql: document,
			});
		}
	}
	if (tools.length === 0) throw new Error("The GraphQL schema has no query or mutation fields.");
	return tools;
}

const describe = (schema: Record<string, unknown>, description?: string | null) =>
	description ? { ...schema, description: description.slice(0, 500) } : schema;

/** A type reference as GraphQL writes it: `[ID!]!`. */
function typeText(ref: Ref): string {
	if (ref.kind === "NON_NULL") return `${typeText(ref.ofType!)}!`;
	if (ref.kind === "LIST") return `[${typeText(ref.ofType!)}]`;
	return ref.name ?? "String";
}

/** An argument's JSON schema: scalars, enums, lists and input objects (to a depth). */
function inputSchema(ref: Ref, types: Map<string, FullType>, depth: number): Record<string, unknown> {
	if (ref.kind === "NON_NULL") return inputSchema(ref.ofType!, types, depth);
	if (ref.kind === "LIST") return { type: "array", items: inputSchema(ref.ofType!, types, depth) };
	const type = ref.name ? types.get(ref.name) : undefined;
	if (ref.kind === "ENUM") return { type: "string", enum: (type?.enumValues ?? []).map((value) => value.name) };
	if (ref.kind === "INPUT_OBJECT") {
		if (depth >= INPUT_DEPTH || !type?.inputFields) return { type: "object" };
		const fields = type.inputFields;
		const required = fields.filter((field) => field.type.kind === "NON_NULL").map((field) => field.name);
		return {
			type: "object",
			properties: Object.fromEntries(
				fields.map((field) => [field.name, describe(inputSchema(field.type, types, depth + 1), field.description)]),
			),
			...(required.length ? { required } : {}),
		};
	}
	switch (ref.name) {
		case "Int":
			return { type: "integer" };
		case "Float":
			return { type: "number" };
		case "Boolean":
			return { type: "boolean" };
		default:
			return { type: "string" };
	}
}

const named = (ref: Ref): Ref =>
	ref.ofType && (ref.kind === "NON_NULL" || ref.kind === "LIST") ? named(ref.ofType) : ref;

/** `{ a b c { d } }` for an object result: its scalar fields, and its object fields' scalars one level down. */
function selectionOf(ref: Ref, types: Map<string, FullType>, depth: number): string {
	const base = named(ref);
	if (base.kind !== "OBJECT" && base.kind !== "INTERFACE") return "";
	const fields = base.name ? (types.get(base.name)?.fields ?? []) : [];
	const parts: string[] = [];
	for (const field of fields) {
		// A field that needs arguments cannot be selected without them.
		if (field.args?.some((arg) => arg.type.kind === "NON_NULL")) continue;
		const kind = named(field.type).kind;
		if (kind === "SCALAR" || kind === "ENUM") parts.push(field.name);
		else if (depth === 0) {
			const inner = selectionOf(field.type, types, depth + 1);
			if (inner) parts.push(`${field.name} ${inner}`);
		}
	}
	// An object with nothing selectable still needs a selection: its type name.
	const text = `{ ${parts.length ? parts.join(" ") : "__typename"} }`;
	return text.length > SELECTION_MAX
		? `{ ${parts.filter((part) => !part.includes("{")).join(" ") || "__typename"} }`
		: text;
}
