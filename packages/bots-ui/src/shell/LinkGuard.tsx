// "Ask before opening links": with the preference on, a link to another site shows where it goes first. Bots write
// links from what they read on the web, so the address is shown in full, with its site on its own line.
import { useEffect, useState } from "react";
import { getPrefs } from "../prefs.ts";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";

/** The outside address a click would open, if it is one. */
export function outsideLink(target: EventTarget | null, origin: string): URL | undefined {
	const anchor = target instanceof Element ? target.closest("a[href]") : null;
	if (!anchor) return undefined;
	try {
		const url = new URL(anchor.getAttribute("href") ?? "", origin);
		return (url.protocol === "https:" || url.protocol === "http:") && url.origin !== origin ? url : undefined;
	} catch {
		return undefined;
	}
}

export function LinkGuard() {
	const [url, setUrl] = useState<URL>();
	useEffect(() => {
		const onClick = (event: MouseEvent) => {
			if (!getPrefs().confirmLinks || event.defaultPrevented) return;
			const link = outsideLink(event.target, location.origin);
			if (!link) return;
			event.preventDefault();
			event.stopPropagation();
			setUrl(link);
		};
		// Capture: before the link, or a handler on it, acts.
		document.addEventListener("click", onClick, true);
		document.addEventListener("auxclick", onClick, true);
		return () => {
			document.removeEventListener("click", onClick, true);
			document.removeEventListener("auxclick", onClick, true);
		};
	}, []);
	if (!url) return null;
	const close = () => setUrl(undefined);
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && close()}
			title="Open this link?"
			width={420}
			dataRef="link-guard"
			footer={
				<>
					<Button variant="secondary" onClick={close}>
						Cancel
					</Button>
					<Button
						variant="primary"
						onClick={() => {
							window.open(url.href, "_blank", "noopener,noreferrer");
							close();
						}}
					>
						Open {url.hostname}
					</Button>
				</>
			}
		>
			<div className="kb-dialog__body kb-settings">
				<p className="kb-link-guard__host">{url.hostname}</p>
				<p className="kb-link-guard__url">{url.href}</p>
			</div>
		</Dialog>
	);
}
