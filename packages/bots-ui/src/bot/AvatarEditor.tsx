// A bot's avatar, edited where it is shown: pressing the avatar at the top of its pane opens a popover with two tabs,
// Bot (a drawn face: its shape and colour) and Upload (a picture, dropped, pasted or browsed), and Reset to go back to
// the face a new bot starts with.
import type { Avatar, Bot } from "@knightcode/bots-protocol";
import { type ReactElement, useEffect, useRef, useState } from "react";
import { Popover } from "../primitives/Popover.tsx";
import { BOTS, type BotList, type BotsStore, useStore } from "../state/store.ts";
import { AvatarPicker } from "./CreateBot.tsx";

/** The face a bot starts with, which Reset goes back to. */
const DEFAULT_AVATAR: Avatar = { shape: "blob", color: "blue" };

/** Reads an image, crops it to a centred square of 256 px and uploads it as the bot's picture; its file id. */
export async function uploadAvatarImage(store: BotsStore, bot: Pick<Bot, "id" | "name">, file: File): Promise<string> {
	const bitmap = await createImageBitmap(file);
	const side = Math.min(bitmap.width, bitmap.height);
	const canvas = document.createElement("canvas");
	canvas.width = canvas.height = 256;
	canvas
		.getContext("2d")!
		.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, 256, 256);
	const blob = await new Promise<Blob>((resolve, reject) =>
		canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("no image"))), "image/png"),
	);
	const bytes = new Uint8Array(await blob.arrayBuffer());
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	const ref = await store.api.uploadFile({
		name: `${bot.name} avatar.png`,
		mime: "image/png",
		kind: "attachment",
		botId: bot.id,
		data: btoa(binary),
	});
	return ref.id;
}

type Tab = "bot" | "upload";

/** The popover on `trigger` (the pane's avatar). */
export function AvatarPopover({ bot, trigger }: { bot: Bot; trigger: ReactElement }) {
	const store = useStore();
	const [open, setOpen] = useState(false);
	const [tab, setTab] = useState<Tab>("bot");
	const save = async (avatar: Avatar) => {
		const next = await store.api.updateBot({ botId: bot.id, avatar });
		store.set<BotList>(BOTS, (list) => list && { ...list, bots: list.bots.map((b) => (b.id === next.id ? next : b)) });
	};
	const face = { shape: bot.avatar.shape, color: bot.avatar.color };
	const isDefault = !bot.avatar.imageId && face.shape === DEFAULT_AVATAR.shape && face.color === DEFAULT_AVATAR.color;
	return (
		<Popover
			trigger={trigger}
			open={open}
			onOpenChange={(next) => {
				// It opens on the side the avatar shows: its picture, or its drawn face.
				if (next) setTab(bot.avatar.imageId ? "upload" : "bot");
				setOpen(next);
			}}
			align="center"
			sideOffset={10}
			label="Edit avatar"
			className="kb-avatar-pop"
		>
			<div className="kb-avatar-pop__head">
				<div className="kb-avatar-pop__tabs" role="tablist" aria-label="Avatar">
					{(["bot", "upload"] as const).map((value) => (
						<button
							key={value}
							type="button"
							role="tab"
							aria-selected={tab === value}
							className="kb-avatar-pop__tab"
							onClick={() => setTab(value)}
						>
							{value === "bot" ? "Bot" : "Upload"}
						</button>
					))}
				</div>
				<button
					type="button"
					className="kb-avatar-pop__reset"
					disabled={isDefault}
					onClick={() => {
						void save(DEFAULT_AVATAR);
						setTab("bot");
					}}
				>
					Reset
				</button>
			</div>
			<div className="kb-avatar-pop__body" role="tabpanel">
				{tab === "bot" ? (
					// Picking a drawn face replaces a picture.
					<AvatarPicker value={face} onChange={(avatar) => void save({ shape: avatar.shape, color: avatar.color })} />
				) : (
					<UploadZone
						bot={bot}
						onUploaded={(imageId) => {
							void save({ ...face, imageId });
							setOpen(false);
						}}
					/>
				)}
			</div>
		</Popover>
	);
}

/** Drop, paste or browse for a picture. */
function UploadZone({ bot, onUploaded }: { bot: Bot; onUploaded: (imageId: string) => void }) {
	const store = useStore();
	const input = useRef<HTMLInputElement>(null);
	const [busy, setBusy] = useState(false);
	const [over, setOver] = useState(false);
	const [error, setError] = useState<string>();
	const take = async (file: File | undefined) => {
		if (!file || busy) return;
		setError(undefined);
		if (!file.type.startsWith("image/")) return setError("Choose an image file.");
		setBusy(true);
		try {
			onUploaded(await uploadAvatarImage(store, bot, file));
		} catch {
			setError("That image could not be read.");
		} finally {
			setBusy(false);
		}
	};
	// A pasted image lands here while the tab is open, wherever focus is in the popover.
	useEffect(() => {
		const onPaste = (event: ClipboardEvent) => {
			const file = [...(event.clipboardData?.files ?? [])].find((item) => item.type.startsWith("image/"));
			if (!file) return;
			event.preventDefault();
			void take(file);
		};
		window.addEventListener("paste", onPaste);
		return () => window.removeEventListener("paste", onPaste);
	});
	return (
		<div
			className="kb-avatar-pop__drop"
			data-over={over || undefined}
			data-ref="avatar-drop"
			onDragOver={(event) => {
				event.preventDefault();
				setOver(true);
			}}
			onDragLeave={() => setOver(false)}
			onDrop={(event) => {
				event.preventDefault();
				setOver(false);
				void take(event.dataTransfer.files[0]);
			}}
		>
			{busy ? (
				<p>Uploading…</p>
			) : (
				<>
					<p>Drag, drop, or paste an image</p>
					<p className="kb-avatar-pop__or">or</p>
					<button type="button" className="kb-avatar-pop__browse" onClick={() => input.current?.click()}>
						Browse files
					</button>
				</>
			)}
			{error && (
				<p className="kb-avatar-pop__error" role="alert">
					{error}
				</p>
			)}
			<input
				ref={input}
				type="file"
				accept="image/*"
				hidden
				onChange={(event) => void take(event.target.files?.[0]).then(() => (event.target.value = ""))}
			/>
		</div>
	);
}
