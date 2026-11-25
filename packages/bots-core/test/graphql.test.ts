// GraphQL servers: an introspected schema read into tools, one per root field, queries reads and mutations writes, each
// with its arguments as input and a selection of the result's scalar fields.
import { expect, it } from "vitest";
import { importGraphql } from "../src/connectors/graphql.ts";

const scalar = (name: string) => ({ kind: "SCALAR", name });
const nonNull = (ofType: object) => ({ kind: "NON_NULL", name: null, ofType });
const object = (name: string) => ({ kind: "OBJECT", name });

/** A small schema's introspection answer: items to read, one to create, and an owner nested in each item. */
const SCHEMA = {
	data: {
		__schema: {
			queryType: { name: "Query" },
			mutationType: { name: "Mutation" },
			types: [
				{
					kind: "OBJECT",
					name: "Query",
					fields: [
						{
							name: "items",
							description: "Items matching a word",
							args: [
								{ name: "q", type: scalar("String") },
								{ name: "first", type: nonNull(scalar("Int")) },
							],
							type: { kind: "LIST", name: null, ofType: object("Item") },
						},
					],
				},
				{
					kind: "OBJECT",
					name: "Mutation",
					fields: [
						{
							name: "createItem",
							args: [{ name: "input", type: nonNull({ kind: "INPUT_OBJECT", name: "ItemInput" }) }],
							type: object("Item"),
						},
					],
				},
				{
					kind: "OBJECT",
					name: "Item",
					fields: [
						{ name: "id", args: [], type: nonNull(scalar("ID")) },
						{ name: "name", args: [], type: scalar("String") },
						{ name: "color", args: [], type: { kind: "ENUM", name: "Color" } },
						{ name: "owner", args: [], type: object("Owner") },
						{ name: "history", args: [{ name: "since", type: nonNull(scalar("String")) }], type: scalar("String") },
					],
				},
				{ kind: "OBJECT", name: "Owner", fields: [{ name: "email", args: [], type: scalar("String") }] },
				{
					kind: "INPUT_OBJECT",
					name: "ItemInput",
					inputFields: [
						{ name: "name", type: nonNull(scalar("String")) },
						{ name: "color", type: { kind: "ENUM", name: "Color" } },
					],
				},
				{ kind: "ENUM", name: "Color", enumValues: [{ name: "RED" }, { name: "BLUE" }] },
			],
		},
	},
};

it("makes each root field a tool: queries read, mutations write, with a selection of the result", () => {
	const [items, create] = importGraphql(SCHEMA);
	expect(items).toMatchObject({
		name: "items",
		read: true,
		description: "Query items: Items matching a word",
		inputSchema: {
			type: "object",
			properties: { q: { type: "string" }, first: { type: "integer" } },
			required: ["first"],
		},
	});
	// Scalars and enums, the nested object's scalars, and never a field that needs an argument.
	expect(items!.graphql).toBe(
		"query ($q: String, $first: Int!) { items(q: $q, first: $first) { id name color owner { email } } }",
	);
	expect(create).toMatchObject({
		name: "mutate_createItem",
		read: false,
		inputSchema: {
			properties: {
				input: {
					type: "object",
					properties: { name: { type: "string" }, color: { type: "string", enum: ["RED", "BLUE"] } },
					required: ["name"],
				},
			},
			required: ["input"],
		},
	});
	expect(create!.graphql).toBe(
		"mutation ($input: ItemInput!) { createItem(input: $input) { id name color owner { email } } }",
	);
});

it("refuses an answer that is not a schema", () => {
	expect(() => importGraphql({ errors: [{ message: "introspection disabled" }] })).toThrow(/introspection/);
});

it("leaves out a field whose argument type was cut short by a shallow introspection", () => {
	const shallow = structuredClone(SCHEMA);
	const query = shallow.data.__schema.types[0]!.fields![0]! as { args: unknown[] };
	query.args.push({
		name: "ids",
		type: { kind: "NON_NULL", name: null, ofType: { kind: "LIST", name: null } } as never,
	});
	expect(importGraphql(shallow).map((tool) => tool.name)).toEqual(["mutate_createItem"]);
});
