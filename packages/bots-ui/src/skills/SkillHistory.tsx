// A skill's earlier versions in its editor: when each was written, who changed it after, the steps it had, and Restore
// to put it back (the version it replaces is kept in turn).
import type { Skill, SkillRevision } from "@knightcode/bots-protocol";
import { useEffect, useState } from "react";
import { formatStamp } from "../chat/layout.ts";
import { Button } from "../primitives/Button.tsx";
import { useBots, useStore } from "../state/store.ts";

export function SkillHistory({ skill, onRestored }: { skill: Skill; onRestored: (skill: Skill) => void }) {
	const store = useStore();
	const { data: bots } = useBots();
	const [open, setOpen] = useState(false);
	const [revisions, setRevisions] = useState<SkillRevision[]>();
	const [shown, setShown] = useState<number>();
	const [restoring, setRestoring] = useState<number>();
	const [loads, setLoads] = useState(0);
	useEffect(() => {
		if (!open) return;
		let live = true;
		void store.api.listSkillRevisions({ id: skill.id }).then(({ revisions: list }) => live && setRevisions(list));
		return () => {
			live = false;
		};
	}, [open, skill.id, loads, store]);
	const who = (by: string | undefined) =>
		by === "owner" ? "you" : (bots?.bots.find((bot) => bot.id === by)?.name ?? (by ? "a bot" : "someone"));
	const restore = async (version: number) => {
		setRestoring(version);
		try {
			onRestored(await store.api.restoreSkillRevision({ id: skill.id, version: String(version) }));
			setShown(undefined);
			setLoads((count) => count + 1);
		} finally {
			setRestoring(undefined);
		}
	};
	return (
		<section className="kb-skill-history" aria-label="Earlier versions">
			<Button variant="subtle" size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>
				{open ? "Hide earlier versions" : "Earlier versions"}
			</Button>
			{open && revisions?.length === 0 && (
				<p className="kb-settings__hint">No earlier versions yet. Each change keeps the version it replaces.</p>
			)}
			{open && revisions && revisions.length > 0 && (
				<ul className="kb-skill-history__list">
					{revisions.map((revision) => (
						<li key={revision.version} className="kb-skill-history__item" data-ref="skill-revision">
							<div className="kb-skill-history__row">
								<button
									type="button"
									className="kb-skill-history__open"
									aria-expanded={shown === revision.version}
									onClick={() => setShown(shown === revision.version ? undefined : revision.version)}
								>
									<span className="kb-skill-history__when">
										Version {revision.version} · {formatStamp(revision.writtenAt)}
									</span>
									<span className="kb-skill-history__meta">
										{revision.name !== skill.name ? `Named ${revision.name}. ` : ""}Replaced by{" "}
										{who(revision.replacedBy)},{" "}
										{formatStamp(revision.replacedAt).replace(/^(Today|Yesterday)/, (day) => day.toLowerCase())}
									</span>
								</button>
								<Button
									variant="secondary"
									size="sm"
									disabled={restoring !== undefined}
									onClick={() => void restore(revision.version)}
								>
									{restoring === revision.version ? "Restoring…" : "Restore"}
								</Button>
							</div>
							{shown === revision.version && (
								<div className="kb-skill-history__body">
									<p className="kb-skill-history__description">{revision.description}</p>
									<pre className="kb-skill-history__content">{revision.content}</pre>
								</div>
							)}
						</li>
					))}
				</ul>
			)}
		</section>
	);
}
