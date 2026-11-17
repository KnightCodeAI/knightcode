// Images in a message (a bot's screenshots, say): shown inline, and opened full screen with their caption and a
// download button, the way a person's photo opens in a chat.
import type { FileRef } from "@knightcode/bots-protocol";
import { Download, X } from "../icons/index.ts";
import { Dialog as DialogPrimitive } from "radix-ui";
import { useEffect, useState } from "react";
import { IconButton } from "../primitives/IconButton.tsx";
import { useTopLayer } from "../primitives/layer.tsx";
import { useStore } from "../state/store.ts";

/** A file's short-lived download URL. */
export function useFileUrl(file: FileRef): string | undefined {
	const store = useStore();
	const [url, setUrl] = useState<string>();
	useEffect(() => {
		let live = true;
		void store.api
			.getFile({ id: file.id })
			.then((result) => live && setUrl(result.url))
			.catch(() => undefined);
		return () => {
			live = false;
		};
	}, [store, file.id]);
	return url;
}

/** One image, inline; pressing it opens it full screen. */
export function InlineImage({ file, caption }: { file: FileRef; caption?: string }) {
	const url = useFileUrl(file);
	const [open, setOpen] = useState(false);
	return (
		<>
			<button type="button" className="kb-shot" aria-label="Open image full screen" onClick={() => setOpen(true)}>
				{url ? <img src={url} alt={caption || file.name} loading="lazy" /> : <span className="kb-shot__placeholder" />}
			</button>
			{open && url && <ImageLightbox url={url} name={file.name} caption={caption} onClose={() => setOpen(false)} />}
		</>
	);
}

export function ImageLightbox({
	url,
	name,
	caption,
	onClose,
}: {
	url: string;
	name: string;
	caption?: string;
	onClose: () => void;
}) {
	const layer = useTopLayer(true);
	return (
		<DialogPrimitive.Root open={layer !== undefined} onOpenChange={(open) => !open && onClose()}>
			<DialogPrimitive.Portal container={layer}>
				<DialogPrimitive.Overlay className="kb-lightbox__scrim" />
				<DialogPrimitive.Content
					className="kb-lightbox"
					data-theme="dark"
					aria-describedby={undefined}
					// Focus the viewer, not its first button: a focused Download shows its tooltip (which takes the first
					// Escape) and downloads again on every Space or Enter.
					onOpenAutoFocus={(event) => {
						event.preventDefault();
						(event.currentTarget as HTMLElement).focus();
					}}
				>
					<DialogPrimitive.Title className="kb-visually-hidden">{caption || name}</DialogPrimitive.Title>
					<div className="kb-lightbox__actions">
						<IconButton
							label="Download"
							variant="ghost"
							size={32}
							icon={<Download size={16} />}
							onClick={() => window.open(url, "_blank", "noopener")}
						/>
						<DialogPrimitive.Close asChild>
							<IconButton label="Close" variant="ghost" size={32} icon={<X size={18} />} />
						</DialogPrimitive.Close>
					</div>
					<div className="kb-lightbox__cell">
						<img className="kb-lightbox__image" src={url} alt={caption || name} />
					</div>
					{caption && <p className="kb-lightbox__caption">{caption}</p>}
				</DialogPrimitive.Content>
			</DialogPrimitive.Portal>
		</DialogPrimitive.Root>
	);
}
