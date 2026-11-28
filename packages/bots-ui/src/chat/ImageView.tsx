// Images in a message (a bot's screenshots, say): shown inline, and opened full screen with their caption and a
// download button, the way a person's photo opens in a chat.
import type { FileRef } from "@knightcode/bots-protocol";
import { Download, Maximize2, X } from "../icons/index.ts";
import { Dialog as DialogPrimitive } from "radix-ui";
import { useEffect, useState } from "react";
import { IconButton } from "../primitives/IconButton.tsx";
import { useTopLayer } from "../primitives/layer.tsx";
import { useStore } from "../state/store.ts";

/** A file's short-lived download URL. */
export function useFileUrl(file: FileRef): string | undefined {
	return useFileLoad(file).url;
}

/** A file's download URL, whether getting it failed, and a way to ask again. */
function useFileLoad(file: FileRef): { url?: string; failed: boolean; retry: () => void } {
	const store = useStore();
	const [url, setUrl] = useState<string>();
	const [failed, setFailed] = useState(false);
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		let live = true;
		void store.api.getFile({ id: file.id }).then(
			(result) => live && setUrl(result.url),
			() => live && setFailed(true),
		);
		return () => {
			live = false;
		};
	}, [store, file.id, attempt]);
	return {
		url,
		failed,
		retry: () => {
			setFailed(false);
			setUrl(undefined);
			setAttempt((n) => n + 1);
		},
	};
}

/** One image, inline; pressing it opens it full screen. */
export function InlineImage({ file, caption }: { file: FileRef; caption?: string }) {
	const { url, failed, retry } = useFileLoad(file);
	// The address arrived but the picture itself did not load (expired, removed): the same way out.
	const [broken, setBroken] = useState(false);
	const [open, setOpen] = useState(false);
	if (failed || broken)
		return (
			<div className="kb-shot kb-shot--failed" role="alert">
				<span>Image couldn't load.</span>
				<button
					type="button"
					className="kb-panel-retry"
					onClick={() => {
						setBroken(false);
						retry();
					}}
				>
					Retry
				</button>
			</div>
		);
	return (
		<>
			<button type="button" className="kb-shot" aria-label="Open image full screen" onClick={() => setOpen(true)}>
				{url ? (
					<img src={url} alt={caption || file.name} loading="lazy" onError={() => setBroken(true)} />
				) : (
					<span className="kb-shot__placeholder" />
				)}
				{url && (
					<span className="kb-shot__expand" aria-hidden="true">
						<Maximize2 size={12} strokeWidth={2} />
					</span>
				)}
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
