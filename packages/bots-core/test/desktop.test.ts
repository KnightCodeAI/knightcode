// The desktop link's pure parts: the HTTP reader for a raw connection the desktop app makes (answers arrive in any
// pieces), the request it writes, and Tailscale's single-use key and join script. From the Worker's http-tunnel.test.ts
// and desktop-link.test.ts (its Tailscale case).
import { expect, it } from "vitest";
import { BOT_TAG, ephemeralKey, HttpResponseReader, joinScript, requestBytes } from "../src/desktop/index.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

function read(pieces: string[], closeReason?: string | null) {
	const seen = { status: 0, type: "", body: "", ended: false, error: "" };
	const reader = new HttpResponseReader({
		// A receiver that strips the framing headers, as the tunnel's does, must not change how the body is read.
		head: (status, headers) =>
			void ((seen.status = status),
			(seen.type = headers.get("content-type") ?? ""),
			headers.delete("transfer-encoding"),
			headers.delete("content-length")),
		body: (chunk) => void (seen.body += new TextDecoder().decode(chunk)),
		end: () => void (seen.ended = true),
		error: (reason) => void (seen.error = reason),
	});
	for (const piece of pieces) reader.feed(bytes(piece));
	if (closeReason !== null) reader.closed(closeReason);
	return seen;
}

/** Every way of cutting `text` into two pieces, and one byte at a time. */
const cuts = (text: string) => [
	...Array.from({ length: text.length - 1 }, (_unused, at) => [text.slice(0, at + 1), text.slice(at + 1)]),
	[...text],
];

it("reads an answer with a length, in chunks, or ending with the connection, however it is cut up", () => {
	const withLength = 'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{"ok":true}';
	const chunked =
		"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n6\r\ndata: \r\nb;ext=1\r\nhello\n\nmore\r\n0\r\n\r\n";
	const untilClose = "HTTP/1.0 200 OK\r\nContent-Type: text/plain\r\n\r\nall of it";
	for (const pieces of cuts(withLength))
		expect(read(pieces, null)).toEqual({
			status: 200,
			type: "application/json",
			body: '{"ok":true}',
			ended: true,
			error: "",
		});
	for (const pieces of cuts(chunked))
		expect(read(pieces, null)).toEqual({
			status: 200,
			type: "text/event-stream",
			body: "data: hello\n\nmore",
			ended: true,
			error: "",
		});
	for (const pieces of cuts(untilClose))
		expect(read(pieces, "end")).toEqual({ status: 200, type: "text/plain", body: "all of it", ended: true, error: "" });
	// Nothing after the end is read as more of the answer.
	expect(read([withLength, "HTTP/1.1 500 no\r\n\r\n"]).status).toBe(200);
	// "100 Continue" comes before the real answer.
	expect(read(["HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n"])).toMatchObject({
		status: 404,
		ended: true,
	});
});

it("says when the server did not answer, was not HTTP, or was cut short", () => {
	expect(read([], "ECONNREFUSED")).toMatchObject({ status: 0, error: "The server did not answer (ECONNREFUSED)." });
	expect(read(["SSH-2.0-OpenSSH\r\n\r\n"])).toMatchObject({ status: 0, error: "The server's answer was not HTTP." });
	expect(read(["HTTP/1.1 200 OK\r\nContent-Length: 50\r\n\r\nhalf"], "end")).toMatchObject({
		status: 200,
		body: "half",
		ended: false,
		error: "The server's answer was cut short.",
	});
	expect(read(["HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n"])).toMatchObject({
		error: "The server's answer was cut short.",
	});
});

it("writes one request that closes the connection, with the caller's headers but not ones that would break it", () => {
	const text = new TextDecoder().decode(
		requestBytes(new URL("http://localhost:11434/v1/chat/completions?x=1"), {
			method: "post",
			headers: {
				"content-type": "application/json",
				host: "evil.example",
				"content-length": "999",
				"x-bad": "a\r\nInjected: 1",
				authorization: "Bearer k",
			},
			body: '{"a":"é"}',
		}),
	);
	expect(text).toBe(
		'POST /v1/chat/completions?x=1 HTTP/1.1\r\nHost: localhost:11434\r\ncontent-type: application/json\r\nauthorization: Bearer k\r\nAccept-Encoding: identity\r\nConnection: close\r\nContent-Length: 10\r\n\r\n{"a":"é"}',
	);
	expect(
		new TextDecoder().decode(requestBytes(new URL("http://box:8080/v1/models"), { method: "GET", headers: {} })),
	).toBe("GET /v1/models HTTP/1.1\r\nHost: box:8080\r\nAccept-Encoding: identity\r\nConnection: close\r\n\r\n");
});

it("joins Tailscale with a single-use ephemeral tagged key and an exit node through the local proxy", async () => {
	let body: unknown;
	const key = await ephemeralKey({
		apiToken: "tskey-api-test",
		fetch: (async (_url: string, init: RequestInit) => {
			body = JSON.parse(String(init.body));
			return Response.json({ key: "tskey-auth-once" });
		}) as never,
	});
	expect(key).toBe("tskey-auth-once");
	expect(body).toMatchObject({
		capabilities: { devices: { create: { reusable: false, ephemeral: true, preauthorized: true, tags: [BOT_TAG] } } },
	});
	const script = joinScript({ key, hostname: "bot's computer", exitNode: "home-pc" });
	expect(script).toContain("--tun=userspace-networking");
	expect(script).toContain("--exit-node='home-pc'");
	expect(script).toContain(`--hostname='bot'\\''s computer'`);
	expect(joinScript({ key, hostname: "b" })).not.toContain("--exit-node");
});
