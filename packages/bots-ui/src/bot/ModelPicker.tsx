// Model and thinking level, from the models the user's connected providers offer. Never a built-in list.
// A popover: a rail of provider marks and Favorites beside the list, a search across every provider, stars kept on the
// account, and, where a thinking level is stored, its levels in a column of their own. A provider the account reaches
// through a sign-in (a subscription) wears a badge on its mark, so it stands apart from one reached with an API key.
import type { Account, ModelOption, ModelRef } from "@knightcode/bots-protocol";
import { ChevronDown, Monitor, Star, UserRound } from "../icons/index.ts";
import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { cx } from "../primitives/cx.ts";
import { Popover } from "../primitives/Popover.tsx";
import { useToast } from "../primitives/Toast.tsx";
import { Tooltip } from "../primitives/Tooltip.tsx";
import { navigate } from "../shell/routes.ts";
import { useResource, useStore } from "../state/store.ts";
import {
	FAVORITES,
	initialTab,
	listedModels,
	nextThinking,
	priceText,
	providerTabs,
	toggleFavorite,
} from "./model-list.ts";
import { providerMark } from "./provider-marks.ts";

export const THINKING_LABELS: Record<string, string> = { off: "Off", low: "Low", medium: "Medium", high: "High" };

/** A model's name in a list, marked when it cannot read images (screenshots, photos, scanned pages). */
export const modelLabel = (model: Pick<ModelOption, "name" | "images">) =>
	model.images ? model.name : `${model.name} · text only`;

export const modelKey = (model: Pick<ModelRef, "provider" | "modelId">) => `${model.provider}/${model.modelId}`;

/** The API's models; empty until the user connects a provider. */
export function useModels(): ModelOption[] {
	const { data } = useResource("models", (api) => api.listModels({}));
	return data?.models ?? [];
}

type Ref = Pick<ModelRef, "provider" | "modelId">;

/** The account's starred models, and a toggle that saves at once and puts them back if saving fails. */
export function useFavoriteModels(): { favorites: Ref[]; toggle: (model: Ref) => void } {
	const store = useStore();
	const toast = useToast();
	const { data } = useResource("account", (api) => api.getAccount({}));
	return {
		favorites: data?.favoriteModels ?? [],
		toggle: (model) => {
			let next: Ref[] = [];
			store.set<Account>("account", (account) => {
				next = toggleFavorite(account?.favoriteModels ?? [], model);
				return account && { ...account, favoriteModels: next };
			});
			// The list shown is already the one saved; writing the reply back could undo a later toggle.
			store.api.updateAccount({ favoriteModels: next }).catch(() => {
				store.reload("account");
				toast({ text: "Favorites were not saved", tone: "error" });
			});
		},
	};
}

/** How a provider reads aloud: its name, and that it is a sign-in. */
const providerSpoken = (name: string, signIn: boolean) => (signIn ? `${name}, signed in` : name);

/** A provider's mark: its logo, a screen for a server on the user's computer, else its initial; badged for a sign-in. */
export function ProviderMark({ provider, name, signIn }: { provider: string; name: string; signIn?: boolean }) {
	const mark = providerMark(provider);
	return (
		<span className="kb-provider-mark" aria-hidden>
			{provider.startsWith("local-") ? (
				<Monitor className="kb-provider-mark__glyph" strokeWidth={1.75} />
			) : mark ? (
				<svg className="kb-provider-mark__glyph" viewBox="0 0 24 24" fill="currentColor">
					{mark.map((path) => (
						<path
							key={path.d}
							d={path.d}
							fillRule={path.evenodd ? "evenodd" : undefined}
							clipRule={path.evenodd ? "evenodd" : undefined}
							opacity={path.opacity}
						/>
					))}
				</svg>
			) : (
				// Drawn from the attribute, so it never joins the name read from the text.
				<span className="kb-provider-mark__initial" data-initial={(name.trim()[0] ?? "?").toUpperCase()} />
			)}
			{signIn && (
				<span className="kb-provider-mark__badge" data-sign-in="">
					<UserRound strokeWidth={3} />
				</span>
			)}
		</span>
	);
}

export interface ModelPickerProps {
	value: ModelRef | null;
	onChange: (model: ModelRef | null) => void;
	/** The trigger's accessible name. */
	label?: string;
	/** The models to offer; every model the API lists by default. */
	models?: ModelOption[];
	/** Offer the model's thinking levels and keep the level in the value. */
	thinking?: boolean;
	/** A choice of no model, such as "None", listed first. */
	none?: string;
	/** The trigger's text while nothing is chosen. */
	placeholder?: string;
	/** For screenshot comparisons. */
	dataRef?: string;
}

/** A trigger like a compact select, opening the model list. */
export function ModelPicker({
	value,
	onChange,
	label = "Model",
	models: given,
	thinking = false,
	none,
	placeholder = "Choose",
	dataRef,
}: ModelPickerProps) {
	const all = useModels();
	// The same request useModels reads: "No models yet" only once the list is in, not while it loads.
	const loaded = useResource("models", (api) => api.listModels({})).data !== undefined;
	const models = given ?? all;
	const [open, setOpen] = useState(false);
	const current = value ? models.find((m) => modelKey(m) === modelKey(value)) : undefined;
	if (models.length === 0 && !none && !given && !loaded) return null;
	if (models.length === 0 && !none)
		return (
			<p className="kb-settings__hint">
				No models yet.{" "}
				<button
					type="button"
					className="kb-link-button"
					onClick={() => navigate({ name: "settings", section: "providers" })}
				>
					Connect a provider
				</button>
			</p>
		);
	const level = thinking && current ? nextThinking(current, value?.thinking) : undefined;
	const text = !value
		? (none ?? placeholder)
		: current
			? `${modelLabel(current)}${level ? ` · ${THINKING_LABELS[level] ?? level}` : ""}`
			: `${value.modelId} (unavailable)`;
	return (
		<Popover
			open={open}
			onOpenChange={setOpen}
			align="end"
			label="Models"
			className="kb-model-picker"
			onOpenAutoFocus={(event) => {
				// Typing searches, as in a select; the panel would otherwise focus its first tab.
				event.preventDefault();
				(event.currentTarget as HTMLElement).querySelector<HTMLInputElement>(".kb-model-picker__search")?.focus();
			}}
			trigger={
				<button
					type="button"
					role="combobox"
					aria-expanded={open}
					aria-haspopup="dialog"
					aria-label={label}
					className="kb-select__trigger kb-model-picker__trigger"
					data-ref={dataRef}
				>
					{current && (
						<ProviderMark
							provider={current.provider}
							name={current.providerName ?? current.provider}
							signIn={current.signIn}
						/>
					)}
					<span className="kb-model-picker__value">{text}</span>
					<span className="kb-select__icon">
						<ChevronDown size={10} strokeWidth={2} />
					</span>
				</button>
			}
		>
			<ModelList
				models={models}
				value={value}
				thinking={thinking}
				none={none}
				onPick={(next, close) => {
					onChange(next);
					if (close) setOpen(false);
				}}
			/>
		</Popover>
	);
}

/** Toggles the highlighted model's star from the search box. */
const isStarKey = (event: KeyboardEvent) => event.key === "Enter" && (event.ctrlKey || event.metaKey);

/** The open picker. `onPick`'s `close` is false when the picked model's levels are to be chosen next. */
function ModelList({
	models,
	value,
	thinking,
	none,
	onPick,
}: {
	models: ModelOption[];
	value: ModelRef | null;
	thinking: boolean;
	none: string | undefined;
	onPick: (model: ModelRef | null, close: boolean) => void;
}) {
	const { favorites, toggle } = useFavoriteModels();
	const [tab, setTab] = useState(() => initialTab(models, favorites, value));
	const [query, setQuery] = useState("");
	const id = useId();
	const levelsRef = useRef<HTMLDivElement>(null);
	const bodyRef = useRef<HTMLDivElement>(null);
	// An open dialog locks scrolling everywhere outside its own box, and this panel sits outside it (in the top layer).
	// Scrolls that start here stop here, before the lock's document listener can cancel them; the list scrolls itself.
	useEffect(() => {
		const body = bodyRef.current;
		if (!body) return;
		const keep = (event: Event) => event.stopPropagation();
		for (const type of ["wheel", "touchmove"]) body.addEventListener(type, keep, { passive: true });
		return () => {
			for (const type of ["wheel", "touchmove"]) body.removeEventListener(type, keep);
		};
	}, []);
	const searching = query.trim().length > 0;
	const rows = listedModels(models, { tab, query, favorites });
	const showNone = none !== undefined && !searching;
	// The highlight moves over the "no model" choice, then the rows.
	const count = rows.length + (showNone ? 1 : 0);
	const chosenIndex = (() => {
		if (!value) return showNone ? 0 : -1;
		const index = rows.findIndex((m) => modelKey(m) === modelKey(value));
		return index < 0 ? -1 : index + (showNone ? 1 : 0);
	})();
	const [rawHighlight, setHighlight] = useState(Math.max(chosenIndex, 0));
	// Unstarring on Favorites shortens the list under the highlight.
	const highlight = Math.min(rawHighlight, Math.max(count - 1, 0));
	// A new tab or search starts at its chosen row, else its first; `chosenIndex` is read, not watched.
	useEffect(() => setHighlight(searching ? 0 : Math.max(chosenIndex, 0)), [tab, query]);
	const current = value ? models.find((m) => modelKey(m) === modelKey(value)) : undefined;
	const levels = thinking && current && current.thinking.length > 0 ? current.thinking : [];
	const level = current ? nextThinking(current, value?.thinking) : undefined;
	const rowModel = (index: number) => rows[index - (showNone ? 1 : 0)];

	const pick = (index: number) => {
		if (showNone && index === 0) return onPick(null, true);
		const model = rowModel(index);
		if (!model) return;
		const ref: ModelRef = { provider: model.provider, modelId: model.modelId };
		if (!thinking || model.thinking.length === 0) return onPick(ref, true);
		onPick({ ...ref, thinking: nextThinking(model, value?.thinking)! }, false);
		setTab(model.provider);
		setQuery("");
		// The levels render with the new value; focus moves to its level.
		requestAnimationFrame(() => levelsRef.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus());
	};
	const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.nativeEvent.isComposing || count === 0) return;
		const moves: Record<string, number> = {
			ArrowDown: (highlight + 1) % count,
			ArrowUp: (highlight - 1 + count) % count,
			Home: 0,
			End: count - 1,
		};
		if (event.key in moves) {
			event.preventDefault();
			setHighlight(moves[event.key]!);
		} else if (isStarKey(event)) {
			event.preventDefault();
			const model = rowModel(highlight);
			if (model) toggle(model);
		} else if (event.key === "Enter") {
			event.preventDefault();
			pick(highlight);
		}
	};
	const optionId = (index: number) => `${id}-option-${index}`;
	const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘Enter" : "Ctrl+Enter";

	return (
		<div className="kb-model-picker__body" ref={bodyRef}>
			{!searching && (
				<div className="kb-model-picker__rail" role="tablist" aria-orientation="vertical" aria-label="Providers">
					<RailTab label="Favorites" selected={tab === FAVORITES} onSelect={() => setTab(FAVORITES)}>
						<span className="kb-provider-mark" aria-hidden>
							<Star className="kb-provider-mark__glyph" strokeWidth={1.75} />
						</span>
					</RailTab>
					{providerTabs(models).map((item) => (
						<RailTab
							key={item.id}
							label={providerSpoken(item.name, item.signIn)}
							tooltip={item.signIn ? `${item.name} · signed in` : item.name}
							selected={tab === item.id}
							onSelect={() => setTab(item.id)}
						>
							<ProviderMark provider={item.id} name={item.name} signIn={item.signIn} />
						</RailTab>
					))}
				</div>
			)}
			<div className="kb-model-picker__main">
				<input
					className="kb-model-picker__search"
					role="combobox"
					aria-label="Search models"
					aria-expanded="true"
					aria-controls={`${id}-list`}
					aria-autocomplete="list"
					aria-activedescendant={count > 0 ? optionId(highlight) : undefined}
					aria-keyshortcuts="Control+Enter Meta+Enter"
					placeholder="Search models"
					value={query}
					onChange={(event) => setQuery(event.target.value)}
					onKeyDown={onKeyDown}
				/>
				<div className="kb-model-picker__list" role="listbox" id={`${id}-list`} aria-label="Models">
					{showNone && (
						<Row
							id={optionId(0)}
							label={none}
							selected={!value}
							highlighted={highlight === 0}
							onHover={() => setHighlight(0)}
							onPick={() => pick(0)}
						/>
					)}
					{rows.map((model, i) => {
						const index = i + (showNone ? 1 : 0);
						const name = model.providerName ?? model.provider;
						const starred = favorites.some((f) => modelKey(f) === modelKey(model));
						return (
							<Row
								key={modelKey(model)}
								id={optionId(index)}
								label={modelLabel(model)}
								price={priceText(model.price)}
								provider={
									searching || tab === FAVORITES
										? { id: model.provider, name, signIn: model.signIn === true }
										: undefined
								}
								selected={value !== null && modelKey(value) === modelKey(model)}
								highlighted={highlight === index}
								onHover={() => setHighlight(index)}
								onPick={() => pick(index)}
								star={{
									on: starred,
									name: `${model.name}, ${providerSpoken(name, model.signIn === true)}`,
									shortcut,
									toggle: () => toggle(model),
								}}
							/>
						);
					})}
					{rows.length === 0 && (
						<p className="kb-model-picker__empty">
							{searching
								? "No models found"
								: tab === FAVORITES
									? "No favorites yet. Star a model to keep it here."
									: "No models here"}
						</p>
					)}
				</div>
			</div>
			{levels.length > 0 && (
				<div className="kb-model-picker__levels" role="radiogroup" aria-label="Thinking" ref={levelsRef}>
					<span className="kb-model-picker__levels-title" aria-hidden>
						Thinking
					</span>
					{levels.map((item) => (
						<button
							key={item}
							type="button"
							role="radio"
							aria-checked={item === level}
							className="kb-model-picker__level"
							onClick={() => onPick({ ...value!, thinking: item }, true)}
						>
							{THINKING_LABELS[item] ?? item}
						</button>
					))}
				</div>
			)}
		</div>
	);
}

/** A rail button: the mark, named for assistive tech, with the name on hover. */
function RailTab({
	label,
	tooltip = label,
	selected,
	onSelect,
	children,
}: {
	label: string;
	tooltip?: string;
	selected: boolean;
	onSelect: () => void;
	children: ReactNode;
}) {
	return (
		<Tooltip content={tooltip} side="right" className="kb-model-picker__tooltip">
			<button type="button" role="tab" aria-selected={selected} className="kb-model-picker__tab" onClick={onSelect}>
				{children}
				<span className="kb-visually-hidden">{label}</span>
			</button>
		</Tooltip>
	);
}

function Row({
	id,
	label,
	price,
	provider,
	selected,
	highlighted,
	onHover,
	onPick,
	star,
}: {
	id: string;
	label: string;
	/** What the model costs, beside its name. */
	price?: { short: string; spoken: string };
	/** Shown where rows from several providers mix: search results and Favorites. */
	provider?: { id: string; name: string; signIn: boolean };
	selected: boolean;
	highlighted: boolean;
	onHover: () => void;
	onPick: () => void;
	star?: { on: boolean; name: string; shortcut: string; toggle: () => void };
}) {
	const ref = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (highlighted) ref.current?.scrollIntoView?.({ block: "nearest" });
	}, [highlighted]);
	return (
		<div className="kb-model-picker__row" role="none">
			<div
				ref={ref}
				id={id}
				role="option"
				aria-selected={selected}
				data-highlighted={highlighted ? "" : undefined}
				className="kb-menu__item kb-model-picker__option"
				onMouseMove={onHover}
				// Keeps focus in the search box.
				onMouseDown={(event) => event.preventDefault()}
				onClick={onPick}
			>
				{provider && <ProviderMark provider={provider.id} name={provider.name} signIn={provider.signIn} />}
				<span className="kb-menu__item-label">{label}</span>
				{provider && <span className="kb-visually-hidden">{providerSpoken(provider.name, provider.signIn)}</span>}
				{price && (
					<span className="kb-menu__item-hint" title={price.spoken}>
						<span aria-hidden>{price.short}</span>
						<span className="kb-visually-hidden">, {price.spoken}</span>
					</span>
				)}
			</div>
			{star && (
				<button
					type="button"
					tabIndex={-1}
					className={cx("kb-model-picker__star", star.on && "kb-model-picker__star--on")}
					aria-label={`${star.on ? "Unstar" : "Star"} ${star.name}`}
					aria-pressed={star.on}
					title={`${star.on ? "Unstar" : "Star"} (${star.shortcut})`}
					onMouseDown={(event) => event.preventDefault()}
					onClick={star.toggle}
				>
					<Star size={12} strokeWidth={2} fill={star.on ? "currentColor" : "none"} aria-hidden />
				</button>
			)}
		</div>
	);
}
