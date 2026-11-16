// Agent work shown in the chat: the reasoning trace, a task list, a plan to approve and inline source citations.
import { ChevronDown, ChevronLeft, ChevronRight, Download, ListChecks, ListTodo } from "../../icons/index.ts";
import { Collapsible, HoverCard } from "radix-ui";
import { type ReactNode, useEffect, useState } from "react";
import { Button } from "../../primitives/Button.tsx";
import { cx } from "../../primitives/cx.ts";
import { type BadgeState, StatusBadge, TextSwap } from "../../primitives/Feedback.tsx";
import { useLayer } from "../../primitives/layer.tsx";

/** Nine dots breathing in turn: the bot is thinking. */
function ThinkingDots() {
	return (
		<span className="kb-dots" role="status" aria-label="Thinking">
			{Array.from({ length: 9 }, (_, i) => (
				<i key={i} style={{ animationDelay: `${((i % 3) + Math.floor(i / 3)) * 120}ms` }} />
			))}
		</span>
	);
}

/** Text with a light band sweeping across it while work is under way. */
function Shimmer({ active, children }: { active: boolean; children: ReactNode }) {
	return <span className={cx(active && "kb-shimmer")}>{children}</span>;
}

/**
 * The reasoning trace: a header with the current step and, below it, the paragraphs so far in a box that fades at
 * its edges. Each new paragraph comes in out of a blur.
 */
export function ReasoningSteps({
	title,
	steps,
	active,
	defaultOpen = true,
}: {
	title: string;
	steps: string[];
	active: boolean;
	defaultOpen?: boolean;
}) {
	const [open, setOpen] = useState(defaultOpen);
	return (
		<Collapsible.Root className="kb-reasoning" open={open} onOpenChange={setOpen}>
			<Collapsible.Trigger className="kb-reasoning__head">
				<span className="kb-reasoning__icon">
					{active ? <ThinkingDots /> : <ChevronDown size={14} strokeWidth={1.75} className="kb-chevron" />}
				</span>
				<Shimmer active={active}>{title}</Shimmer>
			</Collapsible.Trigger>
			<Collapsible.Content className="kb-collapse">
				<div className="kb-reasoning__body" role="region" aria-label="Reasoning" tabIndex={0}>
					{steps.map((step, i) => (
						<p key={i}>{step}</p>
					))}
				</div>
			</Collapsible.Content>
		</Collapsible.Root>
	);
}

export interface TaskItem {
	label: string;
	state: BadgeState;
}

/** A collapsible task list: a status badge and a done count in the header, one badge per task. */
export function TaskList({ title = "Tasks", tasks }: { title?: string; tasks: TaskItem[] }) {
	const [open, setOpen] = useState(true);
	const done = tasks.filter((t) => t.state === "done").length;
	const overall: BadgeState = done === tasks.length ? "done" : "loading";
	return (
		<Collapsible.Root className="kb-agent-card kb-tasks" open={open} onOpenChange={setOpen}>
			<Collapsible.Trigger className="kb-tasks__head">
				<StatusBadge state={overall} size={14} />
				<span className="kb-tasks__title">{title}</span>
				<span className="kb-tasks__count">
					<TextSwap>{done}</TextSwap>/{tasks.length}
				</span>
				<ChevronDown size={14} strokeWidth={1.75} className="kb-chevron" />
			</Collapsible.Trigger>
			<Collapsible.Content className="kb-collapse">
				<ul className="kb-tasks__list">
					{tasks.map((task) => (
						<li key={task.label} className="kb-tasks__row" data-state={task.state}>
							<StatusBadge state={task.state} size={14} />
							<Shimmer active={task.state === "loading"}>{task.label}</Shimmer>
						</li>
					))}
				</ul>
			</Collapsible.Content>
		</Collapsible.Root>
	);
}

/** Counts down from `seconds` while `running`, then calls `onElapsed` once. */
function useCountdown(seconds: number, running: boolean, onElapsed: () => void) {
	const [left, setLeft] = useState(seconds);
	useEffect(() => {
		if (!running) return;
		if (left <= 0) {
			onElapsed();
			return;
		}
		const timer = setTimeout(() => setLeft((n) => n - 1), 1000);
		return () => clearTimeout(timer);
	}, [left, running, onElapsed]);
	return left;
}

/**
 * A plan for the user to approve: title, summary, the first three to-dos (and how many more), an optional
 * auto-approve countdown, and View / Approve. ⌘↵ or Ctrl+Enter approves.
 */
export function PlanCard({
	title,
	summary,
	todos,
	autoApproveSeconds,
	onApprove,
	onView,
	onDownload,
}: {
	title: string;
	summary: string;
	todos: string[];
	autoApproveSeconds?: number;
	onApprove: () => void;
	onView?: () => void;
	onDownload?: () => void;
}) {
	const [settled, setSettled] = useState(false);
	const approve = () => {
		if (settled) return;
		setSettled(true);
		onApprove();
	};
	const left = useCountdown(autoApproveSeconds ?? 0, autoApproveSeconds !== undefined && !settled, approve);
	const shown = todos.slice(0, 3);
	return (
		<section
			className="kb-agent-card kb-plan"
			aria-label={title}
			onKeyDown={(event) => {
				if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) approve();
			}}
		>
			<header className="kb-plan__head">
				<span className="kb-plan__icon">
					<ListChecks size={14} strokeWidth={1.75} />
				</span>
				<h3 className="kb-plan__title">{title}</h3>
				{onDownload && (
					<button type="button" className="kb-plan__download" aria-label="Download plan" onClick={onDownload}>
						<Download size={14} strokeWidth={1.75} />
					</button>
				)}
			</header>
			<p className="kb-plan__summary">{summary}</p>
			<div className="kb-plan__todos">
				<p className="kb-plan__todos-head">
					<ListTodo size={14} strokeWidth={1.75} />
					<span>To-dos</span>
					<span className="kb-plan__todos-count">{todos.length}</span>
				</p>
				<ul>
					{shown.map((todo) => (
						<li key={todo}>
							<StatusBadge state="pending" size={12} />
							{todo}
						</li>
					))}
					{todos.length > shown.length && <li className="kb-plan__more">⋯ {todos.length - shown.length} more</li>}
				</ul>
			</div>
			<footer className="kb-plan__foot">
				{autoApproveSeconds !== undefined && !settled && (
					<span className="kb-plan__auto">
						<svg className="kb-plan__ring" viewBox="0 0 16 16" aria-hidden>
							<circle cx="8" cy="8" r="6" pathLength={1} style={{ animationDuration: `${autoApproveSeconds}s` }} />
						</svg>
						Auto approve in <TextSwap>{`${left}s`}</TextSwap>
					</span>
				)}
				<span className="kb-plan__actions">
					{onView && (
						<Button size="sm" variant="secondary" onClick={onView}>
							View plan
						</Button>
					)}
					<Button size="sm" variant="primary" onClick={approve} disabled={settled}>
						{settled ? "Approved" : "Approve"}
						{!settled && <kbd className="kb-kbd">⌘↵</kbd>}
					</Button>
				</span>
			</footer>
		</section>
	);
}

export interface CitationSource {
	site: string;
	title: string;
	snippet?: string;
	date?: string;
	url: string;
}

/** A source pill after a sentence; hovering opens a card that pages through every source behind it. */
export function InlineCitation({ sources }: { sources: CitationSource[] }) {
	const layer = useLayer();
	const [index, setIndex] = useState(0);
	const first = sources[0];
	if (!first) return null;
	const current = sources[index] ?? first;
	return (
		<HoverCard.Root openDelay={150} closeDelay={120} onOpenChange={(open) => !open && setIndex(0)}>
			<HoverCard.Trigger asChild>
				<a className="kb-cite" href={first.url} target="_blank" rel="noreferrer">
					<span className="kb-cite__dot" aria-hidden>
						{first.site.slice(0, 1)}
					</span>
					{first.site}
					{sources.length > 1 && <span className="kb-cite__more">+{sources.length - 1}</span>}
				</a>
			</HoverCard.Trigger>
			<HoverCard.Portal container={layer}>
				<HoverCard.Content className="kb-floating kb-pop kb-cite-card" side="bottom" align="start" sideOffset={6}>
					{sources.length > 1 && (
						<div className="kb-cite-card__pager">
							<button
								type="button"
								aria-label="Previous source"
								disabled={index === 0}
								onClick={() => setIndex(index - 1)}
							>
								<ChevronLeft size={14} />
							</button>
							<button
								type="button"
								aria-label="Next source"
								disabled={index === sources.length - 1}
								onClick={() => setIndex(index + 1)}
							>
								<ChevronRight size={14} />
							</button>
							<span className="kb-cite-card__index">
								{index + 1}/{sources.length}
							</span>
						</div>
					)}
					<a className="kb-cite-card__body" href={current.url} target="_blank" rel="noreferrer">
						<span className="kb-cite-card__site">
							<span className="kb-cite__dot" aria-hidden>
								{current.site.slice(0, 1)}
							</span>
							{current.site}
						</span>
						<span className="kb-cite-card__title">{current.title}</span>
						{current.snippet && <span className="kb-cite-card__snippet">{current.snippet}</span>}
						{current.date && <span className="kb-cite-card__date">{current.date}</span>}
					</a>
				</HoverCard.Content>
			</HoverCard.Portal>
		</HoverCard.Root>
	);
}
