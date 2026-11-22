// The only container files the screen capability may expose: noVNC's core and vendor JavaScript modules.
// Copied from the Worker's computer/screen-assets.ts unchanged.

/** Validates a wire path before either the object proxies it or the bridge opens it on disk. */
export function isScreenModule(path: string): boolean {
	return /^(core|vendor)\/[\w\/-]+\.js$/.test(path);
}
