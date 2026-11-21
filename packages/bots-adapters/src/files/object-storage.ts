// Object storage from settings the composition roots read: S3_BUCKET turns S3 on, with its endpoint, region,
// credentials, path style and key prefix. Credentials are required rather than taken from the SDK's default chain, so
// the store never borrows credentials configured for something else. Adapted from the OBJECT_STORAGE_* reading of
// the S3 provider's model (the handoff names these S3_*).
import type { ObjectStorage } from "@knightcode/bots-ports";
import { createS3ObjectStorage } from "../providers/object-storage/s3/index.ts";

/** The store the settings describe. Throws when S3_BUCKET is unset or a setting is malformed: files need one. */
export function objectStorageFrom(env: Readonly<Record<string, string | undefined>>): ObjectStorage {
	const bucket = env.S3_BUCKET?.trim();
	if (!bucket) throw new Error("S3_BUCKET is not set: files need an S3-compatible bucket (S3_* settings)");
	const accessKeyId = env.S3_ACCESS_KEY_ID?.trim();
	const secretAccessKey = env.S3_SECRET_ACCESS_KEY?.trim();
	if (!accessKeyId || !secretAccessKey)
		throw new Error("S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY are required with S3_BUCKET");
	const endpoint = env.S3_ENDPOINT?.trim() || undefined;
	if (endpoint && !/^https?:\/\//.test(endpoint)) throw new Error("S3_ENDPOINT must be an http(s) URL");
	const pathStyle = env.S3_PATH_STYLE?.trim().toLowerCase();
	if (pathStyle && pathStyle !== "true" && pathStyle !== "false")
		throw new Error('S3_PATH_STYLE must be "true" or "false"');
	const prefix = (env.S3_PREFIX?.trim() ?? "").replace(/^\/+|\/+$/g, "");
	return createS3ObjectStorage({
		bucket,
		...(endpoint ? { endpoint } : {}),
		region: env.S3_REGION?.trim() || "auto",
		accessKeyId,
		secretAccessKey,
		pathStyle: pathStyle === "true",
		prefix: prefix ? `${prefix}/` : "",
	});
}
