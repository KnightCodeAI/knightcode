// "Ask before opening links": with the preference on, a link to another site shows where it goes first. Bots write
// links from what they read on the web, so the address is shown in full, its site picked out, and the tricks a
// misleading link uses (no HTTPS, look-alike letters, a fake site before an @) are named.
import { useEffect, useState } from "react";
import { ArrowUpRight, Check, Copy, Globe, TriangleAlert } from "../icons/index.ts";
import { getPrefs, setPref } from "../prefs.ts";
import { Button } from "../primitives/Button.tsx";
import { Checkbox } from "../primitives/Checkbox.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { IconButton } from "../primitives/IconButton.tsx";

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

/** What about the address deserves a second look, in the order it is shown. */
export function linkWarnings(url: URL): string[] {
	const warnings: string[] = [];
	if (url.username) warnings.push(`The part before "@" is not the site. This link opens ${url.hostname}.`);
	// URL gives the host in punycode, so look-alike letters show as xn-- labels.
	if (url.hostname.split(".").some((label) => label.startsWith("xn--")))
		warnings.push("The address uses letters from other alphabets, which can imitate a familiar site.");
	if (url.protocol === "http:") warnings.push("Not secure: the page is sent without encryption.");
	return warnings;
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
	return <LinkGuardDialog key={url.href} url={url} onClose={() => setUrl(undefined)} />;
}

function LinkGuardDialog({ url, onClose }: { url: URL; onClose: () => void }) {
	const [stopAsking, setStopAsking] = useState(false);
	const [copied, setCopied] = useState(false);
	const warnings = linkWarnings(url);
	const userinfo = url.username && `${url.username}${url.password && `:${url.password}`}@`;
	const rest = `${url.port && `:${url.port}`}${url.pathname}${url.search}${url.hash}`;
	const open = () => {
		if (stopAsking) setPref("confirmLinks", false);
		window.open(url.href, "_blank", "noopener,noreferrer");
		onClose();
	};
	return (
		<Dialog
			open
			bare
			onOpenChange={(next) => !next && onClose()}
			title={`Open ${url.hostname}?`}
			width={440}
			dataRef="link-guard"
			className="kb-link-guard"
			footer={
				<>
					<Checkbox
						className="kb-link-guard__stop"
						checked={stopAsking}
						onCheckedChange={setStopAsking}
						label="Don't ask again"
					/>
					<Button variant="secondary" onClick={onClose}>
						Cancel
					</Button>
					<Button variant="primary" onClick={open}>
						Open
						<ArrowUpRight size={14} strokeWidth={2} aria-hidden />
					</Button>
				</>
			}
		>
			<div className="kb-link-guard__body">
				<div className="kb-link-guard__head" aria-hidden>
					<SiteTile host={url.hostname} />
					<div className="kb-link-guard__heading">
						<p className="kb-link-guard__title">
							Open <span className="kb-link-guard__site">{url.hostname}</span>?
						</p>
						<p className="kb-link-guard__lede">This link leaves Bots for another site.</p>
					</div>
				</div>
				<div className="kb-link-guard__address" data-insecure={url.protocol === "http:" || undefined}>
					<p className="kb-link-guard__url" title={url.href}>
						<span className="kb-link-guard__scheme">{url.protocol}//</span>
						{userinfo && <span className="kb-link-guard__userinfo">{userinfo}</span>}
						<span className="kb-link-guard__host">{url.hostname}</span>
						<span className="kb-link-guard__rest">{rest}</span>
					</p>
					<IconButton
						className="kb-link-guard__copy"
						label={copied ? "Copied" : "Copy link"}
						variant="ghost"
						size={28}
						icon={copied ? <Check size={14} strokeWidth={2} /> : <Copy size={14} strokeWidth={1.75} />}
						onClick={() =>
							void navigator.clipboard.writeText(url.href).then(() => {
								setCopied(true);
								setTimeout(() => setCopied(false), 1500);
							})
						}
					/>
				</div>
				{warnings.length > 0 && (
					<ul className="kb-link-guard__warnings" role="alert">
						{warnings.map((warning) => (
							<li key={warning}>
								<TriangleAlert size={14} strokeWidth={1.75} aria-hidden />
								{warning}
							</li>
						))}
					</ul>
				)}
			</div>
		</Dialog>
	);
}

/** The site's icon from the server, on a tile; a globe when it has none. */
function SiteTile({ host }: { host: string }) {
	const [failed, setFailed] = useState(false);
	return (
		<span className="kb-link-guard__tile">
			{failed ? (
				<Globe size={20} strokeWidth={1.5} />
			) : (
				<img
					src={`/api/favicon/${encodeURIComponent(host)}`}
					alt=""
					width={20}
					height={20}
					onError={() => setFailed(true)}
				/>
			)}
		</span>
	);
}
