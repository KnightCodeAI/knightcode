// A page the bot made or changed: a live preview of it over its title; pressing it opens the page over the chat. An
// earlier card for a page that changed again further down shrinks to its title and "Updated below".
import type { Card } from "@knightcode/bots-protocol";
import { PageFrame } from "../../pages/PageFrame.tsx";
import { setQueryParam } from "../../shell/routes.ts";
import { useResource } from "../../state/store.ts";

type PageCardProps = { card: Extract<Card, { type: "page" }>; updatedBelow?: boolean };

export function PageCard({ card, updatedBelow }: PageCardProps) {
	return updatedBelow ? (
		<div className="kb-page-card" data-ref="page-card">
			<PageCardFooter title={card.title} detail="Updated below" />
			<OpenPage id={card.pageId} title={card.title} />
		</div>
	) : (
		<LivePageCard card={card} />
	);
}

function LivePageCard({ card }: PageCardProps) {
	const { data: page } = useResource(`page:${card.pageId}`, (api) => api.getPage({ id: card.pageId }));
	const title = page?.title ?? card.title;
	return (
		<div className="kb-page-card" data-ref="page-card">
			<div className="kb-page-card__preview" aria-hidden="true">
				{page && <PageFrame page={page} preview className="kb-page-card__frame" />}
			</div>
			<PageCardFooter title={title} detail="Page" divided />
			<OpenPage id={card.pageId} title={title} />
		</div>
	);
}

function PageCardFooter({ title, detail, divided }: { title: string; detail: string; divided?: boolean }) {
	return (
		<div className={`kb-page-card__footer${divided ? " kb-page-card__footer--divided" : ""}`}>
			<span className="kb-page-card__icon" aria-hidden="true">
				<PageGlyph />
			</span>
			<span className="kb-page-card__text">
				<span className="kb-page-card__title">{title}</span>
				<span className="kb-page-card__kind">{detail}</span>
			</span>
		</div>
	);
}

function OpenPage({ id, title }: { id: string; title: string }) {
	return (
		<button
			type="button"
			className="kb-page-card__open"
			aria-label={`Open ${title}`}
			onClick={() => setQueryParam("page", id)}
		/>
	);
}

/** A small drawing of a page: two lines of text over a bar chart. */
export function PageGlyph() {
	return (
		<span className="kb-page-glyph">
			<span className="kb-page-glyph__line" />
			<span className="kb-page-glyph__line kb-page-glyph__line--short" />
			<span className="kb-page-glyph__bars">
				<span style={{ height: 8, background: "var(--kb-avatar-green)" }} />
				<span style={{ height: 8, background: "var(--kb-avatar-yellow)" }} />
				<span style={{ height: 12, background: "var(--kb-avatar-orange)" }} />
				<span style={{ height: 18, background: "var(--kb-avatar-blue)" }} />
			</span>
		</span>
	);
}
