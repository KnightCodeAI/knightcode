// Copied from apps/bots/test/slack-trigger.test.ts; the adapter's `matches` is `slackMatches` here.
// A Slack trigger's channel as the owner types it ("#deploys", "deploys", or an id) matches the event's channel.
import { expect, it } from "vitest";
import { slackDescribe, slackMatches, type TriggerEvent } from "../src/routines/index.ts";

const event = (fields: Record<string, string>): TriggerEvent => ({
	kind: "slack",
	routeKey: "T1",
	title: "",
	text: "",
	fields: { type: "message", text: "T-deploy now", ...fields },
});
const trigger = (channel: string) => ({
	kind: "slack" as const,
	channel,
	match: "keyword" as const,
	keyword: "t-deploy",
});

it("matches a Slack channel by name or id", () => {
	const inDeploys = event({ channel: "C0DEPLOY", channelName: "kc-bots-test" });
	for (const typed of ["#kc-bots-test", "kc-bots-test", "#KC-Bots-Test", "C0DEPLOY"])
		expect(slackMatches(trigger(typed), inDeploys)).toBe(true);
	expect(slackMatches(trigger("#general"), inDeploys)).toBe(false);
	// Without the name (lookup failed), only the id matches.
	expect(slackMatches(trigger("#kc-bots-test"), event({ channel: "C0DEPLOY" }))).toBe(false);
});

it("names the channel and the person in a Slack run once they are known", () => {
	const ids = slackDescribe({ type: "message", channel: "C0DEPLOY", user: "U0OWNER", text: "T-deploy now" });
	expect(ids.title).toBe("Slack message in C0DEPLOY");
	const named = slackDescribe({
		type: "message",
		channel: "C0DEPLOY",
		channelName: "kc-bots-test",
		user: "U0OWNER",
		userName: "Raghav",
		text: "T-deploy now",
	});
	expect(named.title).toBe("Slack message in #kc-bots-test");
	expect(named.text).toContain("message by Raghav in #kc-bots-test\nT-deploy now");
	expect(named.text).not.toContain("U0OWNER");
	// Another bot's post keeps its own name.
	expect(slackDescribe({ type: "message", channel: "C1", author: "the bot CI", fromBot: "1" }).text).toContain(
		"message by the bot CI in C1",
	);
});
