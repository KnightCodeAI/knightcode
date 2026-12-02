// A formula drawn by KaTeX, loaded the first time a reply has math (its styles come with the app's: components.css).
// KaTeX runs untrusted: no \href, \url, \html* or \includegraphics, and size and macro limits, so a reply can
// neither run code nor stall the page. Until KaTeX loads, and when the formula does not parse, the source shows.
import { useEffect, useState } from "react";

/** KaTeX itself (the module's default export). */
type KatexModule = typeof import("katex").default;
let loading: Promise<KatexModule> | undefined;
let loaded: KatexModule | undefined;

function loadKatex(): Promise<KatexModule> {
	loading ??= import("katex").then((module) => {
		loaded = module.default;
		return loaded;
	});
	return loading;
}

/** KaTeX's HTML for `tex`, or undefined when it does not parse. */
export function renderTex(katex: KatexModule, tex: string, display: boolean): string | undefined {
	try {
		return katex.renderToString(tex, {
			displayMode: display,
			throwOnError: true,
			trust: false,
			strict: "ignore",
			maxSize: 20,
			maxExpand: 500,
			output: "htmlAndMathml",
		});
	} catch {
		return undefined;
	}
}

export function MathTex({ tex, display }: { tex: string; display: boolean }) {
	const [html, setHtml] = useState(() => (loaded ? renderTex(loaded, tex, display) : undefined));
	const [failed, setFailed] = useState(false);
	useEffect(() => {
		let live = true;
		void loadKatex().then((katex) => {
			if (!live) return;
			const out = renderTex(katex, tex, display);
			setHtml(out);
			setFailed(out === undefined);
		});
		return () => {
			live = false;
		};
	}, [tex, display]);
	if (html)
		return display ? (
			<div className="kb-math kb-math--display" dangerouslySetInnerHTML={{ __html: html }} />
		) : (
			<span className="kb-math" dangerouslySetInnerHTML={{ __html: html }} />
		);
	const source = display ? `$$${tex}$$` : `$${tex}$`;
	return display ? (
		<pre className="kb-math kb-math--source" title={failed ? "This formula could not be drawn." : undefined}>
			<code>{source}</code>
		</pre>
	) : (
		<code className="kb-math--source" title={failed ? "This formula could not be drawn." : undefined}>
			{source}
		</code>
	);
}
