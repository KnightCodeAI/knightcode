// The skills topic (spec section 18): the account's skills library with each skill's files, the bot's own skills and
// what it can do, skills imported from GitHub, and teaching a skill by showing it.
export {
	SKILL_BYTES_MAX,
	SKILL_FILE_MAX,
	SKILL_FILES_MAX,
	skillFilePath,
	textOf,
	toBase64,
	uploadBytes,
} from "./files.ts";
export {
	asUpload,
	fetchGitHubSkills,
	type GitHubSkill,
	importFromGitHub,
	NoSkills,
	parseGitHubUrl,
	ownerOnly,
	parseSkillFile,
	previewDrafts,
} from "./github-import.ts";
export { checkUploads, SKILL_REVISIONS_KEPT, SkillError, type SkillInput, SkillLibrary } from "./library.ts";
export { draftFromDemonstration, type TeachEvent, Teaching } from "./teach.ts";
export { type AbilitiesContext, skillTools } from "./tools.ts";
export {
	parseReview,
	type Proposal,
	REVIEW_STEPS,
	reviewPrompt,
	type ReviewSkill,
	STEP_LOG_MAX,
	stepLines,
} from "./review.ts";
export { PREPARE_INSTRUCTIONS, prepareSkill } from "./prepare.ts";
