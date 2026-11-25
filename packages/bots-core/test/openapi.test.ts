// OpenAPI servers: an OpenAPI 3 document read into tools (one per operationId, references inlined, reads and writes
// told apart), and a call's request built from a tool's arguments.
import { describe, expect, it } from "vitest";
import { importOpenApi, openApiRequest } from "../src/connectors/openapi.ts";

const DOC = {
	openapi: "3.0.3",
	servers: [{ url: "/{version}", variables: { version: { default: "v2" } } }],
	paths: {
		"/pets/{petId}": {
			parameters: [{ name: "petId", in: "path", required: true, schema: { type: "string" } }],
			get: {
				operationId: "getPet",
				summary: "One pet",
				parameters: [
					{ name: "fields", in: "query", schema: { type: "array", items: { type: "string" } } },
					{ name: "X-Trace", in: "header", schema: { type: "string" } },
				],
			},
			delete: { operationId: "deletePet" },
		},
		"/pets": {
			post: {
				operationId: "create pet!",
				requestBody: {
					required: true,
					content: { "application/json": { schema: { $ref: "#/components/schemas/Pet" } } },
				},
			},
			put: { summary: "No operationId: not a tool" },
		},
	},
	components: {
		schemas: {
			Pet: { type: "object", properties: { name: { type: "string" }, owner: { $ref: "#/components/schemas/Owner" } } },
			Owner: { type: "object", properties: { email: { type: "string" } } },
		},
	},
};

describe("reading a document", () => {
	it("makes each operation with an operationId a tool, GETs reads and the rest writes", () => {
		const { base, tools } = importOpenApi(DOC, "https://api.example.com/docs/openapi.json");
		expect(base).toBe("https://api.example.com/v2");
		expect(tools.map((tool) => [tool.name, tool.read])).toEqual([
			["getPet", true],
			["deletePet", false],
			["create_pet_", false],
		]);
		const get = tools[0]!;
		expect(get.description).toBe("GET /pets/{petId}: One pet");
		// The path item's parameter is shared; header parameters are left out.
		expect(get.inputSchema).toEqual({
			type: "object",
			properties: { petId: { type: "string" }, fields: { type: "array", items: { type: "string" } } },
			required: ["petId"],
		});
		// References are inlined, nested ones too.
		expect(tools[2]!.inputSchema).toMatchObject({
			properties: { body: { properties: { owner: { properties: { email: { type: "string" } } } } } },
			required: ["body"],
		});
	});

	it("refuses what it cannot use, saying why", () => {
		expect(() => importOpenApi({ swagger: "2.0" }, "https://x.example")).toThrow(/OpenAPI 3/);
		expect(() => importOpenApi({ openapi: "3.1.0", paths: {} }, "https://x.example")).toThrow(/no paths/);
		expect(() => importOpenApi({ openapi: "3.1.0", paths: { "/a": { get: {} } } }, "https://x.example")).toThrow(
			/operationId/,
		);
		const looping = { ...DOC, components: { schemas: { Pet: { $ref: "#/components/schemas/Pet" } } } };
		// A reference to itself stops at the depth limit instead of looping.
		expect(importOpenApi(looping, "https://api.example.com/").tools).toHaveLength(3);
	});
});

describe("a call's request", () => {
	const { base, tools } = importOpenApi(DOC, "https://api.example.com/openapi.json");
	const op = (name: string) => tools.find((tool) => tool.name === name)!.op;

	it("fills the path, repeats array query values, and sends the JSON body", () => {
		expect(openApiRequest(base, op("getPet"), { petId: "a/b", fields: ["name", "age"] })).toEqual({
			url: "https://api.example.com/v2/pets/a%2Fb?fields=name&fields=age",
			method: "GET",
		});
		expect(openApiRequest(base, op("create_pet_"), { body: { name: "Rex" } })).toEqual({
			url: "https://api.example.com/v2/pets",
			method: "POST",
			body: '{"name":"Rex"}',
		});
		expect(() => openApiRequest(base, op("deletePet"), {})).toThrow(/petId is needed/);
	});
});
