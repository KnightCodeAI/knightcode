// `@knightcode/durable/images/knightcode-images/node`: `createKnightCodeImages()` for Node and Bun, with the library's
// WebAssembly read from the installed `@earendil-works/pi-images`, on the calling thread or in a worker thread.
import type { ImageProcessor } from "../../tools/image-processor.ts";
import { threadedImages } from "../thread.ts";
import { installedKnightCodeImages } from "./installed.ts";
import { DEFAULT_IDLE_MS } from "./processor.ts";

/**
 * Where `createNodeKnightCodeImages` prepares images, and how long it keeps what it holds for them. `worker` (default `true`)
 * prepares them in a worker thread, so a large photo does not block the event loop for the 0.2 to 0.8 s it takes; the
 * thread exits `idleMs` after its last image (default 30 s) and holds the library's instance until then. `worker:
 * false` prepares them on the calling thread, with no thread to start or keep: the instance goes `idleMs` after the
 * last image (default 1 s), and `onDropped` is called each time it does (`KnightCodeImagesOptions.onDropped`).
 */
export type NodeKnightCodeImagesOptions =
	| { readonly worker?: true; readonly idleMs?: number }
	| { readonly worker: false; readonly idleMs?: number; readonly onDropped?: () => void };

/**
 * `createKnightCodeImages()` for Node and Bun, by default in a worker thread that keeps the process alive only while it
 * prepares an image; a worker that cannot start falls back to the calling thread. A single-file binary cannot resolve
 * the package: compile its own copy of `pi-images.wasm` and call `createKnightCodeImages()`. In a worker, the thread holds the
 * library's instance until it exits.
 */
export async function createNodeKnightCodeImages(options: NodeKnightCodeImagesOptions = {}): Promise<ImageProcessor> {
	if (options.worker === false) {
		return installedKnightCodeImages({ kind: "idle", ms: options.idleMs ?? DEFAULT_IDLE_MS }, options.onDropped);
	}
	// Run from source under a TypeScript runtime, as in tests; built, the worker sits next to this file as JS.
	const file = new URL(import.meta.url.endsWith(".ts") ? "./node-worker.ts" : "./node-worker.js", import.meta.url);
	return threadedImages(file, options.idleMs ?? 30_000, async () =>
		installedKnightCodeImages({ kind: "idle", ms: DEFAULT_IDLE_MS }),
	);
}
