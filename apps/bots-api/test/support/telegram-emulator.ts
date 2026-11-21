// Copied from apps/bots/test/emulators/telegram.ts unchanged (phase 8 deletes the original).
// An emulated Telegram Bot API: sendMessage and sendPhoto are recorded, and GET /test/sent and /test/photos list what
// was sent (per test, filter by chat id). Updates are posted by the tests to the Worker's webhook, as Telegram would.
import { createServer, type IncomingMessage } from "node:http";

export const TELEGRAM_TEST_TOKEN = "123456:test-token";
export const TELEGRAM_TEST_SECRET = "telegram-webhook-secret";

const readBytes = (request: IncomingMessage) =>
	new Promise<Buffer>((resolve) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => resolve(Buffer.concat(chunks)));
	});

const read = (request: IncomingMessage) =>
	new Promise<string>((resolve) => {
		let body = "";
		request.on("data", (chunk) => (body += chunk));
		request.on("end", () => resolve(body));
	});

export async function startTelegram(): Promise<{ url: string; close(): Promise<void> }> {
	const sent: { chat_id: string | number; text: string; reply_parameters?: { message_id: number } }[] = [];
	const photos: { chat_id: string; caption: string; name: string; bytes: number; png: boolean }[] = [];
	let nextId = 1000;
	const server = createServer(async (request, response) => {
		const json = (status: number, body: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
		const url = new URL(request.url ?? "/", "http://telegram");
		if (request.method === "GET" && url.pathname === "/test/sent") return json(200, sent);
		if (request.method === "GET" && url.pathname === "/test/photos") return json(200, photos);
		if (url.pathname === `/bot${TELEGRAM_TEST_TOKEN}/getMe`) return json(200, { ok: true, result: { id: 123456, is_bot: true, username: "KC_Test_Bot" } });
		if (request.method === "POST" && url.pathname === `/bot${TELEGRAM_TEST_TOKEN}/sendPhoto`) {
			// The form's parts, read as bytes: the fields as text, the photo by where its bytes start and end.
			const body = await readBytes(request);
			const text = new TextDecoder("latin1").decode(body);
			const boundary = /boundary=(.+)$/.exec(request.headers["content-type"] ?? "")?.[1] ?? "";
			const field = (name: string) => new RegExp(`name="${name}"\\r\\n\\r\\n([\\s\\S]*?)\\r\\n--`).exec(text)?.[1] ?? "";
			const head = /name="photo"; filename="([^"]*)"[\s\S]*?\r\n\r\n/.exec(text);
			const start = head ? head.index + head[0].length : -1;
			const end = start < 0 ? -1 : text.indexOf(`\r\n--${boundary}`, start);
			const photo = start < 0 || end < 0 ? Buffer.alloc(0) : body.subarray(start, end);
			// A chat the test marked as refusing photos, to see the text sent in its place.
			if (field("chat_id") === "9999") return json(400, { ok: false, description: "Bad Request: PHOTO_INVALID_DIMENSIONS" });
			photos.push({ chat_id: field("chat_id"), caption: field("caption"), name: head?.[1] ?? "", bytes: photo.length, png: photo[0] === 0x89 && photo[1] === 0x50 && photo[2] === 0x4e && photo[3] === 0x47 });
			return json(200, { ok: true, result: { message_id: nextId++, chat: { id: field("chat_id") } } });
		}
		if (request.method === "POST" && url.pathname === `/bot${TELEGRAM_TEST_TOKEN}/sendMessage`) {
			const body = JSON.parse(await read(request)) as (typeof sent)[number];
			sent.push(body);
			return json(200, { ok: true, result: { message_id: nextId++, chat: { id: body.chat_id }, text: body.text } });
		}
		return json(404, { ok: false, description: "Not Found" });
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
