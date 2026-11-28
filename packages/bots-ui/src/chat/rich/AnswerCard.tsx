// An answer card in a reply (a ```card block): a list or tiles of options, or options compared side by side. When the
// card asks the owner to pick, each option is a button that sends its name as their reply, where the chat can send
// (AnswerSend); elsewhere the card is shown without buttons.
import { type AnswerCard as Card, answerChoices } from "@knightcode/bots-protocol";
import { createContext, useContext, useState } from "react";
import { Check } from "../../icons/index.ts";

/** How a card's chosen option is sent as the owner's reply; absent where nothing can be sent. */
export const AnswerSend = createContext<((text: string) => void) | undefined>(undefined);

export function AnswerCard({ card }: { card: Card }) {
	const send = useContext(AnswerSend);
	const [chosen, setChosen] = useState<string>();
	const choices = send ? answerChoices(card) : [];
	const choose = (label: string) => {
		if (chosen || !send) return;
		setChosen(label);
		send(label);
	};
	const state = (label: string) => (chosen === undefined ? undefined : chosen === label ? "chosen" : "other");
	return (
		<section className="kb-acard" data-kind={card.kind} data-ref="answer-card" aria-label={card.title}>
			<header className="kb-acard__head">
				<h4 className="kb-acard__title">{card.title}</h4>
				{card.kind === "compare" && card.verdict && <p className="kb-acard__verdict">{card.verdict}</p>}
			</header>
			{card.kind === "items" ? (
				<ol className="kb-acard__items" data-layout={card.layout ?? "list"} data-ranked={card.ranked || undefined}>
					{card.items.map((item, index) => {
						const body = (
							<>
								{card.ranked && <span className="kb-acard__rank">{index + 1}</span>}
								<span className="kb-acard__main">
									<span className="kb-acard__name">
										{item.title}
										{item.badge && <span className="kb-acard__badge">{item.badge}</span>}
									</span>
									{item.sub && <span className="kb-acard__sub">{item.sub}</span>}
								</span>
								{item.value && <span className="kb-acard__value">{item.value}</span>}
								{state(item.title) === "chosen" && <Check size={14} className="kb-acard__check" aria-hidden />}
							</>
						);
						return (
							<li key={index}>
								{choices.length ? (
									<button
										type="button"
										className="kb-acard__item"
										data-state={state(item.title)}
										disabled={chosen !== undefined}
										onClick={() => choose(item.title)}
									>
										{body}
									</button>
								) : item.url ? (
									<a className="kb-acard__item" href={item.url} target="_blank" rel="noreferrer noopener">
										{body}
									</a>
								) : (
									<div className="kb-acard__item">{body}</div>
								)}
							</li>
						);
					})}
				</ol>
			) : (
				<div className="kb-acard__scroll">
					<table className="kb-acard__table">
						<thead>
							<tr>
								<th scope="col" />
								{card.columns.map((column, index) => (
									<th key={index} scope="col" data-winner={card.winner === index || undefined}>
										{card.winner === index && <span className="kb-acard__badge">Pick</span>}
										<span className="kb-acard__name">{column.label}</span>
										{column.sub && <span className="kb-acard__sub">{column.sub}</span>}
									</th>
								))}
							</tr>
						</thead>
						<tbody>
							{card.rows.map((row, r) => (
								<tr key={r}>
									<th scope="row">{row.label}</th>
									{row.values.map((value, index) => (
										<td key={index} data-best={row.best === index || undefined}>
											{value}
										</td>
									))}
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
			{card.kind === "items" && card.note && <p className="kb-acard__note">{card.note}</p>}
			{card.pick && (
				<footer className="kb-acard__pick">
					<p className="kb-acard__question">{card.pick.question}</p>
					{card.kind === "compare" && choices.length > 0 && (
						<div className="kb-acard__choices">
							{choices.map((label) => (
								<button
									key={label}
									type="button"
									className="kb-acard__choice"
									data-state={state(label)}
									disabled={chosen !== undefined}
									onClick={() => choose(label)}
								>
									{state(label) === "chosen" && <Check size={14} aria-hidden />}
									{label}
								</button>
							))}
						</div>
					)}
				</footer>
			)}
		</section>
	);
}
