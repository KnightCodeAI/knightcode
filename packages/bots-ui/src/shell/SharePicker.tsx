// "Send to a bot": shown when something was shared to the app from another app. Picking a bot opens its chat with the
// shared text in the message box, not yet sent.
import type { Bot } from "@knightcode/bots-protocol";
import { BotAvatar } from "../avatar/BotAvatar.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { navigate } from "./routes.ts";
import { clearShare, sendShareTo } from "./share.ts";

export function SharePicker({ text, bots, onClose }: { text: string; bots: Bot[]; onClose: () => void }) {
	const close = () => {
		clearShare();
		onClose();
	};
	return (
		<Dialog open onOpenChange={(open) => !open && close()} title="Send to a bot" width={420} dataRef="share-picker">
			<div className="kb-dialog__body kb-settings">
				<p className="kb-share__text">{text}</p>
				{bots.length === 0 ? (
					<p className="kb-settings__hint">Create a bot first, then share again.</p>
				) : (
					<ul className="kb-share__list">
						{bots.map((bot) => (
							<li key={bot.id}>
								<button
									type="button"
									className="kb-share__bot"
									onClick={() => {
										navigate({ name: "bot", botId: bot.id, pane: "closed" });
										sendShareTo(bot.id);
										onClose();
									}}
								>
									<span className="kb-share__avatar" aria-hidden>
										<BotAvatar bot={bot} size={28} />
									</span>
									<span className="kb-share__name">{bot.name}</span>
									{bot.purpose && <span className="kb-share__purpose">{bot.purpose}</span>}
								</button>
							</li>
						))}
					</ul>
				)}
			</div>
		</Dialog>
	);
}
