// A team file before it is added: each bot with what it brings (its skills, its routines, which arrive paused, and the
// apps to connect), ticked by default; then the group chats, each made only when all its bots are ticked.
import type { TeamFile } from "@knightcode/bots-protocol";
import { Checkbox } from "../primitives/Checkbox.tsx";

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The review. `selected` holds the ticked bots' indexes. */
export function TeamPreview({
	team,
	selected,
	onChange,
}: {
	team: TeamFile;
	selected: readonly number[];
	onChange: (selected: number[]) => void;
}) {
	const nameOf = (key: string) => team.bots.find((bot) => bot.key === key)?.recipe.profile.name ?? key;
	const ticked = (key: string) => selected.includes(team.bots.findIndex((bot) => bot.key === key));
	const apps = [
		...new Set(
			team.bots.flatMap((bot, index) =>
				selected.includes(index) ? bot.recipe.plugins.map((plugin) => plugin.name) : [],
			),
		),
	];
	return (
		<div className="kb-recipe" data-ref="team-preview">
			<section className="kb-recipe__group">
				<h3 className="kb-recipe__title">{team.name}</h3>
				<p className="kb-recipe__hint">
					{team.description ? `${team.description} ` : ""}
					Bots come with their instructions, skills and routines. Routines arrive paused; nothing they knew about anyone
					comes with them.
				</p>
				<div className="kb-recipe__items">
					{team.bots.map((bot, index) => {
						const { recipe } = bot;
						const parts = [
							count(recipe.skills.length, "skill"),
							recipe.routines.length ? `${count(recipe.routines.length, "routine")}, paused` : "",
							recipe.plugins.length ? `uses ${recipe.plugins.map((plugin) => plugin.name).join(", ")}` : "",
						].filter(Boolean);
						return (
							<div key={bot.key} className="kb-recipe__item">
								<label className="kb-recipe__check">
									<Checkbox
										checked={selected.includes(index)}
										onCheckedChange={(on) =>
											onChange(
												on ? [...selected, index].sort((a, b) => a - b) : selected.filter((other) => other !== index),
											)
										}
									/>
									<span>{recipe.profile.name}</span>
								</label>
								<p className="kb-recipe__note">{[bot.purpose, parts.join(" · ")].filter(Boolean).join(". ")}</p>
							</div>
						);
					})}
				</div>
			</section>
			{team.groups.length > 0 && (
				<section className="kb-recipe__group">
					<h3 className="kb-recipe__title">Group chats</h3>
					<div className="kb-recipe__items">
						{team.groups.map((group) => {
							const complete = group.members.every(ticked);
							return (
								<div key={group.name} className="kb-recipe__item">
									<div className="kb-recipe__check">
										<span>{group.name}</span>
									</div>
									<p className="kb-recipe__note">
										{complete
											? `${group.members.map(nameOf).join(", ")}, led by ${nameOf(group.lead)}.`
											: "Not made: tick all its bots to bring it over."}
									</p>
								</div>
							);
						})}
					</div>
				</section>
			)}
			{apps.length > 0 && (
				<section className="kb-recipe__group">
					<h3 className="kb-recipe__title">Apps to connect afterwards</h3>
					<p className="kb-recipe__hint">
						{apps.join(", ")}. Each is connected with your own account; the team brings none of anyone else's.
					</p>
				</section>
			)}
		</div>
	);
}
