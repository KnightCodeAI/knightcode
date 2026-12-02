// The pace tick on a usage bar (see pace.ts): where use would be by now if it went evenly through the period. The
// caption under the bar says the same in words when use is ahead of it.
export function PaceMark({ percent, period }: { percent: number; period: "day" | "month" }) {
	return (
		<span
			className="kb-usage-meter__pace"
			style={{ left: `${percent}%` }}
			title={`Even pace: ${Math.round(percent)}% of the ${period} has gone`}
			aria-hidden
			data-ref="usage-pace"
		/>
	);
}
