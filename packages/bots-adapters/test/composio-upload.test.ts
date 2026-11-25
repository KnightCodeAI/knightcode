// Composio file uploads follow its SDK: a presigned address for the file's MD5 (Files API v3.1), the bytes put there, and
// { name, mimetype, s3key } for the tool.
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { ComposioClient } from "../src/providers/integration/composio/index.ts";

const file = { toolkit: "googledrive", tool: "GOOGLEDRIVE_UPLOAD_FILE", name: "a.txt", mimeType: "text/plain" };
const bytes = new TextEncoder().encode("hello");

function client(presigned: string, puts: { url: string; init: RequestInit }[]) {
	return new ComposioClient({
		apiKey: "test-key",
		baseUrl: "https://composio.example/api/v3",
		fetch: async (input, init) => {
			const url = new URL(String(input));
			expect(url.pathname).toBe("/api/v3.1/files/upload/request");
			expect(new Headers(init?.headers).get("x-api-key")).toBe("test-key");
			expect(JSON.parse(String(init?.body))).toEqual({
				filename: "a.txt",
				mimetype: "text/plain",
				md5: createHash("md5").update(bytes).digest("hex"),
				tool_slug: file.tool,
				toolkit_slug: file.toolkit,
			});
			return Response.json({ key: "uploads/a.txt", new_presigned_url: presigned });
		},
		uploadFetch: async (url, init) => {
			puts.push({ url: url.href, init });
			return new Response(null, { status: 200 });
		},
	});
}

it("stages the file, puts its bytes at the presigned address and returns the tool's reference", async () => {
	const puts: { url: string; init: RequestInit }[] = [];
	const reference = await client("https://s3.example/bucket/a?sig=1", puts).upload({ ...file, bytes });
	expect(reference).toEqual({ name: "a.txt", mimetype: "text/plain", s3key: "uploads/a.txt" });
	expect(puts).toHaveLength(1);
	expect(puts[0]!.url).toBe("https://s3.example/bucket/a?sig=1");
	expect(puts[0]!.init.method).toBe("PUT");
	expect(new Headers(puts[0]!.init.headers).get("content-type")).toBe("text/plain");
	expect(puts[0]!.init.body).toBe(bytes);
});

it("puts nothing at an address that is not HTTPS", async () => {
	const puts: { url: string; init: RequestInit }[] = [];
	await expect(client("http://169.254.169.254/latest", puts).upload({ ...file, bytes })).rejects.toThrow(/not HTTPS/);
	expect(puts).toHaveLength(0);
});
