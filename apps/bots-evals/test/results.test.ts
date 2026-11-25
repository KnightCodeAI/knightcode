// The scores a campaign reports: pass@1, pass@k (at least one of k passes) and pass^k (all k pass), from completed
// attempts only, and an attempt's status from its required checks.
import { expect, it } from "vitest";
import { type AttemptResult, type CheckResult, passAtK, passPowK, statusOf, summarize } from "../src/results.ts";

const check = (pass: boolean, required = true): CheckResult =>
	({ id: "c", kind: "check", aspect: "outcome", failure: "reasoning", required, pass }) as CheckResult;

it("passes an attempt when every required check passes, whatever the optional ones say", () => {
	expect(statusOf([check(true), check(false, false)])).toBe("pass");
	expect(statusOf([check(true), check(false)])).toBe("fail");
});

it("computes pass@k and pass^k from n attempts with c passes, and nothing with fewer than k", () => {
	expect(passAtK(3, 1, 3)).toBe(1);
	expect(passAtK(3, 0, 3)).toBe(0);
	expect(passAtK(4, 2, 2)).toBeCloseTo(1 - 1 / 6);
	expect(passPowK(3, 3, 3)).toBe(1);
	expect(passPowK(3, 2, 3)).toBe(0);
	expect(passPowK(4, 3, 2)).toBeCloseTo(3 / 6);
	expect(passAtK(2, 2, 3)).toBeNull();
	expect(passPowK(2, 2, 3)).toBeNull();
});

it("summarizes per scenario from completed attempts, keeping incomplete ones apart, and cost only when known", () => {
	const attempt = (status: AttemptResult["status"], seconds: number, costUsd: number | null): AttemptResult =>
		({ scenario: "s", title: "S", stance: "regression", status, seconds, costUsd, checks: [] }) as unknown as AttemptResult;
	const [summary] = summarize([attempt("pass", 10, 0.1), attempt("fail", 30, 0.2), attempt("incomplete", 5, 0.05)], 2);
	expect(summary).toMatchObject({ attempts: 2, passed: 1, incomplete: 1, passAt1: 0.5, passPowK: 0, medianSeconds: 10 });
	expect(summary!.costUsd).toBeCloseTo(0.35);
	expect(summarize([attempt("pass", 1, null)], 1)[0]!.costUsd).toBeNull();
});
