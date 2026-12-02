// Markdown to React elements. Uses marked's lexer only: raw HTML in the source is shown as text, and the only HTML
// injected is what KaTeX draws for a formula (see MathTex.tsx).
import { type Token, type Tokens, lexer } from "marked";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { parseAnswerCard } from "@knightcode/bots-protocol";
import { Check, Copy } from "../../icons/index.ts";
import { AnswerCard } from "./AnswerCard.tsx";
import { Chart, parseChartSpec } from "./Chart.tsx";
import { tableCsv, tableMarkdown } from "./copy-text.ts";
import { lexMath, type MathToken, mayHoldMath } from "./math.ts";
import { MathTex } from "./MathTex.tsx";
import { Mermaid } from "./Mermaid.tsx";

export interface MarkdownProps {
	text: string;
	className?: string;
	/** Every line break is kept (what a person typed), not only Markdown's two-space ones. */
	breaks?: boolean;
}

/** Renders `text` as prose. */
export function Markdown({ text, className, breaks = false }: MarkdownProps) {
	const tokens = useMemo(
		() => (mayHoldMath(text) ? lexMath(text, { gfm: true, breaks }) : lexer(text, { gfm: true, breaks })),
		[text, breaks],
	);
	return (
		<div className={className} data-ref="message-prose">
			{blocks(tokens)}
		</div>
	);
}

function blocks(tokens: Token[]): ReactNode[] {
	return tokens.map((token, i) => block(token, i)).filter((node) => node !== null);
}

function block(token: Token, key: number): ReactNode {
	switch (token.type) {
		case "paragraph":
			return (
				<p key={key} data-ref="message-paragraph">
					{inline((token as Tokens.Paragraph).tokens)}
				</p>
			);
		case "heading": {
			const heading = token as Tokens.Heading;
			const Tag = `h${Math.min(6, Math.max(1, heading.depth))}` as "h1";
			return <Tag key={key}>{inline(heading.tokens)}</Tag>;
		}
		case "list": {
			const list = token as Tokens.List;
			const items = list.items.map((item, i) => (
				<li key={i} data-ref="message-list-item">
					{item.task && <input type="checkbox" checked={Boolean(item.checked)} disabled readOnly />}
					{item.tokens.length === 1 && item.tokens[0]?.type === "text"
						? inline((item.tokens[0] as Tokens.Text).tokens ?? [item.tokens[0]])
						: blocks(item.tokens)}
				</li>
			));
			return list.ordered ? (
				<ol key={key} data-ref="message-list" start={typeof list.start === "number" ? list.start : undefined}>
					{items}
				</ol>
			) : (
				<ul key={key} data-ref="message-list">
					{items}
				</ul>
			);
		}
		case "blockquote":
			return <blockquote key={key}>{blocks((token as Tokens.Blockquote).tokens)}</blockquote>;
		case "code": {
			const code = token as Tokens.Code;
			const lang = code.lang?.trim().toLowerCase();
			if (lang === "mermaid") return <Mermaid key={key} source={code.text} />;
			const spec = lang === "chart" ? parseChartSpec(code.text) : undefined;
			if (spec) return <Chart key={key} spec={spec} />;
			const card = lang === "card" ? parseAnswerCard(code.text) : undefined;
			if (card) return <AnswerCard key={key} card={card} />;
			return <CodeBlock key={key} text={code.text} lang={code.lang?.trim().split(/\s/)[0]} />;
		}
		case "table":
			return <TableBlock key={key} table={token as Tokens.Table} />;
		case "hr":
			return <hr key={key} />;
		case "math":
			return <MathTex key={key} tex={(token as MathToken).tex} display={(token as MathToken).display} />;
		case "space":
			return null;
		case "text": {
			const text = token as Tokens.Text;
			return <p key={key}>{text.tokens ? inline(text.tokens) : text.text}</p>;
		}
		default:
			// html and anything unknown: its source, as text.
			return <p key={key}>{"raw" in token ? token.raw : ""}</p>;
	}
}

/** A copy button that says Copied for a moment after it copies. */
function CopyButton({ label, done = "Copied", text }: { label: string; done?: string; text: () => string }) {
	const [copied, setCopied] = useState(false);
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	useEffect(() => () => clearTimeout(timer.current), []);
	return (
		<button
			type="button"
			className="kb-copy"
			data-copied={copied ? "" : undefined}
			onClick={() =>
				void navigator.clipboard?.writeText(text()).then(() => {
					setCopied(true);
					clearTimeout(timer.current);
					timer.current = setTimeout(() => setCopied(false), 1500);
				})
			}
		>
			{copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
			<span aria-live="polite">{copied ? done : label}</span>
		</button>
	);
}

/** A code block, with its language and a Copy button. */
function CodeBlock({ text, lang }: { text: string; lang: string | undefined }) {
	return (
		<div className="kb-codeblock" data-ref="message-code">
			<div className="kb-codeblock__bar">
				{lang && <span className="kb-codeblock__lang">{lang}</span>}
				<CopyButton label="Copy" text={() => text} />
			</div>
			<pre>
				<code>{text}</code>
			</pre>
		</div>
	);
}

/** A table that scrolls sideways when wide, and copies as Markdown or CSV. */
function TableBlock({ table }: { table: Tokens.Table }) {
	return (
		<div className="kb-table" data-ref="message-table">
			<div className="kb-table__scroll">
				<table>
					<thead>
						<tr>
							{table.header.map((cell, i) => (
								<th key={i} style={table.align[i] ? { textAlign: table.align[i] } : undefined}>
									{inline(cell.tokens)}
								</th>
							))}
						</tr>
					</thead>
					<tbody>
						{table.rows.map((row, r) => (
							<tr key={r}>
								{row.map((cell, i) => (
									<td key={i} style={table.align[i] ? { textAlign: table.align[i] } : undefined}>
										{inline(cell.tokens)}
									</td>
								))}
							</tr>
						))}
					</tbody>
				</table>
			</div>
			<div className="kb-table__bar">
				<CopyButton label="Copy as Markdown" done="Copied as Markdown" text={() => tableMarkdown(table)} />
				<CopyButton label="Copy as CSV" done="Copied as CSV" text={() => tableCsv(table)} />
			</div>
		</div>
	);
}

function inline(tokens: Token[] | undefined): ReactNode[] {
	return (tokens ?? []).map((token, key) => {
		switch (token.type) {
			case "strong":
				return <strong key={key}>{inline((token as Tokens.Strong).tokens)}</strong>;
			case "em":
				return <em key={key}>{inline((token as Tokens.Em).tokens)}</em>;
			case "del":
				return <del key={key}>{inline((token as Tokens.Del).tokens)}</del>;
			case "codespan":
				return <code key={key}>{decode((token as Tokens.Codespan).text)}</code>;
			case "br":
				return <br key={key} />;
			case "link": {
				const link = token as Tokens.Link;
				const host = namedLinkHost(link.href, link.text);
				return safeHref(link.href) ? (
					<a
						key={key}
						href={link.href}
						target="_blank"
						rel="noreferrer noopener"
						className={host ? "kb-link kb-link--named" : "kb-link"}
					>
						{host && <SiteIcon host={host} />}
						{host ? <span className="kb-link__text">{inline(link.tokens)}</span> : inline(link.tokens)}
					</a>
				) : (
					<span key={key}>{inline(link.tokens)}</span>
				);
			}
			case "text": {
				const text = token as Tokens.Text;
				return text.tokens ? <span key={key}>{inline(text.tokens)}</span> : decode(text.text);
			}
			case "escape":
				return (token as Tokens.Escape).text;
			case "math":
				return <MathTex key={key} tex={(token as MathToken).tex} display={(token as MathToken).display} />;
			default:
				return "raw" in token ? token.raw : "";
		}
	});
}

/** A link named in words (not its own URL) to a web page: its host, for the site's icon. */
export function namedLinkHost(href: string, text: string): string | undefined {
	const bare = (value: string) =>
		value
			.trim()
			.replace(/^https?:\/\//i, "")
			.replace(/\/$/, "")
			.toLowerCase();
	if (!/^https?:/i.test(href.trim()) || bare(href) === bare(text)) return undefined;
	try {
		return new URL(href).hostname;
	} catch {
		return undefined;
	}
}

/** The site's icon, fetched by the server; nothing when it has none. */
function SiteIcon({ host }: { host: string }) {
	const [failed, setFailed] = useState(false);
	if (failed) return null;
	return (
		<span className="kb-link__icon" aria-hidden="true">
			<img
				src={`/api/favicon/${encodeURIComponent(host)}`}
				alt=""
				width={14}
				height={14}
				onError={() => setFailed(true)}
			/>
		</span>
	);
}

/** Only web and mail links open; `javascript:` and data URLs never do. */
export function safeHref(href: string): boolean {
	return /^(https?:|mailto:)/i.test(href.trim());
}

// marked escapes these in text tokens; React escapes again, so undo marked's pass.
const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };
function decode(text: string): string {
	return text.replace(/&(amp|lt|gt|quot|#39);/g, (entity) => ENTITIES[entity] ?? entity);
}
