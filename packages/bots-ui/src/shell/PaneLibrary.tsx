// The details pane's Library tab: what the bot made (pages, images, files), pinned items first, then Today, This
// week and Older, five at a time. Hovering a row shows its age, a preview card and "···" with its actions.
import type { Bot, FileRef, PageSummary } from "@knightcode/bots-protocol";
import { FileText, Lock, Globe, Maximize2, MoreHorizontal, Pin, PinOff, Share, Trash2 } from "../icons/index.ts";
import { HoverCard } from "radix-ui";
import { type ReactNode, useEffect, useState } from "react";
import { BotAvatar } from "../avatar/BotAvatar.tsx";
import { FilePreview } from "../chat/FilePreview.tsx";
import { ImageLightbox, useFileUrl } from "../chat/ImageView.tsx";
import { formatAge, formatStamp, libraryGroup } from "../chat/layout.ts";
import { SharePopover } from "../pages/PageStage.tsx";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { useLayer } from "../primitives/layer.tsx";
import { Menu, MenuItem } from "../primitives/Menu.tsx";
import { useResource, useStore } from "../state/store.ts";
import { setQueryParam } from "./routes.ts";

type Item = { key: string; at: number; pinned: boolean } & ({ page: PageSummary } | { file: FileRef });

const GROUPS = [
	["today", "Today"],
	["week", "This week"],
	["older", "Older"],
] as const;
const STEP = 5;

export function PaneLibrary({ bot }: { bot: Bot }) {
	const { data: pages } = useResource("pages", (api) => api.listPages({}));
	const filesKey = `files:${bot.id}:bot-output`;
	const { data: files, reload } = useResource(filesKey, (api) => api.listFiles({ botId: bot.id, kind: "bot-output" }));
	// What the bot posted since the tab was last open.
	useEffect(() => {
		reload();
	}, [reload]);
	const items: Item[] = [
		...(pages?.pages ?? [])
			.filter((page) => page.ownerBotId === bot.id)
			.map((page) => ({ key: page.id, at: page.updatedAt, pinned: page.pinned, page })),
		...(files?.files ?? []).map((file) => ({ key: file.id, at: file.createdAt, pinned: file.pinned ?? false, file })),
	].sort((a, b) => b.at - a.at);
	// Nothing until both lists arrive: "show up here" while they load says the bot made nothing.
	if (pages === undefined || files === undefined) return null;
	if (items.length === 0) return <p className="kb-pane__empty">Pages, files, and apps this bot makes show up here</p>;
	const now = Date.now();
	const groups = [
		{ key: "pinned", label: "Pinned", items: items.filter((item) => item.pinned) },
		...GROUPS.map(([key, label]) => ({
			key,
			label,
			items: items.filter((item) => !item.pinned && libraryGroup(item.at, now) === key),
		})),
	].filter((group) => group.items.length > 0);
	return (
		<>
			{groups.map((group) => (
				<LibraryGroup key={group.key} label={group.label} items={group.items} bot={bot} now={now} />
			))}
		</>
	);
}

function LibraryGroup({ label, items, bot, now }: { label: string; items: Item[]; bot: Bot; now: number }) {
	const [count, setCount] = useState(STEP);
	return (
		<section className="kb-group">
			<div className="kb-group__title">{label}</div>
			<ul className="kb-group__list">
				{items
					.slice(0, count)
					.map((item) =>
						"page" in item ? (
							<PageRow key={item.key} page={item.page} bot={bot} />
						) : (
							<FileRow key={item.key} file={item.file} bot={bot} now={now} />
						),
					)}
				{count < items.length && (
					<li>
						<button type="button" className="kb-library__more" onClick={() => setCount(count + STEP)}>
							Show more
						</button>
					</li>
				)}
			</ul>
		</section>
	);
}

function PageRow({ page, bot }: { page: PageSummary; bot: Bot }) {
	const store = useStore();
	const [sharing, setSharing] = useState(false);
	const [deleting, setDeleting] = useState(false);
	const { data: share } = useResource(`page-share:${page.id}`, (api) => api.getPageShare({ id: page.id }));
	const open = () => setQueryParam("page", page.id);
	const pin = async () => {
		await store.api.pinPage({ id: page.id, pinned: !page.pinned });
		store.reload("pages");
	};
	return (
		<Row
			title={page.title}
			keepFocus={sharing || deleting}
			lead={<PageMark />}
			accessory={
				share?.access === "link" && (
					// An icon draws no hover text of its own: the span carries the name for pointers.
					<span title="Anyone with the link" className="kb-library__globe">
						<Globe size={14} aria-label="Anyone with the link" />
					</span>
				)
			}
			onOpen={open}
			card={
				<LibraryCard
					kind="Page"
					title={page.title}
					bot={bot}
					at={page.updatedAt}
					privacy={share?.access === "link" ? "Anyone with the link" : "Private"}
				/>
			}
			actions={
				<>
					<MenuItem icon={<Maximize2 size={14} />} onSelect={open}>
						Open
					</MenuItem>
					<MenuItem icon={<Share size={14} />} onSelect={() => setSharing(true)}>
						Share…
					</MenuItem>
					<PinItem pinned={page.pinned} onSelect={() => void pin()} />
					<MenuItem danger icon={<Trash2 size={14} />} onSelect={() => setDeleting(true)}>
						Delete…
					</MenuItem>
				</>
			}
		>
			{/* The share panel hangs off the row's right edge. */}
			<SharePopover
				page={page}
				open={sharing}
				onOpenChange={setSharing}
				trigger={<span className="kb-library__anchor" aria-hidden />}
			/>
			{deleting && <DeletePage page={page} onClose={() => setDeleting(false)} />}
		</Row>
	);
}

function DeletePage({ page, onClose }: { page: PageSummary; onClose: () => void }) {
	const store = useStore();
	const [busy, setBusy] = useState(false);
	const remove = async () => {
		setBusy(true);
		try {
			await store.api.deletePage({ id: page.id });
			store.reload("pages");
			onClose();
		} finally {
			setBusy(false);
		}
	};
	return (
		<Dialog
			open
			onOpenChange={(next) => !next && onClose()}
			title={page.title ? `Delete “${page.title}”` : "Delete this page"}
			width={420}
			footer={
				<>
					<Button variant="secondary" onClick={onClose}>
						Cancel
					</Button>
					<Button variant="primary" className="kb-button--danger" disabled={busy} onClick={() => void remove()}>
						{busy ? "Deleting…" : "Delete page"}
					</Button>
				</>
			}
		>
			<p className="kb-dialog__body kb-dialog__text">
				This permanently deletes the page for you and everyone it was shared with. Its link stops working. This can't be
				undone.
			</p>
		</Dialog>
	);
}

function FileRow({ file, bot, now }: { file: FileRef; bot: Bot; now: number }) {
	const store = useStore();
	const url = useFileUrl(file);
	const [viewing, setViewing] = useState(false);
	const image = file.mime.startsWith("image/");
	// A screenshot's name is its caption; the extension is the store's, not the bot's words.
	const title = image ? file.name.replace(/\.[a-z0-9]+$/i, "") : file.name;
	const pin = async () => {
		const next = await store.api.pinFile({ id: file.id, pinned: !file.pinned });
		store.set<{ files: FileRef[] }>(
			`files:${bot.id}:bot-output`,
			(list) => list && { files: list.files.map((f) => (f.id === next.id ? next : f)) },
		);
	};
	return (
		<Row
			title={title}
			age={formatAge(file.createdAt, now)}
			lead={
				image ? (
					<span className="kb-library__thumb">{url && <img src={url} alt="" />}</span>
				) : (
					<FileText size={16} strokeWidth={1.75} />
				)
			}
			onOpen={() => setViewing(true)}
			card={
				<LibraryCard
					kind={image ? "Image" : "File"}
					title={title}
					bot={bot}
					at={file.createdAt}
					media={image ? url : undefined}
				/>
			}
			actions={<PinItem pinned={file.pinned ?? false} onSelect={() => void pin()} />}
		>
			{/* Other files open in the same preview as in the chat (PDF, text, CSV), not a blank new tab. */}
			{viewing && image && url && (
				<ImageLightbox url={url} name={file.name} caption={title} onClose={() => setViewing(false)} />
			)}
			{viewing && !image && <FilePreview file={file} onClose={() => setViewing(false)} />}
		</Row>
	);
}

/** One Library row: the item (pressing it opens it, hovering shows the preview card) and its "···" menu. */
function Row({
	title,
	age,
	lead,
	accessory,
	card,
	actions,
	onOpen,
	keepFocus,
	children,
}: {
	title: string;
	age?: string;
	lead: ReactNode;
	accessory?: ReactNode;
	card: ReactNode;
	actions: ReactNode;
	onOpen: () => void;
	/** An action opened a panel of its own: focus stays there instead of returning to "···". */
	keepFocus?: boolean;
	children?: ReactNode;
}) {
	const layer = useLayer();
	const [menuOpen, setMenuOpen] = useState(false);
	return (
		<li className="kb-library__row" data-menu-open={menuOpen || undefined}>
			<HoverCard.Root openDelay={500} closeDelay={100}>
				<HoverCard.Trigger asChild>
					<button type="button" className="kb-library__item" aria-label={title} onClick={onOpen}>
						<span className="kb-library__lead" aria-hidden>
							{lead}
						</span>
						<span className="kb-library__title">
							<span className="kb-library__name">{title}</span>
							{age && <span className="kb-library__age">{age}</span>}
						</span>
						{accessory && <span className="kb-library__accessory">{accessory}</span>}
					</button>
				</HoverCard.Trigger>
				<HoverCard.Portal container={layer}>
					<HoverCard.Content
						className="kb-floating kb-library-card"
						side="top"
						align="start"
						sideOffset={8}
						collisionPadding={8}
					>
						{card}
					</HoverCard.Content>
				</HoverCard.Portal>
			</HoverCard.Root>
			<span className="kb-library__actions">
				<Menu
					label="More actions"
					align="end"
					className="kb-library__menu"
					open={menuOpen}
					onOpenChange={setMenuOpen}
					onCloseAutoFocus={(event) => keepFocus && event.preventDefault()}
					trigger={
						<button type="button" className="kb-library__more-button" aria-label={`More actions for ${title}`}>
							<MoreHorizontal size={14} />
						</button>
					}
				>
					{actions}
				</Menu>
			</span>
			{children}
		</li>
	);
}

function PinItem({ pinned, onSelect }: { pinned: boolean; onSelect: () => void }) {
	return (
		<MenuItem icon={pinned ? <PinOff size={14} /> : <Pin size={14} />} onSelect={onSelect}>
			{pinned ? "Unpin" : "Pin"}
		</MenuItem>
	);
}

/** The preview over a hovered row: an image's picture, the kind and title, then the bot, when, and who can open it. */
function LibraryCard({
	kind,
	title,
	bot,
	at,
	media,
	privacy,
}: {
	kind: string;
	title: string;
	bot: Bot;
	at: number;
	media?: string;
	privacy?: string;
}) {
	return (
		<div className="kb-library-card__body">
			{media && (
				<div className="kb-library-card__media">
					<img src={media} alt="" />
				</div>
			)}
			<div className="kb-library-card__head">
				<div className="kb-library-card__kind">{kind}</div>
				<p className="kb-library-card__title">{title}</p>
			</div>
			<div className="kb-library-card__meta">
				<span className="kb-library-card__avatar" data-avatar-box="">
					<BotAvatar bot={bot} size={14} isPlaying={false} />
				</span>
				<p className="kb-library-card__from">
					<span className="kb-library-card__bot">{bot.name}</span>
					<span>&nbsp;· {formatStamp(at)}</span>
				</p>
				{privacy && (
					<span className="kb-library-card__privacy">
						{privacy === "Private" ? <Lock size={12} /> : <Globe size={12} />}
						{privacy}
					</span>
				)}
			</div>
		</div>
	);
}

/** The Library's page mark: a sheet with two lines of text over a small bar chart. */
function PageMark() {
	return (
		<svg width="24" height="24" viewBox="-0.6 -0.6 19.2 19.2" className="kb-page-mark">
			<path
				d="M6.5 1H10.65L15.5 5.85V13A4 4 0 0 1 11.5 17H6.5A4 4 0 0 1 2.5 13V5A4 4 0 0 1 6.5 1Z"
				fill="var(--kb-color-surface)"
				stroke="var(--kb-color-border-faint)"
				strokeWidth="0.5"
			/>
			<rect x="4.5" y="4" width="5" height="1" rx="0.5" className="kb-page-mark__line" />
			<rect x="4.5" y="6.5" width="6" height="1" rx="0.5" className="kb-page-mark__line" />
			<rect x="4.5" y="12" width="1.5" height="3" rx="0.75" fill="var(--kb-bubble-user-green)" />
			<rect x="6.99" y="11" width="1.5" height="4" rx="0.75" fill="var(--kb-avatar-orange)" />
			<rect x="9.48" y="10" width="1.5" height="5" rx="0.75" fill="var(--kb-bubble-user-red)" />
			<rect x="11.97" y="9" width="1.5" height="6" rx="0.75" fill="var(--kb-avatar-blue)" />
			<path d="M10.65 1V2.65C10.65 4.6 11.9 5.85 13.85 5.85H15.5Z" fill="var(--kb-color-fill-active)" />
		</svg>
	);
}
