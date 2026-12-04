// A page open over its bot's chat: close, the title (renamed in place), Share, and the page itself. The composer stays
// below it, so the owner can ask for changes while looking at the page; the page reloads when the bot saves it.
import type { Page } from "@knightcode/bots-protocol";
import { Copy, ExternalLink, Globe, Lock, X } from "../icons/index.ts";
import { type ReactElement, useEffect, useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { IconButton } from "../primitives/IconButton.tsx";
import { Popover } from "../primitives/Popover.tsx";
import { useToast } from "../primitives/Toast.tsx";
import { useResource, useStore } from "../state/store.ts";
import { PageFrame } from "./PageFrame.tsx";

export function PageStage({ pageId, onClose }: { pageId: string; onClose: () => void }) {
	const { data: page, error } = useResource(`page:${pageId}`, (api) => api.getPage({ id: pageId }));
	// Escape closes the page, unless something inside (a popover, the title field) took it.
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => event.key === "Escape" && !event.defaultPrevented && onClose();
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onClose]);
	return (
		<div className="kb-page-stage" role="dialog" aria-label={page?.title ?? "Page"} data-ref="page-stage">
			<header className="kb-page-stage__bar">
				<IconButton label="Back to chat" icon={<X size={16} />} onClick={onClose} />
				{page && <PageTitle page={page} />}
				{page ? <ShareButton page={page} /> : <span />}
			</header>
			{error ? (
				<p className="kb-pane__empty">This page does not exist, or it was deleted.</p>
			) : (
				page && <PageFrame page={page} className="kb-page-stage__frame" />
			)}
		</div>
	);
}

/** The icon and title; pressing it renames the page. */
function PageTitle({ page }: { page: Page }) {
	const store = useStore();
	const [editing, setEditing] = useState(false);
	const [value, setValue] = useState(page.title);
	const save = async () => {
		setEditing(false);
		const title = value.trim();
		if (!title || title === page.title) return setValue(page.title);
		const next = await store.api.updatePage({ id: page.id, baseVersion: page.version, title });
		store.set(`page:${page.id}`, () => next);
		store.reload("pages");
	};
	if (editing)
		return (
			<span className="kb-page-stage__title">
				<span aria-hidden="true">{page.icon ?? "📄"}</span>
				<input
					className="kb-page-stage__title-input"
					aria-label="Page title"
					value={value}
					autoFocus
					onFocus={(event) => event.currentTarget.select()}
					onChange={(event) => setValue(event.target.value)}
					onBlur={() => void save()}
					onKeyDown={(event) => {
						if (event.key === "Enter") event.currentTarget.blur();
						if (event.key === "Escape") {
							event.preventDefault();
							setValue(page.title);
							setEditing(false);
						}
					}}
				/>
			</span>
		);
	return (
		<button
			type="button"
			className="kb-page-stage__title"
			aria-label={`${page.title}, rename`}
			onClick={() => setEditing(true)}
		>
			<span aria-hidden="true">{page.icon ?? "📄"}</span>
			<span className="kb-page-stage__title-text">{page.title}</span>
		</button>
	);
}

function ShareButton({ page }: { page: Page }) {
	return (
		<SharePopover
			page={page}
			trigger={
				<Button variant="secondary" className="kb-page-stage__share">
					Share
				</Button>
			}
		/>
	);
}

/** Who can open the page: only the owner, or anyone with the link (no sign-in). The Library opens it from a row. */
export function SharePopover({
	page,
	trigger,
	open,
	onOpenChange,
}: {
	page: Pick<Page, "id" | "title">;
	trigger: ReactElement;
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
}) {
	const store = useStore();
	const toast = useToast();
	const { data: account } = useResource("account", (api) => api.getAccount({}));
	const key = `page-share:${page.id}`;
	const { data: share } = useResource(key, (api) => api.getPageShare({ id: page.id }));
	const setAccess = async (access: "private" | "link") => {
		const next = await store.api.setPageShare({ id: page.id, access });
		store.set(key, () => next);
	};
	const link = share?.url ?? `${location.origin}/pages/${encodeURIComponent(page.id)}`;
	return (
		<Popover
			label={`Share "${page.title}"`}
			align="end"
			className="kb-share"
			open={open}
			onOpenChange={onOpenChange}
			trigger={trigger}
		>
			<p className="kb-share__title">Share “{page.title}”</p>
			<div className="kb-share__owner">
				<span className="kb-share__avatar" aria-hidden="true">
					{(account?.name || account?.email || "?").slice(0, 2).toUpperCase()}
				</span>
				<span className="kb-share__who">{account?.email ?? account?.name}</span>
				<span className="kb-share__role">Owner</span>
			</div>
			<div className="kb-share__access" role="radiogroup" aria-label="Who can open this page">
				{(
					[
						["private", <Lock key="i" size={14} />, "Only you", "Only you can open this page"],
						["link", <Globe key="i" size={14} />, "Anyone with the link", "No sign-in needed"],
					] as const
				).map(([access, icon, label, detail]) => (
					<button
						key={access}
						type="button"
						role="radio"
						aria-checked={(share?.access ?? "private") === access}
						className="kb-share__option"
						onClick={() => void setAccess(access)}
					>
						<span className="kb-share__option-icon">{icon}</span>
						<span>
							<span className="kb-share__option-label">{label}</span>
							<span className="kb-share__option-detail">{detail}</span>
						</span>
					</button>
				))}
			</div>
			<div className="kb-share__actions">
				<Button
					variant="secondary"
					onClick={() =>
						void navigator.clipboard.writeText(link).then(() => toast({ text: "Link copied", tone: "success" }))
					}
				>
					<Copy size={14} /> Copy link
				</Button>
				<Button variant="secondary" onClick={() => window.open(link, "_blank", "noopener,noreferrer")}>
					<ExternalLink size={14} /> Open in browser
				</Button>
			</div>
		</Popover>
	);
}
