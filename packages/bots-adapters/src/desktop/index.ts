// The desktop relay: a run on any process reaches the owner's desktop app through Postgres.
export {
	CHUNK_BYTES,
	createDesktopRelay,
	DesktopGone,
	type DesktopRelay,
	type DesktopRequest,
	type ReplyChunk,
} from "./relay.ts";
