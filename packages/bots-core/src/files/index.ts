// The files topic: the file store (sealed bodies in object storage, the index in Postgres), the files the owner
// attaches to a message, a bot's knowledge files, and the tools whose results are files (images, shared files).
export { withAttachedFiles } from "./attachments.ts";
export {
	accountPrefixes,
	deleteAccountObjects,
	deleteFile,
	type FileMeta,
	fileRef,
	type FileStore,
	fileUrl,
	getFile,
	listFiles,
	pinFile,
	putFile,
} from "./files.ts";
export {
	availableImageModels,
	botOutput,
	imageTool,
	type PostFiles,
	type SaveOutput,
	SHARE_FILE_MAX,
	shareFileTool,
} from "./output-tools.ts";
export { botKnowledge, type Knowledge, knowledgeText, knowledgeTool } from "./knowledge.ts";
