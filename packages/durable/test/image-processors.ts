// The image processors Durable's image tests run against, each through its Node entry: Photon and knightcode-images.
import { createNodePhotonImages } from "@knightcode/durable/images/node";
import { createNodeKnightCodeImages } from "@knightcode/durable/images/knightcode-images/node";
import type { ImageProcessor } from "../src/tools/image-processor.ts";

/** A processor's Node entry, by its name in test titles. */
export type ProcessorEntry = {
	readonly name: string;
	create(options?: { readonly worker?: boolean; readonly idleMs?: number }): Promise<ImageProcessor>;
};

export const PROCESSORS: readonly ProcessorEntry[] = [
	{ name: "Photon", create: createNodePhotonImages },
	{ name: "knightcode-images", create: createNodeKnightCodeImages },
];
