// A page's JavaScript dialog stops its scripts until it is answered. The bridge returns at once with what the dialog
// says instead of waiting on a page that cannot answer, refuses other steps while it is open, answers it when the bot
// says, and accepts a leave-this-page check the bot's own navigation raised. The DevTools session is a stand-in that
// behaves as Chrome does: a script call waits while a dialog is open, and enabling page events reports an open one.
import { browserOutput } from "@knightcode/bots-core/computers";
import { expect, it } from "vitest";
import { type On, pageRequest, type Send } from "../../../apps/bots/computer/bridge/page.ts";

function fakePage(options: { clickOpens?: { type: string; message: string }; leaveCheck?: boolean } = {}) {
	const listeners = new Map<string, ((params: any) => void)[]>();
	const page = {
		dialog: undefined as { type: string; message: string } | undefined,
		sent: [] as string[],
		answered: [] as unknown[],
		url: "https://shop.example/cart",
	};
	let release: () => void = () => {};
	const emit = (method: string, params: object) => {
		for (const listener of listeners.get(method) ?? []) listener(params);
	};
	const show = (dialog: { type: string; message: string }) => {
		page.dialog = dialog;
		emit("Page.javascriptDialogOpening", dialog);
	};
	const on: On = (method, handler) => listeners.set(method, [...(listeners.get(method) ?? []), handler]);
	const send: Send = async (method, params = {}) => {
		const args = params as { expression?: string; type?: string; accept?: boolean; promptText?: string; url?: string };
		page.sent.push(method);
		switch (method) {
			case "Page.enable":
				if (page.dialog) emit("Page.javascriptDialogOpening", page.dialog);
				return {};
			case "Page.handleJavaScriptDialog":
				if (!page.dialog) throw new Error("No dialog is showing");
				page.answered.push({ type: page.dialog.type, ...args });
				page.dialog = undefined;
				emit("Page.javascriptDialogClosed", {});
				release();
				return {};
			case "Page.navigate":
				if (options.leaveCheck) show({ type: "beforeunload", message: "" });
				if (!page.dialog) page.url = args.url!;
				return {};
			case "Page.getFrameTree":
				return { frameTree: { frame: { loaderId: "load-1" } } };
			case "DOM.getBoxModel":
				return { model: { content: [0, 0, 10, 0, 10, 10, 0, 10] } };
			case "Input.dispatchMouseEvent":
				if (args.type === "mouseReleased" && options.clickOpens) show(options.clickOpens);
				return {};
			case "Runtime.evaluate":
				// The page's scripts wait while a dialog is open.
				if (page.dialog) await new Promise<void>((resolve) => (release = resolve));
				if (args.expression?.includes("location.href"))
					return { result: { value: JSON.stringify([page.url, "Shop"]) } };
				if (args.expression === "document.readyState") return { result: { value: "complete" } };
				return { result: { value: JSON.stringify([0, 0, 0, 0, 1]) } };
			case "DOM.resolveNode":
				return { object: { objectId: "11" } };
			case "Runtime.callFunctionOn":
				return { result: { value: true } };
			default:
				return {};
		}
	};
	return { page, send, on };
}

it("returns at once with the dialog a click opened, and the bot is told how to answer it", async () => {
	const { send, on } = fakePage({ clickOpens: { type: "confirm", message: "Remove the item from your cart?" } });
	const result = await pageRequest(send, on, "bot_a", { action: "act", ref: "11", do: "click" });
	expect(result).toMatchObject({ dialog: { type: "confirm", message: "Remove the item from your cart?" } });
	const shown = browserOutput(result);
	expect(shown.isError).toBe(true);
	expect(shown.output[0]!.text).toContain('confirm dialog: "Remove the item from your cart?"');
	expect(shown.output[0]!.text).toContain('do "accept"');
});

it("refuses other steps while a dialog is open, then answers it as the bot says", async () => {
	const { page, send, on } = fakePage({ clickOpens: { type: "prompt", message: "Name for the list?" } });
	await pageRequest(send, on, "bot_b", { action: "act", ref: "11", do: "click" });
	page.sent.length = 0;
	const blocked = await pageRequest(send, on, "bot_b", { action: "act", ref: "11", do: "type", text: "x" });
	expect(blocked).toMatchObject({ dialog: { type: "prompt" } });
	expect(page.sent).not.toContain("Input.insertText");
	expect(String((blocked as { error: string }).error)).toContain("text for the answer");
	const answered = await pageRequest(send, on, "bot_b", { action: "dialog", accept: true, text: "Groceries" });
	expect(page.answered).toEqual([{ type: "prompt", accept: true, promptText: "Groceries" }]);
	expect(answered).toEqual({ url: "https://shop.example/cart", title: "Shop" });
	expect(await pageRequest(send, on, "bot_b", { action: "dialog", accept: false })).toMatchObject({
		error: "No dialog is open on the page.",
	});
});

it("accepts a leave-this-page check the bot's own navigation raised, and lands on the new page", async () => {
	const { page, send, on } = fakePage({ leaveCheck: true });
	const result = await pageRequest(send, on, "bot_c", { action: "navigate", url: "https://shop.example/help" });
	expect(page.answered).toEqual([{ type: "beforeunload", accept: true }]);
	expect(result).not.toHaveProperty("dialog");
});
