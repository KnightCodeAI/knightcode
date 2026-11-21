// The vault topic: envelope encryption, sealed archives and the account's data key. Secrets and credentials arrive
// with the rest of the topic in phase 3b (node-runtime.md).
export { type ArchiveManifest, openArchive, sealArchive } from "./archive.ts";
export { createDataKey, open, openBytes, seal, sealBytes, unwrapDataKey } from "./envelope.ts";
export { accountDataKey, importKek } from "./keys.ts";
