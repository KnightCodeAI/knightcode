// A Slack trigger's channel as the owner types it ("#deploys", "deploys", or an id) matches the event's channel.
import { expect, it } from "vitest";
import { slackAdapter } from "../src/routines/slack-events.ts";
import type { TriggerEvent } from "../src/routines/triggers.ts";

const event = (fields: Record<string, string>): TriggerEvent => ({ kind: "slack", routeKey: "T1", title: "", text: "", fields: { type: "message", text: "T-deploy now", ...fields } });
const trigger = (channel: string) => ({ kind: "slack" as const, channel, match: "keyword" as const, keyword: "t-deploy" });

it("matches a Slack channel by name or id", () => {
	const inDeploys = event({ channel: "C0DEPLOY", channelName: "kc-bots-test" });
	for (const typed of ["#kc-bots-test", "kc-bots-test", "#KC-Bots-Test", "C0DEPLOY"]) expect(slackAdapter.matches(trigger(typed), inDeploys)).toBe(true);
	expect(slackAdapter.matches(trigger("#general"), inDeploys)).toBe(false);
	// Without the name (lookup failed), only the id matches.
	expect(slackAdapter.matches(trigger("#kc-bots-test"), event({ channel: "C0DEPLOY" }))).toBe(false);
});
