// A sign-in window whose address is only known after a request. A browser lets a page open a window only while it is
// handling the click, so the window opens empty at once and is pointed at the address when it arrives.

type Opened = { closed: boolean; opener: unknown; location: { replace(url: string): void }; close(): void };

const openPopup = (url: string): Opened | null => window.open(url, "_blank", "popup");

/** Call during the click. `go` shows the address and says whether a window took it; `close` drops an unused window. */
export function signInWindow(open: (url: string) => Opened | null = openPopup) {
	const early = open("");
	return {
		go(url: string): boolean {
			// Opened without `noopener` (that returns no handle to point), so the tie back to this page is cut by hand.
			const target = early && !early.closed ? early : open(url);
			if (!target) return false;
			target.opener = null;
			if (target === early) target.location.replace(url);
			return true;
		},
		close: () => early?.close(),
	};
}
