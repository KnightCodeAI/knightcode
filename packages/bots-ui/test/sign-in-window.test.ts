import { describe, expect, it } from "vitest";
import { signInWindow } from "../src/connectors/sign-in-window.ts";

const popup = () => ({
	closed: false,
	opener: {} as unknown,
	location: {
		replaced: "",
		replace(url: string) {
			this.replaced = url;
		},
	},
	close() {
		this.closed = true;
	},
});

describe("the sign-in window", () => {
	it("opens during the click, before the address is known, and is pointed at it afterwards", () => {
		const opened: string[] = [];
		const win = popup();
		const signIn = signInWindow((url) => (opened.push(url), win));
		expect(opened).toEqual([""]);
		expect(signIn.go("https://accounts.example.com/consent")).toBe(true);
		expect(win.location.replaced).toBe("https://accounts.example.com/consent");
		expect(win.opener).toBeNull();
		expect(opened).toEqual([""]);
	});
	it("says so when the browser blocked the window, so the caller can show a link", () => {
		const opened: string[] = [];
		const signIn = signInWindow((url) => (opened.push(url), null));
		expect(signIn.go("https://accounts.example.com/consent")).toBe(false);
		// One more try with the real address: a host that hands links to another browser answers null and still opens it.
		expect(opened).toEqual(["", "https://accounts.example.com/consent"]);
	});
	it("opens a fresh one when the person closed the early window", () => {
		const first = popup();
		const second = popup();
		const windows = [first, second];
		const signIn = signInWindow(() => windows.shift()!);
		first.close();
		expect(signIn.go("https://accounts.example.com/consent")).toBe(true);
		expect(first.location.replaced).toBe("");
	});
	it("closes the early window when no sign-in turns out to be needed", () => {
		const win = popup();
		signInWindow(() => win).close();
		expect(win.closed).toBe(true);
	});
});
