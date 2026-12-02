// The memory topic (spec section 6): a bot's notes and their search, recall before each message, the notes and open
// work it always sees, what it learns after a run and the daily consolidation, history search, shared memory, and the
// shortening of old messages, and the owner's writing style learned from their sent email.
export { KEEP_RECENT, shortenOldMessages } from "./context-rules.ts";
export { absoluteDates, countRun, dream } from "./dream.ts";
export { extractAfterRun, NOTE_FORMAT, parseNotes } from "./extract.ts";
export { HistoryIndex, historyTools, NotFound } from "./history.ts";
export { IMPORT_PROMPT, importNotes } from "./import.ts";
export { INDEX_MAX_LINES, memoryText, SHARED_MAX_NOTES, sharedText } from "./index-file.ts";
export { recallNotes } from "./memory.ts";
export {
	anyWord,
	lastDayEverywhere,
	LET_GO_KEPT_MS,
	type LetGoReason,
	noteEndDate,
	type NoteInput,
	NotesStore,
	type NoteType,
	SITE_NOTES_SHOWN,
	siteOf,
	type StoredNote,
} from "./notes.ts";
export { foldQuote, NOTE_REVIEW_INSTRUCTIONS, noteReviewInput, quoteFound } from "./note-review.ts";
export { OpenWork } from "./open-work.ts";
export {
	ageLabel,
	type Helper,
	modelHelper,
	RECALL_ENTRY,
	RECALL_LIMIT,
	type RecallData,
	renderRecalled,
	selectRecall,
} from "./recall.ts";
export { REDACTED, redactSecrets } from "./redact.ts";
export { type Embedder, type NoteHit, openAiCompatibleEmbedder, searchNotes } from "./search.ts";
export { looksPrivate, type SharedNotes, shareNotes } from "./shared.ts";
export { type MemoryToolContext, memoryTools, type NoteCheck } from "./tools.ts";
export {
	learnWritingStyle,
	ownText,
	parseStyle,
	type SentEmail,
	sentEmailsFrom,
	type StyleNote,
	styleInput,
	WRITING_STYLE_LABEL,
	WRITING_STYLE_NOTE,
} from "./writing-style.ts";
