// The message box: Enter sends (or steers a running reply), Shift+Enter breaks the line, Stop ends a run. Typing "@"
// lists what can be mentioned, "/" lists skills, and files attach from the "+" menu or by dropping them.
import { onShareSent, takeDraftFor } from "../shell/share.ts";
import { getPrefs } from "../prefs.ts";
import { ArrowUp, FileText, History, Paperclip, Plus, Square, X } from "../icons/index.ts";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Menu, MenuItem } from "../primitives/Menu.tsx";

/** Something the "@" or "/" list offers. */
export interface Suggestion {
	id: string;
	label: string;
	detail?: string;
	kind: string;
	icon?: ReactNode;
	/** What replaces the typed "@query" or "/query". */
	insert: string;
}

export interface Draft {
	files: File[];
	replyTo?: { id: string; text: string };
	quote?: string;
}

export interface ComposerProps {
	placeholder: string;
	running: boolean;
	onSend: (text: string, draft: Draft) => void;
	onStop: () => void;
	mentions: Suggestion[];
	skills: Suggestion[];
	/** Set from outside (Reply, Quote): merged into the draft. */
	/** A reply, quote or text to put in the box (replacing what is there), set again with a new nonce to repeat it. */
	context?: { replyTo?: { id: string; text: string }; quote?: string; text?: string; nonce: number };
	/** Opens Teach a task on the bot's computer; a group chat has none. */
	onTeach?: () => void;
	/** Called on every keystroke in the message box. */
	onType?: () => void;
	/** Shown just above the message box (what the bot is doing while a page is open). */
	above?: ReactNode;
	/** The bot this composer writes to: text shared from another app for it lands in the message box. */
	shareFor?: string;
	/** The "Your messages" button beside Send (ChatHistory): whether the stack is open and how to toggle it. */
	history?: { open: boolean; count: number; onToggle: () => void };
	/** The bot takes no messages now (it is paused; `above` says so): Send keeps the draft and sends nothing. */
	blocked?: boolean;
	/** Shown before the buttons beside Send: the bot's model, when the owner turned that on. */
	model?: ReactNode;
	/** First things to ask, while the chat is empty: the empty box offers them in turn, and Tab takes the one shown. */
	suggestions?: readonly string[];
}

/** How long the empty box shows each suggestion. */
const SUGGESTION_MS = 4000;

type Trigger = { char: "@" | "/"; start: number; query: string };

/** The composer at the foot of a chat. */
export function Composer({
	placeholder,
	running,
	onSend,
	onStop,
	mentions,
	skills,
	context,
	onTeach,
	onType,
	above,
	shareFor,
	history,
	blocked,
	model,
	suggestions,
}: ComposerProps) {
	const [text, setText] = useState(() => takeDraftFor(shareFor) ?? "");
	// Shared while this chat was already open: added to what is typed, not sent.
	useEffect(
		() =>
			onShareSent(() => {
				const shared = takeDraftFor(shareFor);
				if (shared !== undefined) setText((current) => (current ? `${current}\n${shared}` : shared));
			}),
		[shareFor],
	);
	const [files, setFiles] = useState<File[]>([]);
	const [replyTo, setReplyTo] = useState<Draft["replyTo"]>();
	const [quote, setQuote] = useState<string>();
	const [caret, setCaret] = useState(0);
	const [selected, setSelected] = useState(0);
	const [dismissed, setDismissed] = useState<number | undefined>();
	// A long paste waiting for the choice between text in the message and an attached file.
	const [bigPaste, setBigPaste] = useState<{ text: string; start: number; end: number }>();
	const field = useRef<HTMLTextAreaElement>(null);
	const fileInput = useRef<HTMLInputElement>(null);
	const form = useRef<HTMLFormElement>(null);
	const surface = useRef<HTMLDivElement>(null);
	const frame = useRef<HTMLDivElement>(null);
	const body = useRef<HTMLDivElement>(null);
	const trailing = useRef<HTMLDivElement>(null);

	// The box eases to its content's height rather than jumping a line at a time: the frame holds a pixel height (a
	// transition cannot run between two automatic heights) that follows the content as it is measured.
	useLayoutEffect(() => {
		const outer = frame.current;
		const inner = body.current;
		if (!outer || !inner) return;
		const observer = new ResizeObserver(() => {
			outer.style.height = `${inner.offsetHeight}px`;
		});
		observer.observe(inner);
		return () => observer.disconnect();
	}, []);

	// The text stays clear of the buttons beside Send, however many there are and however long the model's name.
	useLayoutEffect(() => {
		const outer = form.current;
		const end = trailing.current;
		if (!outer || !end) return;
		const observer = new ResizeObserver(() => {
			outer.style.setProperty("--kb-composer-end", `${end.offsetWidth + 16}px`);
		});
		observer.observe(end);
		return () => observer.disconnect();
	}, []);

	useEffect(() => {
		if (!context) return;
		if (context.replyTo) setReplyTo(context.replyTo);
		if (context.quote) setQuote(context.quote);
		if (context.text !== undefined) {
			setText(context.text);
			setCaret(context.text.length);
		}
		field.current?.focus();
		if (context.text !== undefined) {
			const end = context.text.length;
			requestAnimationFrame(() => field.current?.setSelectionRange(end, end));
		}
	}, [context]);

	// The suggestion the empty box shows, moving on every few seconds (not with reduced motion).
	const [suggested, setSuggested] = useState(0);
	const offered = !text && !replyTo && suggestions?.length ? suggestions[suggested % suggestions.length] : undefined;
	useEffect(() => {
		if (!suggestions?.length || text) return;
		if (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches) return;
		const timer = window.setInterval(() => setSuggested((index) => index + 1), SUGGESTION_MS);
		return () => window.clearInterval(timer);
	}, [suggestions, text]);

	const trigger = useMemo(() => findTrigger(text, caret), [text, caret]);
	const open = trigger && trigger.start !== dismissed ? trigger : undefined;
	const options = useMemo(() => {
		if (!open) return [];
		const pool = open.char === "@" ? mentions : skills;
		const needle = open.query.toLowerCase();
		return pool.filter((s) => s.label.toLowerCase().includes(needle)).slice(0, 8);
	}, [open, mentions, skills]);
	useEffect(() => setSelected(0), [open?.char, open?.query]);

	const pick = (option: Suggestion) => {
		if (!open) return;
		const before = text.slice(0, open.start);
		const after = text.slice(caret).replace(/^\s/, "");
		const position = before.length + option.insert.length + 1;
		setText(`${before}${option.insert} ${after}`);
		setCaret(position);
		requestAnimationFrame(() => {
			field.current?.focus();
			field.current?.setSelectionRange(position, position);
		});
	};
	const send = () => {
		const trimmed = text.trim();
		if ((!trimmed && files.length === 0) || blocked) return;
		onSend(trimmed, { files, replyTo, quote });
		setText("");
		setFiles([]);
		setReplyTo(undefined);
		setQuote(undefined);
	};
	const addFiles = (list: FileList | null) => {
		if (!list) return;
		// FileList is live: the input resets before React may run the state updater.
		const added = Array.from(list);
		setFiles((current) => [...current, ...added]);
	};
	const listName = open?.char === "@" ? "Mentions" : "Skills";

	// The list lives in the top layer, above everything, anchored to the composer's top-left corner on whole pixels.
	const listOpen = open !== undefined;
	useLayoutEffect(() => {
		const element = surface.current;
		const anchor = form.current;
		if (!listOpen || !element || !anchor) return;
		const place = () => {
			const rect = anchor.getBoundingClientRect();
			element.style.left = `${Math.round(rect.left + 28)}px`;
			element.style.bottom = `${window.innerHeight - Math.round(rect.top + 7)}px`;
		};
		place();
		if (!element.matches(":popover-open")) element.showPopover?.();
		window.addEventListener("resize", place);
		return () => window.removeEventListener("resize", place);
	}, [listOpen]);

	return (
		<div className="kb-composer-dock" data-ref="composer-dock">
			{above}
			<form
				ref={form}
				className={`kb-composer${replyTo ? " kb-composer--replying" : ""}`}
				data-ref="composer"
				onSubmit={(event) => {
					event.preventDefault();
					send();
				}}
				onDragOver={(event) => event.preventDefault()}
				onDrop={(event) => {
					event.preventDefault();
					addFiles(event.dataTransfer.files);
				}}
			>
				{open && (
					<div ref={surface} className="kb-floating kb-suggest" popover="manual">
						<ul className="kb-suggest__list" role="listbox" aria-label={listName} data-ref="popover">
							{options.length === 0 && (
								<li className="kb-suggest__empty">{open.char === "@" ? "Nothing to mention" : "No skills yet"}</li>
							)}
							{options.map((option, i) => (
								<li key={option.id} role="presentation">
									<button
										type="button"
										role="option"
										aria-selected={i === selected}
										className="kb-suggest__item"
										data-ref={i === 0 ? "popover-item" : undefined}
										onMouseEnter={() => setSelected(i)}
										onMouseDown={(event) => event.preventDefault()}
										onClick={() => pick(option)}
									>
										<span className="kb-suggest__icon">{option.icon}</span>
										<span className="kb-suggest__text">
											<span>{option.label}</span>
											{option.detail && <span className="kb-suggest__detail">{option.detail}</span>}
										</span>
										<span className="kb-suggest__kind">{option.kind}</span>
									</button>
								</li>
							))}
						</ul>
					</div>
				)}
				<div ref={frame} className="kb-composer__frame">
					<div ref={body} className="kb-composer__body">
						{bigPaste && (
							<div className="kb-composer__context" role="group" aria-label="Long paste">
								<span className="kb-chip">
									<FileText size={12} />
									<span className="kb-chip__label">Pasted {bigPaste.text.length.toLocaleString()} characters</span>
								</span>
								<button
									type="button"
									className="kb-chip"
									onClick={() => {
										setFiles((current) => [
											...current,
											new File([bigPaste.text], `pasted-${current.length + 1}.txt`, { type: "text/plain" }),
										]);
										setBigPaste(undefined);
										field.current?.focus();
									}}
								>
									<span className="kb-chip__label">Attach as a file</span>
								</button>
								<button
									type="button"
									className="kb-chip"
									onClick={() => {
										const next = `${text.slice(0, bigPaste.start)}${bigPaste.text}${text.slice(bigPaste.end)}`;
										const position = bigPaste.start + bigPaste.text.length;
										setText(next);
										setCaret(position);
										setBigPaste(undefined);
										requestAnimationFrame(() => {
											field.current?.focus();
											field.current?.setSelectionRange(position, position);
										});
									}}
								>
									<span className="kb-chip__label">Paste as text</span>
								</button>
							</div>
						)}
						{(replyTo || quote || files.length > 0) && (
							<div className="kb-composer__context">
								{replyTo && <ReplyPill reply={replyTo} onCancel={() => setReplyTo(undefined)} />}
								{quote && <Chip label={`“${quote}”`} onRemove={() => setQuote(undefined)} />}
								{files.map((file, i) => (
									<Chip
										key={`${file.name}-${i}`}
										testId="attachment"
										icon={<FileText size={12} />}
										label={file.name}
										onRemove={() => setFiles((current) => current.filter((_, j) => j !== i))}
									/>
								))}
							</div>
						)}
						<div className="kb-composer__pad">
							<textarea
								ref={field}
								className="kb-composer__field"
								data-ref="prompt-field"
								aria-label="Message"
								aria-autocomplete="list"
								aria-expanded={Boolean(open)}
								placeholder={replyTo ? "Reply…" : offered ? `Try “${offered}”  ·  Tab` : placeholder}
								rows={1}
								value={text}
								onChange={(event) => {
									setText(event.target.value);
									setCaret(event.target.selectionStart);
									setDismissed(undefined);
									onType?.();
								}}
								onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
								onPaste={(event) => {
									if (event.clipboardData.files.length > 0) {
										event.preventDefault();
										addFiles(event.clipboardData.files);
										return;
									}
									const pasted = event.clipboardData.getData("text/plain");
									if (pasted.length <= LARGE_PASTE) return;
									event.preventDefault();
									const target = event.currentTarget;
									setBigPaste({ text: pasted, start: target.selectionStart, end: target.selectionEnd });
								}}
								onKeyDown={(event) => {
									if (open && options.length > 0) {
										if (event.key === "ArrowDown" || event.key === "ArrowUp") {
											event.preventDefault();
											const step = event.key === "ArrowDown" ? 1 : -1;
											setSelected((i) => (i + step + options.length) % options.length);
											return;
										}
										if (event.key === "Enter" || event.key === "Tab") {
											event.preventDefault();
											pick(options[selected]!);
											return;
										}
									}
									// Tab in the empty box takes the suggestion it shows.
									if (offered && event.key === "Tab" && !event.shiftKey) {
										event.preventDefault();
										setText(offered);
										setCaret(offered.length);
										onType?.();
										return;
									}
									if (open && event.key === "Escape") {
										event.preventDefault();
										setDismissed(open.start);
										return;
									}
									// Enter sends unless the person chose otherwise; Ctrl/Cmd+Enter always does.
									const chord = event.ctrlKey || event.metaKey;
									if (
										event.key === "Enter" &&
										!event.nativeEvent.isComposing &&
										(chord || (getPrefs().sendWithEnter && !event.shiftKey))
									) {
										event.preventDefault();
										send();
									}
								}}
							/>
						</div>
					</div>
				</div>
				<div className="kb-composer__leading">
					<Menu
						label="Composer actions"
						side="top"
						trigger={
							<button
								type="button"
								className="kb-composer-button"
								aria-label="Composer actions"
								data-ref="composer-actions"
							>
								{/* Drawn over the whole button and inset by the viewBox (the ink of an 18px icon), so the icon and the circle
								    share one box and the browser rounds them to pixels together; a smaller box rounds on its own and drifts. */}
								<Plus size={28} viewBox="-6.667 -6.667 37.333 37.333" strokeWidth={1.75} />
							</button>
						}
					>
						<MenuItem icon={<Paperclip size={14} />} onSelect={() => fileInput.current?.click()}>
							Attach files
						</MenuItem>
						{onTeach && (
							<MenuItem icon={<RecordMark />} onSelect={onTeach}>
								Teach a task
							</MenuItem>
						)}
					</Menu>
					<input
						ref={fileInput}
						type="file"
						multiple
						hidden
						onChange={(event) => {
							addFiles(event.target.files);
							event.target.value = "";
						}}
					/>
				</div>
				<div ref={trailing} className="kb-composer__trailing">
					{model && <span className="kb-composer__model">{model}</span>}
					{history && (
						<button
							type="button"
							className="kb-composer-button kb-composer-button--history"
							aria-label={history.open ? "Close your messages" : "Your messages"}
							aria-expanded={history.open}
							title={history.open ? "Close your messages" : "Your messages"}
							data-ref="history-toggle"
							disabled={history.count === 0}
							onClick={history.onToggle}
						>
							<span className="kb-composer-button__swap" data-open={history.open || undefined}>
								<History size={14} strokeWidth={2} />
								<X size={16} strokeWidth={2} />
							</span>
						</button>
					)}
					{running ? (
						<button
							type="button"
							className="kb-composer-button kb-composer-button--primary"
							aria-label="Stop"
							onClick={onStop}
						>
							<Square size={14} fill="currentColor" strokeWidth={0} />
						</button>
					) : (
						<button
							type="submit"
							className="kb-composer-button kb-composer-button--primary"
							aria-label="Send"
							disabled={!text.trim() && files.length === 0}
							data-ref="voice-chat"
						>
							{/* As the plus: the ink of a 16px icon over the whole button, set 0.5px low because the arrowhead's weight at
							    the top makes a geometrically centred arrow read high (0 reads high, 1px low). */}
							<ArrowUp size={28} viewBox="-9 -9.75 42 42" strokeWidth={2} />
						</button>
					)}
				</div>
			</form>
		</div>
	);
}

/** The "@query" or "/query" the caret sits at the end of, if any: each at the start of the message or after a space. */
export function findTrigger(text: string, caret: number): Trigger | undefined {
	const before = text.slice(0, caret);
	const mention = /(^|\s)@([^\s@]*)$/.exec(before);
	if (mention) return { char: "@", start: before.length - mention[2]!.length - 1, query: mention[2]! };
	const skill = /(^|\s)\/([^\s/]*)$/.exec(before);
	if (skill) return { char: "/", start: before.length - skill[2]!.length - 1, query: skill[2]! };
	return undefined;
}

/** Pastes longer than this ask whether to go in as text or as an attached file. */
export const LARGE_PASTE = 4_000;

function Chip({
	label,
	icon,
	onRemove,
	testId,
}: {
	label: string;
	icon?: ReactNode;
	onRemove: () => void;
	testId?: string;
}) {
	return (
		<span className="kb-chip" data-testid={testId}>
			{icon}
			<span className="kb-chip__label">{label}</span>
			<button type="button" className="kb-chip__remove" aria-label={`Remove ${label}`} onClick={onRemove}>
				<X size={12} />
			</button>
		</span>
	);
}

/** The message being answered, as a bordered strip above the field; clicking it scrolls to that message. */
function ReplyPill({ reply, onCancel }: { reply: { id: string; text: string }; onCancel: () => void }) {
	return (
		<div className="kb-reply-pill" data-ref="reply-pill">
			<button
				type="button"
				className="kb-reply-pill__quote"
				aria-label="Jump to replied message"
				onClick={() =>
					document.querySelector(`[data-entry="${CSS.escape(reply.id)}"]`)?.scrollIntoView({ block: "center" })
				}
			>
				<span className="kb-reply-pill__label">{reply.text}</span>
			</button>
			<button type="button" className="kb-reply-pill__cancel" aria-label="Cancel reply" onClick={onCancel}>
				<X size={12} strokeWidth={1.75} />
			</button>
		</div>
	);
}

/** Teach a task's mark: a record button, a solid dot in a ring. */
export function RecordMark() {
	return (
		<svg width={14} height={14} viewBox="0 0 14 14" className="kb-record-icon" aria-hidden>
			<circle cx={7} cy={7} r={5.75} fill="none" stroke="currentColor" strokeWidth={1.5} />
			<circle cx={7} cy={7} r={3.5} fill="currentColor" />
		</svg>
	);
}
