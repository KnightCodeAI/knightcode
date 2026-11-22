// The computer image's own rules (spec section 7), the same on every provider: how each bot's Chrome starts, and the
// egress guard and hosts block the image installs. Copied from the Worker's computer.test.ts (its Chrome flags case).
import { hostsBlock, netguardConfig } from "@knightcode/bots-core/computers";
import { expect, it } from "vitest";
import { chromeFlags } from "../../../apps/bots/computer/desktop/chrome-flags.ts";

it("starts Chrome on loopback with WebRTC and QUIC kept to the proxy, and blocks mail and mining", () => {
	const direct = chromeFlags({ profileDir: "/home/bot_a/.config/chromium", debugPort: 9223, language: "de-DE" });
	expect(direct).toEqual(
		expect.arrayContaining([
			"--user-data-dir=/home/bot_a/.config/chromium",
			"--remote-debugging-address=127.0.0.1",
			"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
			"--lang=de-DE",
		]),
	);
	expect(direct).not.toContain("--disable-quic");
	const proxied = chromeFlags({ profileDir: "/p", debugPort: 9223, proxy: "socks5://127.0.0.1:1080" });
	expect(proxied).toEqual(expect.arrayContaining(["--proxy-server=socks5://127.0.0.1:1080", "--disable-quic"]));
	expect(netguardConfig()).toMatch(/^port 25$/m);
	expect(hostsBlock()).toMatch(/^0\.0\.0\.0 xmr\.nanopool\.org$/m);
});
