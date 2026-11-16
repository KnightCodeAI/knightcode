// Feedback pieces: a progress bar, the status badge (pending ring, spinner, tick), alerts, empty states, the skeleton
// hand-over and a value that rolls when it changes.
import type { ReactNode } from "react";
import { cx } from "./cx.ts";

/** A determinate bar from 0 to 100. */
export function Progress({ value, label, className }: { value: number; label: string; className?: string }) {
	const v = Math.min(100, Math.max(0, value));
	return (
		<div
			className={cx("kb-progress", className)}
			role="progressbar"
			aria-label={label}
			aria-valuemin={0}
			aria-valuemax={100}
			aria-valuenow={Math.round(v)}
		>
			<span className="kb-progress__bar" style={{ width: `${v}%` }} />
		</div>
	);
}

export type BadgeState = "pending" | "loading" | "done";

/**
 * A round status mark: a dashed ring while pending, a spinning arc while loading, and on done the arc fades as a
 * filled disc pops in and its tick draws. `label` names it for assistive tech; leave it out when text beside it says
 * the same.
 */
export function StatusBadge({ state, size = 16, label }: { state: BadgeState; size?: number; label?: string }) {
	return (
		<span
			className="kb-status"
			data-state={state}
			style={{ "--kb-status-size": `${size}px` } as React.CSSProperties}
			role={label ? "img" : undefined}
			aria-label={label}
			aria-hidden={label ? undefined : true}
		>
			<svg className="kb-status__ring" viewBox="0 0 16 16">
				<circle cx="8" cy="8" r="6.75" />
			</svg>
			<svg className="kb-status__arc" viewBox="0 0 16 16">
				<circle cx="8" cy="8" r="6.75" pathLength={100} />
			</svg>
			<span className="kb-status__disc">
				<svg viewBox="0 0 16 16">
					<path d="M4.8 8.3 7 10.5 11.2 6" pathLength={1} />
				</svg>
			</span>
		</span>
	);
}

/** A spinner on its own. */
export function Spinner({ size = 16, label = "Loading" }: { size?: number; label?: string }) {
	return <StatusBadge state="loading" size={size} label={label} />;
}

export type AlertTone = "neutral" | "accent" | "danger";

/** A tinted notice with an icon tile, a title and a line of detail. */
export function Alert({
	tone = "neutral",
	icon,
	title,
	children,
	className,
}: {
	tone?: AlertTone;
	icon?: ReactNode;
	title: ReactNode;
	children?: ReactNode;
	className?: string;
}) {
	return (
		<div className={cx("kb-alert", `kb-alert--${tone}`, className)} role={tone === "danger" ? "alert" : "status"}>
			{icon && <span className="kb-alert__icon">{icon}</span>}
			<div className="kb-alert__text">
				<p className="kb-alert__title">{title}</p>
				{children && <p className="kb-alert__detail">{children}</p>}
			</div>
		</div>
	);
}

/** An empty state: icon tile, title, one line of help and an optional action. */
export function Empty({
	icon,
	title,
	children,
	action,
	className,
}: {
	icon?: ReactNode;
	title: ReactNode;
	children?: ReactNode;
	action?: ReactNode;
	className?: string;
}) {
	return (
		<div className={cx("kb-empty", className)}>
			{icon && <span className="kb-empty__icon">{icon}</span>}
			<p className="kb-empty__title">{title}</p>
			{children && <p className="kb-empty__detail">{children}</p>}
			{action && <div className="kb-empty__action">{action}</div>}
		</div>
	);
}

/** Shows `skeleton` until `loaded`, then cross-fades to the content through a 2px blur over 400ms. */
export function SkeletonReveal({
	loaded,
	skeleton,
	children,
	className,
}: {
	loaded: boolean;
	skeleton: ReactNode;
	children: ReactNode;
	className?: string;
}) {
	return (
		<div className={cx("kb-reveal", className)} data-loaded={loaded || undefined} aria-busy={!loaded}>
			<div className="kb-reveal__skeleton" aria-hidden>
				{skeleton}
			</div>
			<div className="kb-reveal__content" inert={!loaded}>
				{children}
			</div>
		</div>
	);
}

/** Text that rolls up into place whenever it changes, such as a count. */
export function TextSwap({ children, className }: { children: string | number; className?: string }) {
	return (
		<span className={cx("kb-swap", className)}>
			<span key={String(children)} className="kb-swap__value">
				{children}
			</span>
		</span>
	);
}
