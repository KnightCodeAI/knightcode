// An offer to connect an app: its tile, name and a one-line reason, with Connect, and a footnote under the card.
import type { Card } from "@knightcode/bots-protocol";
import { BadgeCheck } from "../../icons/index.ts";
import { Button } from "../../primitives/Button.tsx";

type ConnectAppData = Extract<Card, { type: "connect-app" }>;

/** The connect card; the app's tile shows its initial. */
export function ConnectAppCard({ card, onConnect }: { card: ConnectAppData; onConnect: () => void }) {
	return (
		<div className="kb-msg-card" role="group" aria-label={`Connect ${card.name}`} data-ref="connector-card">
			<section className="kb-msg-card__surface" data-ref="card">
				<div className="kb-connect-card">
					<span className="kb-connect-card__icon" data-ref="card-icon">
						<span className="kb-tool-icon" aria-hidden>
							{card.name.slice(0, 1)}
						</span>
					</span>
					<div className="kb-connect-card__text">
						<div className="kb-connect-card__title">
							<p className="kb-connect-card__name" data-ref="card-title">
								{card.name}
							</p>
							{card.verified && (
								<span className="kb-connect-card__verified" role="img" aria-label="Official">
									<BadgeCheck size={16} fill="currentColor" color="var(--kb-color-surface)" strokeWidth={2} />
								</span>
							)}
						</div>
						<div className="kb-connect-card__description" data-ref="card-subtitle">
							{card.description}
						</div>
					</div>
					<Button variant="primary" onClick={onConnect} data-ref="connector-card-button card-button">
						Connect
					</Button>
				</div>
			</section>
			{card.footnote && (
				<p className="kb-msg-card__footnote" data-ref="card-footnote">
					{card.footnote}
				</p>
			)}
		</div>
	);
}
