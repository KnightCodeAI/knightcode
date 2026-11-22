// The owner's desktop app: the relay a run on any process reaches it through, the socket's half of the link, and the
// asking side (online, a command, a fetch through it).
export {
	CHUNK_BYTES,
	createDesktopRelay,
	DesktopGone,
	type DesktopRelay,
	type DesktopRequest,
	type ReplyChunk,
} from "./relay.ts";
export { desktopExec, desktopFetch, desktopOnline } from "./desktop.ts";
export { type DesktopLinkDeps, desktopLink, type DesktopSocket } from "./link.ts";
export {
	accountModelsWithLocal,
	findLocalModels,
	homeFetch,
	homeRouting,
	homeRoutingForDesktop,
	localHosts,
	localModels,
	type LocalModelsConfig,
	localModelServers,
	removeLocalServer,
	saveLocalServer,
} from "./local-models.ts";
