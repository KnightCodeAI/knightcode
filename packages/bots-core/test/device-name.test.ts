// A signed-in device's name in the owner's list, from the client and the browser's own name for itself.
import { describe, expect, it } from "vitest";
import { deviceName } from "../src/auth/index.ts";

describe("a signed-in device's name", () => {
	it("names the browser and the system, the desktop app, or the client alone", () => {
		const chrome =
			"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
		const edge = `${chrome} Edg/131.0`;
		const safari =
			"Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
		const firefox = "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0";
		expect(deviceName("web", chrome)).toBe("Chrome on Windows");
		expect(deviceName("web", edge)).toBe("Edge on Windows");
		expect(deviceName("web", safari)).toBe("Safari on iOS");
		expect(deviceName("web", firefox)).toBe("Firefox on Linux");
		expect(deviceName("desktop", "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) Electron/33.0")).toBe(
			"Desktop app on macOS",
		);
		expect(deviceName("web", null)).toBe("Browser");
		expect(deviceName("cli", undefined)).toBe("Command line");
	});
});
