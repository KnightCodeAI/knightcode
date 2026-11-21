// The approvals topic: the policy that decides an outward action, standing grants, input provenance, durable
// approvals consumed once, the owner's approval settings, and the gate that ties them together.
export {
	APPROVAL_TTL_MS,
	botApprovals,
	clientApproval,
	type ConsumeResult,
	consumeApproval,
	createApproval,
	denyApproval,
	digestOf,
	getApproval,
	pendingApprovalFor,
	type StoredApproval,
} from "./approvals.ts";
export { answerApproval, answerClientApproval, deliverAction, gate, type GateContext } from "./gate.ts";
export { withinGrant } from "./grants.ts";
export { decide, modelReviewer, type Reviewer, ruleMatches } from "./policy.ts";
export { clearOutside, inherit, isOutside, markOutside, type OutsideSource } from "./provenance.ts";
export { approvalSettings, updateApprovalSettings } from "./settings.ts";
