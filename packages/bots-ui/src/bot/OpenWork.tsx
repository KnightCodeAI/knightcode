// Open work: a short list of things the bot started and has not finished. The user can add, complete or remove items.
import type { Bot } from "@knightcode/bots-protocol";
import { X } from "../icons/index.ts";
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { Input } from "../primitives/Input.tsx";
import { useResource, useStore } from "../state/store.ts";
import { Checkbox } from "../primitives/Checkbox.tsx";

/** The checklist with an add field. */
export function OpenWork({ bot }: { bot: Bot }) {
	const store = useStore();
	const key = `open-work:${bot.id}`;
	const { data } = useResource(key, (api) => api.listOpenWork({ botId: bot.id }));
	const [text, setText] = useState("");
	const [adding, setAdding] = useState(false);
	const [failed, setFailed] = useState(false);
	const refresh = () => store.reload(key);
	const items = data?.items ?? [];
	return (
		<div className="kb-open-work">
			{data !== undefined && items.length === 0 && <p className="kb-settings__hint">Nothing open.</p>}
			<ul className="kb-open-work__list" aria-label="Open work">
				{items.map((item) => (
					<li key={item.id} className="kb-open-work__item">
						<label className="kb-recipe__check">
							<Checkbox
								checked={item.done}
								onCheckedChange={(checked) =>
									void store.api.updateOpenWork({ botId: bot.id, id: item.id, done: checked }).then(refresh)
								}
							/>
							<span className={item.done ? "kb-open-work__done" : undefined}>{item.text}</span>
						</label>
						<button
							type="button"
							className="kb-chip__remove"
							aria-label={`Remove ${item.text}`}
							onClick={() => void store.api.deleteOpenWork({ botId: bot.id, id: item.id }).then(refresh)}
						>
							<X size={12} />
						</button>
					</li>
				))}
			</ul>
			<form
				className="kb-tasks__add"
				onSubmit={(event) => {
					event.preventDefault();
					const trimmed = text.trim();
					if (!trimmed || adding) return;
					setAdding(true);
					setFailed(false);
					// The draft stays until the item exists, so a failed add loses nothing.
					void store.api
						.addOpenWork({ botId: bot.id, text: trimmed })
						.then(
							() => {
								setText("");
								refresh();
							},
							() => setFailed(true),
						)
						.finally(() => setAdding(false));
				}}
			>
				<Input
					aria-label="Add open work"
					placeholder="Add something to track"
					readOnly={adding}
					value={text}
					onChange={(event) => setText(event.target.value)}
				/>
				<Button type="submit" size="sm" disabled={!text.trim() || adding}>
					{adding ? "Adding…" : "Add"}
				</Button>
			</form>
			{failed && (
				<p className="kb-settings__hint kb-set-error" role="alert">
					It was not added. Try again.
				</p>
			)}
		</div>
	);
}
