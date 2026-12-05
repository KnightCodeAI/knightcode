// The email/cloudflare provider against a local stand-in for Cloudflare Email Service's REST API: what a mail with a
// chart attached is sent as (the Worker's charts.test.ts checked the binding's attachment; the REST API takes it as
// base64), and a refusal thrown, since the mail may not have gone.
import { createServer, type Server } from "node:http";
import { afterEach, expect, it } from "vitest";
import { cloudflareMail } from "../src/providers/email/cloudflare/index.ts";

let server: Server | undefined;
afterEach(async () => {
	await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
	server = undefined;
});

/** A stand-in that records each request and answers with `status`. */
async function emailApi(status: number) {
	const seen: { path: string; authorization?: string; body: Record<string, unknown> }[] = [];
	server = createServer((request, response) => {
		let body = "";
		request.on("data", (chunk) => (body += chunk));
		request.on("end", () => {
			seen.push({
				path: request.url ?? "",
				authorization: request.headers.authorization,
				body: JSON.parse(body) as Record<string, unknown>,
			});
			// As the real API: a Message-ID or Reply-To header is refused (email.sending.error.email.invalid).
			const headers = (seen.at(-1)!.body.headers ?? {}) as Record<string, string>;
			if (Object.keys(headers).some((name) => ["message-id", "reply-to"].includes(name.toLowerCase()))) {
				response
					.writeHead(400, { "content-type": "application/json" })
					.end('{"success":false,"errors":[{"code":10202,"message":"email.sending.error.email.invalid"}]}');
				return;
			}
			response
				.writeHead(status, { "content-type": "application/json" })
				.end(
					status === 200
						? '{"success":true,"result":{"message_id":"<cf-given@bots.knightcode.dev>","queued":["ada@example.com"]}}'
						: '{"success":false,"errors":[{"message":"domain not onboarded"}]}',
				);
		});
	});
	await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
	return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, seen };
}

it("sends a chart as a base64 attachment, with the mail's threading headers", async () => {
	const api = await emailApi(200);
	const sender = cloudflareMail({ accountId: "cf-account", apiToken: "cf-token", apiUrl: api.url });
	const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
	await sender.send({
		from: "charts.ada@bots.knightcode.dev",
		to: "ada@example.com",
		subject: "Re: Numbers",
		text: "[Chart: Sales]",
		headers: { "In-Reply-To": "<m1@example.com>" },
		attachments: [{ filename: "chart-1.png", type: "image/png", content: png }],
	});
	expect(api.seen).toEqual([
		{
			path: "/accounts/cf-account/email/sending/send",
			authorization: "Bearer cf-token",
			body: {
				from: "charts.ada@bots.knightcode.dev",
				to: "ada@example.com",
				subject: "Re: Numbers",
				text: "[Chart: Sales]",
				headers: { "In-Reply-To": "<m1@example.com>" },
				attachments: [
					{
						filename: "chart-1.png",
						type: "image/png",
						disposition: "attachment",
						content: Buffer.from(png).toString("base64"),
					},
				],
			},
		},
	]);
});

it("leaves out a Message-ID header, which the API refuses (it gives each mail its own)", async () => {
	const api = await emailApi(200);
	const sender = cloudflareMail({ accountId: "cf-account", apiToken: "cf-token", apiUrl: api.url });
	await sender.send({
		from: "ada.bot@bots.knightcode.dev",
		to: "ada@example.com",
		subject: "Hi",
		text: "Hello",
		headers: {
			"Message-ID": "<new@bots.knightcode.dev>",
			"In-Reply-To": "<m1@example.com>",
			References: "<m1@example.com>",
		},
	});
	expect(api.seen.map((request) => request.body.headers)).toEqual([
		{ "In-Reply-To": "<m1@example.com>", References: "<m1@example.com>" },
	]);
});

it("throws when the API refuses the mail", async () => {
	const api = await emailApi(403);
	const sender = cloudflareMail({ accountId: "cf-account", apiToken: "cf-token", apiUrl: api.url });
	await expect(
		sender.send({ from: "a@bots.knightcode.dev", to: "b@example.com", subject: "Hi", text: "Hello" }),
	).rejects.toThrow(/answered 403: .*domain not onboarded/);
});

it("sends Reply-To as its own field and says which Message-ID the API gave the mail", async () => {
	const api = await emailApi(200);
	const sender = cloudflareMail({ accountId: "cf-account", apiToken: "cf-token", apiUrl: api.url });
	const sent = await sender.send({
		from: "Ada <raghav@bots.knightcode.dev>",
		to: "kim@example.com",
		subject: "Hi",
		text: "Hello",
		headers: { "Message-ID": "<ours@bots.knightcode.dev>" },
		replyTo: "raghav+ada@bots.knightcode.dev",
	});
	expect(api.seen[0]!.body).toMatchObject({
		from: "Ada <raghav@bots.knightcode.dev>",
		reply_to: "raghav+ada@bots.knightcode.dev",
	});
	expect(api.seen[0]!.body).not.toHaveProperty("headers");
	expect(sent).toEqual({ messageId: "<cf-given@bots.knightcode.dev>" });
});
