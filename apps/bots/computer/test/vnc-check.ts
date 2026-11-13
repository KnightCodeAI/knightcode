// A fresh bot's first VNC connection must receive the RFB greeting, not close before x11vnc starts listening.
// Usage (from apps/bots): bun computer/test/vnc-check.ts <bridge URL> <token> <bot user>
const [base, token, user] = process.argv.slice(2);
if (!base || !token || !user) throw new Error("usage: vnc-check.ts <bridge URL> <token> <bot user>");

// Bun accepts headers here; the repository's ambient WebSocket type only exposes the browser's protocols argument.
const socket = new WebSocket(`${base.replace(/^http/, "ws")}/vnc?user=${user}`, {
	headers: { "x-bridge-token": token },
} as unknown as string[]);
socket.binaryType = "arraybuffer";
let timer: ReturnType<typeof setTimeout> | undefined;
try {
	const greeting = await new Promise<string>((resolve, reject) => {
		timer = setTimeout(() => reject(new Error("no VNC greeting within 30 s")), 30_000);
		socket.addEventListener("message", (event) => resolve(new TextDecoder().decode(event.data as ArrayBuffer)), { once: true });
		socket.addEventListener("error", () => reject(new Error("VNC connection failed")), { once: true });
		socket.addEventListener("close", (event) => reject(new Error(`VNC closed before its greeting (${event.code}: ${event.reason})`)), { once: true });
	});
	if (!/^RFB 003\.\d{3}\n$/.test(greeting)) throw new Error(`invalid VNC greeting: ${JSON.stringify(greeting)}`);
	console.log(JSON.stringify({ greeting }));
} finally {
	clearTimeout(timer);
	socket.close();
}
