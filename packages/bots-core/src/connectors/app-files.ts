// Files for app tools: a tool parameter the provider marks `file_uploadable` (a Drive upload, an email attachment)
// takes a file from the bot's library, given by its id. The provider's own shape for it ({ name, mimetype, s3key }) names
// an upload only the provider can issue, so the bot is never offered it. When the bot calls the tool the file is pinned
// (its name, type, size and SHA-256) before the approval gate, so the owner approves that file and no other; when the
// action runs, the file is read again, checked against the pin and uploaded, and the provider's reference replaces it.

/** A file in the bot's library, as an app tool may use it. */
export interface LibraryFile {
	id: string;
	name: string;
	mime: string;
	bytes: Uint8Array;
}

/** The library file with this id when the bot may use it (the owner's attachment, or the bot's own file). */
export type ReadLibraryFile = (id: string) => Promise<LibraryFile | undefined>;

/** A library file fixed at the moment the bot asked: what the owner approves and what is sent. */
export interface PinnedFile {
	file: string;
	name: string;
	mimeType: string;
	size: number;
	sha256: string;
}

/** Uploads a file for one tool; the provider's reference to it. */
export type UploadFile = (file: LibraryFile) => Promise<Record<string, unknown>>;

/** The largest file an app tool takes (the provider's limit). */
export const APP_FILE_MAX = 15 * 1024 * 1024;

const SLOT_HINT = 'A file from the library: {"file": "<its id>"}, an attachment the owner sent or a file you shared.';

type Node = Record<string, unknown>;
const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && !Array.isArray(value);
const isSlot = (schema: Node) => schema.file_uploadable === true;

/** The schema with each file parameter taking a library file instead of the provider's upload reference. */
export function fileSlotSchemas(schema: unknown): unknown {
	if (Array.isArray(schema)) return schema.map(fileSlotSchemas);
	if (!isNode(schema)) return schema;
	if (isSlot(schema)) {
		const description = typeof schema.description === "string" && schema.description ? `${schema.description} ` : "";
		return {
			type: "object",
			description: `${description}${SLOT_HINT}`,
			properties: { file: { type: "string", description: "The library file's id." } },
			required: ["file"],
			additionalProperties: false,
		};
	}
	return Object.fromEntries(Object.entries(schema).map(([key, value]) => [key, fileSlotSchemas(value)]));
}

/** Whether the schema has a file parameter anywhere. */
export function hasFileSlots(schema: unknown): boolean {
	if (Array.isArray(schema)) return schema.some(hasFileSlots);
	if (!isNode(schema)) return false;
	return isSlot(schema) || Object.values(schema).some(hasFileSlots);
}

/** Each file parameter's value in `value`, mapped by `fn`, following the tool's original schema. */
async function mapSlots(schema: unknown, value: unknown, fn: (value: unknown) => Promise<unknown>): Promise<unknown> {
	if (!isNode(schema) || value === undefined || value === null) return value;
	if (isSlot(schema)) return fn(value);
	if (Array.isArray(value)) {
		if (!schema.items) return value;
		const out: unknown[] = [];
		for (const item of value) out.push(await mapSlots(schema.items, item, fn));
		return out;
	}
	for (const key of ["anyOf", "oneOf", "allOf"] as const) {
		const branch = Array.isArray(schema[key]) ? (schema[key] as unknown[]).find(hasFileSlots) : undefined;
		if (branch) return mapSlots(branch, value, fn);
	}
	if (isNode(value) && isNode(schema.properties)) {
		const properties = schema.properties;
		const out: Node = {};
		for (const [key, item] of Object.entries(value))
			out[key] = key in properties ? await mapSlots(properties[key], item, fn) : item;
		return out;
	}
	return value;
}

async function sha256(bytes: Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const idOf = (value: unknown): string | undefined =>
	isNode(value) && typeof value.file === "string" && value.file.trim() ? value.file.trim() : undefined;

/** The arguments with each library file pinned; throws, saying what to give, when a file is missing or unusable. */
/** Whether `args` sets any of the tool's file parameters: a send without its optional attachment sets none. */
export async function givesFiles(schema: unknown, args: Record<string, unknown>): Promise<boolean> {
	let found = false;
	await mapSlots(schema, args, async (value) => {
		found = true;
		return value;
	});
	return found;
}

export async function pinFiles(
	schema: unknown,
	args: Record<string, unknown>,
	read: ReadLibraryFile,
): Promise<Record<string, unknown>> {
	return (await mapSlots(schema, args, async (value) => {
		const id = idOf(value);
		if (!id) throw new Error(`A file parameter takes ${SLOT_HINT}`);
		const file = await read(id);
		if (!file)
			throw new Error(
				`There is no file ${id} in this bot's library. Use the id of an attachment or a file you shared.`,
			);
		if (file.bytes.byteLength === 0 || file.bytes.byteLength > APP_FILE_MAX)
			throw new Error(`${file.name} cannot be sent to an app: files go up to 15 MB.`);
		const pinned: PinnedFile = {
			file: file.id,
			name: file.name,
			mimeType: file.mime || "application/octet-stream",
			size: file.bytes.byteLength,
			sha256: await sha256(file.bytes),
		};
		return pinned;
	})) as Record<string, unknown>;
}

/** The files pinned anywhere in `args`, in order. */
export function pinnedFiles(args: unknown): PinnedFile[] {
	if (Array.isArray(args)) return args.flatMap(pinnedFiles);
	if (!isNode(args)) return [];
	if (typeof args.sha256 === "string" && typeof args.name === "string" && typeof args.size === "number")
		return [args as unknown as PinnedFile];
	return Object.values(args).flatMap(pinnedFiles);
}

/**
 * The arguments with each pinned file uploaded and replaced by the provider's reference. A file that changed or went
 * since it was pinned stops the action: the owner approved that file, not whatever has its id now.
 */
export async function uploadFiles(
	schema: unknown,
	args: Record<string, unknown>,
	read: ReadLibraryFile,
	upload: UploadFile,
): Promise<Record<string, unknown>> {
	return (await mapSlots(schema, args, async (value) => {
		const pin = value as Partial<PinnedFile>;
		if (!idOf(pin) || typeof pin.sha256 !== "string")
			throw new Error("The file was not checked when the action was asked.");
		const file = await read(pin.file!);
		if (!file || (await sha256(file.bytes)) !== pin.sha256)
			throw new Error(
				`${pin.name ?? "The file"} changed or was removed after the action was asked, so it was not sent.`,
			);
		return upload({ ...file, name: pin.name ?? file.name, mime: pin.mimeType ?? file.mime });
	})) as Record<string, unknown>;
}
