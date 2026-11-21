// Copied from apps/bots/test/github-events.test.ts; only the import path changed.
// The editor's GitHub events are the names the Worker gives GitHub's deliveries: a routine made in the app can fire.
import { GITHUB_EVENTS } from "@knightcode/bots-protocol";
import { expect, it } from "vitest";
import { eventName } from "../src/routines/index.ts";

it("offers only GitHub events the Worker produces, and every one it produces", () => {
	const produced = [
		eventName("pull_request", { action: "opened" }),
		eventName("pull_request", { action: "synchronize" }),
		eventName("pull_request", { action: "closed", pull_request: { merged: true } }),
		eventName("pull_request", { action: "closed", pull_request: { merged: false } }),
		eventName("pull_request", { action: "review_requested" }),
		eventName("pull_request_review", { action: "submitted", review: { state: "approved" } }),
		eventName("pull_request_review", { action: "submitted", review: { state: "changes_requested" } }),
		eventName("pull_request_review", { action: "submitted", review: { state: "commented" } }),
		eventName("issue_comment", { action: "created", issue: { pull_request: {} } }),
		eventName("issue_comment", { action: "created", issue: {} }),
		eventName("pull_request_review_comment", { action: "created" }),
		eventName("pull_request_review_thread", { action: "resolved" }),
		eventName("pull_request_review_thread", { action: "unresolved" }),
		eventName("issues", { action: "opened" }),
		eventName("issues", { action: "assigned" }),
		eventName("check_suite", { action: "completed", check_suite: { conclusion: "success" } }),
		eventName("check_suite", { action: "completed", check_suite: { conclusion: "failure" } }),
	];
	expect(GITHUB_EVENTS.map(([name]) => name).sort()).toEqual([...produced].sort());
});
