// Per-connector permissions: reads, writes and each tool set to Auto review, Needs approval or Blocked. They feed the
// approval system.
import type { ConnectorPermissions as Permissions, PermissionLevel } from "@knightcode/bots-protocol";
import { Select } from "../primitives/Select.tsx";

const LEVELS: { value: PermissionLevel; label: string }[] = [
	{ value: "auto", label: "Auto-Review" },
	{ value: "approval", label: "Needs approval" },
	{ value: "blocked", label: "Blocked" },
];

/** A tool's own setting: its kind's level unless the owner picked one. */
const TOOL_LEVELS = [{ value: "default", label: "Same as its kind" }, ...LEVELS];
/** A tool that deletes, while writes run on their own: its default is to ask first. */
const DELETE_LEVELS = [{ value: "default", label: "Needs approval (deletes)" }, ...LEVELS];

/** Reads, writes, then each tool: the server's own list when it gave one, else any overrides already set. */
export function ConnectorPermissions({
	value,
	tools,
	onChange,
}: {
	value: Permissions;
	tools?: { name: string; description: string; read: boolean; destructive?: boolean }[];
	onChange: (value: Permissions) => void;
}) {
	const setTool = (tool: string, level: string) => {
		const next = { ...value.tools };
		if (level === "default") delete next[tool];
		else next[tool] = level as PermissionLevel;
		onChange({ ...value, tools: next });
	};
	if (tools && tools.length > 0)
		return (
			<>
				<ul className="kb-group__list kb-permissions">
					<li className="kb-group__row">
						<span>Reads</span>
						<Select
							label="Reads"
							value={value.reads}
							onValueChange={(reads) => onChange({ ...value, reads: reads as PermissionLevel })}
							options={LEVELS}
						/>
					</li>
					<li className="kb-group__row">
						<span>Writes</span>
						<Select
							label="Writes"
							value={value.writes}
							onValueChange={(writes) => onChange({ ...value, writes: writes as PermissionLevel })}
							options={LEVELS}
						/>
					</li>
				</ul>
				<details className="kb-tool-list" open={Object.keys(value.tools).length > 0}>
					<summary>
						{tools.length} {tools.length === 1 ? "tool" : "tools"}
					</summary>
					<ul className="kb-group__list kb-permissions">
						{tools.map((tool) => (
							<li className="kb-group__row kb-tool-list__row" key={tool.name}>
								<span className="kb-tool-list__main">
									<span className="kb-tool-list__name">
										{tool.name}
										<span
											className="kb-tool-list__kind"
											title={tool.destructive ? "Asks first even when writes run on their own" : undefined}
										>
											{tool.read ? "read" : tool.destructive ? "deletes" : "write"}
										</span>
									</span>
									{tool.description && <span className="kb-tool-list__detail">{tool.description}</span>}
								</span>
								<Select
									label={`Permission for ${tool.name}`}
									value={value.tools[tool.name] ?? "default"}
									onValueChange={(level) => setTool(tool.name, level)}
									options={tool.destructive && !tool.read && value.writes === "auto" ? DELETE_LEVELS : TOOL_LEVELS}
								/>
							</li>
						))}
					</ul>
				</details>
			</>
		);
	const row = (label: string, level: PermissionLevel, set: (level: PermissionLevel) => void) => (
		<li className="kb-group__row" key={label}>
			<span>{label}</span>
			<Select label={label} value={level} onValueChange={(next) => set(next as PermissionLevel)} options={LEVELS} />
		</li>
	);
	return (
		<ul className="kb-group__list kb-permissions">
			{row("Reads", value.reads, (reads) => onChange({ ...value, reads }))}
			{row("Writes", value.writes, (writes) => onChange({ ...value, writes }))}
			{Object.entries(value.tools).map(([tool, level]) =>
				row(tool, level, (next) => onChange({ ...value, tools: { ...value.tools, [tool]: next } })),
			)}
		</ul>
	);
}
