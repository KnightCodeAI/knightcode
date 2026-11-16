// The gallery's section for the form controls, pickers, feedback pieces and agent blocks.
import {
	Alert,
	Button,
	Checkbox,
	Combobox,
	Empty,
	FilterChips,
	InlineCitation,
	MultiSelect,
	PlanCard,
	Progress,
	RadioGroup,
	ReasoningSteps,
	Skeleton,
	SkeletonReveal,
	Slider,
	Spinner,
	StatusBadge,
	type TaskItem,
	TaskList,
	ToggleGroup,
} from "@knightcode/bots-ui";
import { AlignCenter, AlignLeft, AlignRight, Bold, FolderPlus, Info, Italic, TriangleAlert, Underline } from "@knightcode/bots-ui/icons";
import { useEffect, useState } from "react";
import { Row } from "./gallery.tsx";

const FRAMEWORKS = [
	{ value: "next", label: "Next.js", group: "React" },
	{ value: "remix", label: "Remix", group: "React" },
	{ value: "astro", label: "Astro", group: "React" },
	{ value: "nuxt", label: "Nuxt", group: "Other frameworks" },
	{ value: "svelte", label: "SvelteKit", group: "Other frameworks" },
	{ value: "tanstack", label: "TanStack Start", group: "Other frameworks" },
];

const TASKS: TaskItem[] = [
	{ label: "Scaffold the project structure", state: "done" },
	{ label: "Build the component registry", state: "loading" },
	{ label: "Implement entitlement gating", state: "pending" },
	{ label: "Wire up Stripe checkout", state: "pending" },
	{ label: "Polish the landing page", state: "pending" },
];

const REASONING = [
	"Reading the March incident review end to end and marking the passages where the rollback comes up.",
	"The timeline has the bad build in front of everyone for 43 minutes before anyone could roll it back.",
	"So the policy needs a one-click rollback that anyone on call can run, not only the release owner.",
	"Drafting the policy around that: who can roll back, how fast, and what gets announced.",
];

function Demo({ title, children }: { title: string; children: React.ReactNode }) {
	return (
		<div style={{ display: "grid", gap: 8, alignContent: "start" }}>
			<span style={{ fontSize: 11, color: "var(--kb-color-text-tertiary)" }}>{title}</span>
			{children}
		</div>
	);
}

/** Steps a task list along so its badges and count animate on their own. */
function useMovingTasks(): TaskItem[] {
	const [step, setStep] = useState(1);
	useEffect(() => {
		const timer = setInterval(() => setStep((s) => (s + 1) % (TASKS.length + 2)), 1600);
		return () => clearInterval(timer);
	}, []);
	return TASKS.map((task, i) => ({
		label: task.label,
		state: i < step ? "done" : i === step ? "loading" : "pending",
	}));
}

export function ControlsGallery() {
	const [density, setDensity] = useState("default");
	const [terms, setTerms] = useState(true);
	const [news, setNews] = useState(false);
	const [volume, setVolume] = useState(40);
	const [align, setAlign] = useState("left");
	const [marks, setMarks] = useState<string[]>(["bold"]);
	const [chips, setChips] = useState(["playlists", "albums"]);
	const [framework, setFramework] = useState<string | undefined>();
	const [frameworks, setFrameworks] = useState<string[]>(["next"]);
	const [progress, setProgress] = useState(68);
	const [badge, setBadge] = useState<"loading" | "done">("loading");
	const [loaded, setLoaded] = useState(false);
	const [reasoningSteps, setReasoningSteps] = useState(2);
	const tasks = useMovingTasks();

	return (
		<>
			<Row title="Form basics">
				<Demo title="Radio group">
					<RadioGroup
						label="Density"
						value={density}
						onValueChange={setDensity}
						options={[
							{ value: "default", label: "Default" },
							{ value: "comfortable", label: "Comfortable" },
							{ value: "compact", label: "Compact" },
						]}
					/>
				</Demo>
				<Demo title="Checkbox">
					<Checkbox label="Accept terms and conditions" checked={terms} onCheckedChange={setTerms} />
					<Checkbox label="Send me product news" checked={news} onCheckedChange={setNews} />
				</Demo>
				<Demo title="Slider (drag it fast)">
					<div style={{ width: 220 }}>
						<Slider label="Volume" value={volume} onValueChange={setVolume} valueText={(v) => `${v}%`} />
					</div>
				</Demo>
				<Demo title="Toggle group">
					<ToggleGroup
						type="single"
						label="Text alignment"
						value={align}
						onValueChange={setAlign}
						items={[
							{ value: "left", label: "Align left", children: <AlignLeft size={15} /> },
							{ value: "center", label: "Align center", children: <AlignCenter size={15} /> },
							{ value: "right", label: "Align right", children: <AlignRight size={15} /> },
						]}
					/>
					<ToggleGroup
						type="multiple"
						label="Formatting"
						value={marks}
						onValueChange={setMarks}
						items={[
							{ value: "bold", label: "Bold", children: <Bold size={15} /> },
							{ value: "italic", label: "Italic", children: <Italic size={15} /> },
							{ value: "underline", label: "Underline", children: <Underline size={15} /> },
						]}
					/>
				</Demo>
			</Row>
			<Row title="Pickers">
				<Demo title="Filter chips (turn on neighbours)">
					<FilterChips
						label="Library filters"
						value={chips}
						onValueChange={setChips}
						chips={[
							{ value: "playlists", label: "Playlists", count: 8 },
							{ value: "albums", label: "Albums", count: 5 },
							{ value: "artists", label: "Artists", count: 3 },
							{ value: "podcasts", label: "Podcasts", count: 2 },
						]}
					/>
				</Demo>
				<Demo title="Combobox">
					<div style={{ width: 240 }}>
						<Combobox
							label="Framework"
							placeholder="Pick a framework"
							value={framework}
							onValueChange={setFramework}
							options={FRAMEWORKS}
						/>
					</div>
				</Demo>
				<Demo title="Multi-select">
					<div style={{ width: 280 }}>
						<MultiSelect
							label="Frameworks"
							placeholder="Pick frameworks"
							value={frameworks}
							onValueChange={setFrameworks}
							options={FRAMEWORKS}
						/>
					</div>
				</Demo>
			</Row>
			<Row title="Feedback">
				<Demo title="Progress">
					<div style={{ width: 220, display: "grid", gap: 8 }}>
						<Progress label="Upload" value={progress} />
						<span style={{ display: "flex", gap: 6 }}>
							<Button size="sm" onClick={() => setProgress((p) => Math.max(0, p - 20))}>
								−20
							</Button>
							<Button size="sm" onClick={() => setProgress((p) => Math.min(100, p + 20))}>
								+20
							</Button>
						</span>
					</div>
				</Demo>
				<Demo title="Spinner → done">
					<span style={{ display: "flex", alignItems: "center", gap: 10 }}>
						<Spinner />
						<StatusBadge state={badge} size={22} label={badge === "done" ? "Deployed" : "Deploying"} />
						<Button size="sm" onClick={() => setBadge((b) => (b === "done" ? "loading" : "done"))}>
							{badge === "done" ? "Reset" : "Complete"}
						</Button>
					</span>
				</Demo>
				<Demo title="Skeleton reveal">
					<div style={{ width: 240, display: "grid", gap: 8 }}>
						<SkeletonReveal
							loaded={loaded}
							skeleton={
								<div style={{ display: "grid", gap: 6 }}>
									<Skeleton height={14} />
									<Skeleton height={14} width="70%" />
								</div>
							}
						>
							<div style={{ fontSize: 13 }}>
								<strong>Rex</strong> finished the weekly report and filed it in Drive.
							</div>
						</SkeletonReveal>
						<Button size="sm" style={{ justifySelf: "start" }} onClick={() => setLoaded((l) => !l)}>
							{loaded ? "Reset" : "Reveal"}
						</Button>
					</div>
				</Demo>
				<Demo title="Alerts">
					<div style={{ width: 320, display: "grid", gap: 8 }}>
						<Alert icon={<Info size={14} />} title="Heads up">
							Your workspace has been updated.
						</Alert>
						<Alert tone="danger" icon={<TriangleAlert size={14} />} title="Sync failed">
							Drive refused the upload. Try again in a minute.
						</Alert>
					</div>
				</Demo>
				<Demo title="Empty state">
					<div style={{ width: 320 }}>
						<Empty
							icon={<FolderPlus size={16} />}
							title="No projects yet"
							action={<Button variant="primary">New project</Button>}
						>
							Create your first project to get started.
						</Empty>
					</div>
				</Demo>
			</Row>
			<Row title="Agent blocks">
				<Demo title="Reasoning steps">
					<div style={{ width: 420, display: "grid", gap: 8 }}>
						<ReasoningSteps
							title="Drafting the rollout policy"
							steps={REASONING.slice(0, reasoningSteps)}
							active={reasoningSteps < REASONING.length}
						/>
						<Button
							size="sm"
							style={{ justifySelf: "start" }}
							onClick={() => setReasoningSteps((n) => (n >= REASONING.length ? 1 : n + 1))}>
							{reasoningSteps >= REASONING.length ? "Restart" : "Next step"}
						</Button>
					</div>
				</Demo>
				<Demo title="Task list (steps itself)">
					<TaskList tasks={tasks} />
				</Demo>
				<Demo title="Plan card">
					<PlanCard
						title="Full-text search for the docs"
						summary="Index every page and put it behind ⌘K. Results are ranked by heading before body and cached at the edge."
						todos={[
							"Extract text from every doc page",
							"Build the search index",
							"Add the ⌘K search endpoint",
							"Rank headings above body text",
							"Cache results at the edge",
							"Ship the search dialog",
						]}
						autoApproveSeconds={30}
						onApprove={() => undefined}
						onView={() => undefined}
						onDownload={() => undefined}
					/>
				</Demo>
				<Demo title="Inline citations (hover the pills)">
					<p style={{ margin: 0, width: 420, fontSize: 14, lineHeight: "22px" }}>
						Soufrière Hills had been quiet for three centuries when it woke in July 1995 and began burying
						Plymouth, the capital of Montserrat, in ash.
						<InlineCitation
							sources={[
								{
									site: "Wikipedia",
									title: "Soufrière Hills volcano",
									snippet: "An active, complex stratovolcano with many lava domes forming its summit.",
									url: "https://en.wikipedia.org/wiki/Soufri%C3%A8re_Hills",
								},
							]}
						/>{" "}
						Pyroclastic flows overran the airport two years later, and two thirds of the island left for good.
						<InlineCitation
							sources={[
								{
									site: "BBC",
									title: "Montserrat, the Caribbean island half buried by its own volcano",
									snippet: "Reporting from the edge of Plymouth on the two thirds of the island that left.",
									date: "July 18, 2020",
									url: "https://www.bbc.com",
								},
								{ site: "USGS", title: "Soufrière Hills eruption summary", url: "https://www.usgs.gov" },
								{ site: "MVO", title: "Montserrat Volcano Observatory reports", url: "https://www.mvo.ms" },
							]}
						/>
					</p>
				</Demo>
			</Row>
		</>
	);
}
