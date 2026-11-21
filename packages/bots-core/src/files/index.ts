// The files topic: the file store (sealed bodies in object storage, the index in Postgres), the files the owner
// attaches to a message, and a bot's knowledge files.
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
export { botKnowledge, type Knowledge, knowledgeText, knowledgeTool } from "./knowledge.ts";
