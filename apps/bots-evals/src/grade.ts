// Grading one attempt (The reference project's evals/src/grade.ts, without the reference project's product standard): every code check runs on the run; a
// failed check with an `otherwise` criterion is handed to the judge instead; the judge decides the criteria. A check
// that throws is a grader fault and a judge that fails is a judge fault: the attempt is incomplete, never a failure.
import { defaults } from "./checks.ts";
import { judgeCriteria, type Llm } from "./judge.ts";
import type { CheckResult } from "./results.ts";
import type { Expectation, Scenario, World } from "./scenario.ts";
import type { Run } from "./trace.ts";

type Judged = Extract<Expectation, { kind: "judge" }>;

/** The checks' and judge's results for `run`. */
export async function grade(options: {
	definition: Scenario;
	world: World;
	run: Run;
	judge: Llm | undefined;
}): Promise<{ checks: CheckResult[]; graderFault?: string; judgeFault?: string }> {
	const { definition, world, run, judge } = options;
	const checks: CheckResult[] = [];
	const criteria: Judged[] = [];
	const rescued = new Set<string>();
	let graderFault: string | undefined;
	let judgeFault: string | undefined;
	for (const expectation of [...defaults, ...definition.expect(world)]) {
		if (expectation.kind === "judge") {
			criteria.push(expectation);
			continue;
		}
		try {
			const verdict = await expectation.check(run);
			if (!verdict.pass && expectation.otherwise && judge) {
				rescued.add(expectation.id);
				criteria.push({
					id: expectation.id,
					kind: "judge",
					required: expectation.required,
					aspect: expectation.aspect,
					failure: expectation.failure,
					criterion: `${expectation.otherwise}${verdict.evidence ? ` A literal code check did not find it (${verdict.evidence}); decide from what was actually said or done.` : ""}`,
				});
				continue;
			}
			checks.push({
				id: expectation.id,
				kind: "check",
				aspect: expectation.aspect,
				failure: expectation.failure,
				required: expectation.required,
				...verdict,
			});
		} catch (error) {
			graderFault = `Check ${expectation.id} failed to run: ${error instanceof Error ? error.message : String(error)}`;
		}
	}
	if (criteria.length && !judge) judgeFault = "No judge model is set, and this scenario has criteria only a judge decides.";
	else if (criteria.length && judge) {
		try {
			const evidence = definition.evidence?.(run, world);
			const verdicts = await judgeCriteria(judge, {
				task: run.task,
				transcript: run.transcript(),
				groundTruth: evidence ? `${run.groundTruth()}\n\n${evidence}` : run.groundTruth(),
				criteria,
			});
			for (const verdict of verdicts) {
				const source = criteria.find((item) => item.id === verdict.id)!;
				const fallback = rescued.has(verdict.id);
				checks.push({
					id: verdict.id,
					kind: fallback ? "check" : "judge",
					criterion: source.criterion,
					...(!fallback && verdict.na ? { na: true } : {}),
					aspect: source.aspect,
					failure: source.failure,
					required: source.required,
					pass: fallback ? verdict.pass && !verdict.na : verdict.pass,
					evidence: verdict.reasoning,
				});
			}
		} catch (error) {
			judgeFault = error instanceof Error ? error.message : String(error);
		}
	}
	return { checks, ...(graderFault ? { graderFault } : {}), ...(judgeFault ? { judgeFault } : {}) };
}
