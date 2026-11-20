import { expect, it } from "vitest";
import { loadWithRetry } from "../src/chat/McpAppFrame.tsx";

it("retries a panel address that failed once, and gives up after the last try", async () => {
	let calls = 0;
	const flaky = async () => {
		if (calls++ === 0) throw new Error("server restarting");
		return { url: "https://sandbox.example/panel/t" };
	};
	await expect(loadWithRetry(flaky, [0, 0])).resolves.toEqual({ url: "https://sandbox.example/panel/t" });
	let tries = 0;
	await expect(
		loadWithRetry(async () => {
			tries++;
			throw new Error("gone");
		}, [0, 0]),
	).rejects.toThrow("gone");
	expect(tries).toBe(3);
});
