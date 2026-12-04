// Pointing something out to the bot on its screen: in the full view, "Point at something" turns the screen into a
// target (the owner's click does not reach the computer); the element under it on the bot's page is found, shown in a
// small card at the spot, and the owner's note about it goes to the chat as their message, with what the bot needs to
// act on that very element: its ref, role and name, a CSS selector and the page.
import type { Bot, PointedElement } from "@knightcode/bots-protocol";
import { useEffect, useRef, useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { useStore } from "../state/store.ts";

/** What the chat says: the owner's note about an element, then the element as the bot finds it again. */
export function elementNoteMessage(element: PointedElement, url: string | undefined, note: string): string {
	const what = `${element.role}${element.name ? ` “${element.name}”` : ""}`;
	const where = [
		`ref ${element.ref}`,
		element.selector ? `selector ${element.selector}` : undefined,
		url ? `on ${url}` : undefined,
	]
		.filter(Boolean)
		.join(", ");
	return `${note.trim()}\n\n(About the ${what} I pointed at on your screen: ${where}.)`;
}

type Found = { x: number; y: number } & (
	{ state: "finding" } | { state: "found"; element: PointedElement; url?: string } | { state: "missed"; reason: string }
);

/** The target over the screen, and the card at the spot pointed at. `onDone` leaves pointing. */
export function PointLayer({ bot, onDone }: { bot: Bot; onDone: () => void }) {
	const store = useStore();
	const [found, setFound] = useState<Found>();
	const [note, setNote] = useState("");
	const card = useRef<HTMLDivElement>(null);
	// Escape leaves pointing (or closes the card first).
	useEffect(() => {
		const key = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.stopPropagation();
			if (found) setFound(undefined);
			else onDone();
		};
		window.addEventListener("keydown", key, true);
		return () => window.removeEventListener("keydown", key, true);
	}, [found, onDone]);
	useEffect(() => {
		if (found?.state === "found") card.current?.querySelector("textarea")?.focus();
	}, [found?.state]);
	const point = async (event: React.PointerEvent<HTMLElement>) => {
		const box = event.currentTarget.getBoundingClientRect();
		const x = (event.clientX - box.left) / box.width;
		const y = (event.clientY - box.top) / box.height;
		// Where the card sits, as a share of the screen (it stays inside it).
		const spot = { x: Math.min(Math.max(x, 0.02), 0.7), y: Math.min(Math.max(y, 0.02), 0.72) };
		setFound({ ...spot, state: "finding" });
		try {
			const result = await store.api.pointOnScreen({ botId: bot.id, x, y });
			setFound(
				result.element
					? { ...spot, state: "found", element: result.element, ...(result.url ? { url: result.url } : {}) }
					: { ...spot, state: "missed", reason: result.reason ?? "Nothing on the page is there." },
			);
		} catch {
			setFound({ ...spot, state: "missed", reason: "Couldn't reach the bot's browser. Try again." });
		}
	};
	const send = () => {
		if (found?.state !== "found" || !note.trim()) return;
		store.socket.submit({ botId: bot.id }, elementNoteMessage(found.element, found.url, note));
		setNote("");
		setFound(undefined);
		onDone();
	};
	return (
		<>
			<span
				className="kb-point__target"
				role="button"
				tabIndex={-1}
				aria-label={`Point at something on ${bot.name}'s page`}
				onPointerDown={(event) => {
					event.preventDefault();
					if (!found || found.state !== "finding") void point(event);
				}}
			/>
			{found && (
				<div
					ref={card}
					className="kb-point__card"
					role="dialog"
					aria-label="Note about what you pointed at"
					style={{ left: `${found.x * 100}%`, top: `${found.y * 100}%` }}
					onPointerDown={(event) => event.stopPropagation()}
				>
					{found.state === "finding" ? (
						<p className="kb-point__what">Finding it…</p>
					) : found.state === "missed" ? (
						<>
							<p className="kb-point__what" role="alert">
								{found.reason}
							</p>
							<p className="kb-point__hint">Point at something on the page.</p>
						</>
					) : (
						<form
							onSubmit={(event) => {
								event.preventDefault();
								send();
							}}
						>
							<p className="kb-point__what">
								<span className="kb-point__role">{found.element.role}</span>
								{found.element.name ? ` “${found.element.name}”` : ""}
							</p>
							{found.url && <p className="kb-point__hint">{hostOf(found.url)}</p>}
							<textarea
								className="kb-textarea kb-point__note"
								aria-label={`Your note for ${bot.name}`}
								placeholder={`What should ${bot.name} know or do here?`}
								rows={3}
								value={note}
								onChange={(event) => setNote(event.target.value)}
								onKeyDown={(event) => {
									if (event.key === "Enter" && !event.shiftKey) {
										event.preventDefault();
										send();
									}
								}}
							/>
							<div className="kb-point__buttons">
								<Button variant="secondary" onClick={() => setFound(undefined)}>
									Cancel
								</Button>
								<Button variant="primary" type="submit" disabled={!note.trim()}>
									Send to {bot.name}
								</Button>
							</div>
						</form>
					)}
				</div>
			)}
		</>
	);
}

const hostOf = (url: string) => {
	try {
		return new URL(url).host;
	} catch {
		return url;
	}
};
