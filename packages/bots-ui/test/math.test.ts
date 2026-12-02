// Math in replies: display and inline formulas in the forms models write, dollar amounts left as text, code left alone,
// and KaTeX's output for a formula, which refuses links and raw HTML.
import katex from "katex";
import type { Token } from "marked";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { lexMath, type MathToken, walkMath } from "../src/chat/rich/math.ts";
import { Markdown } from "../src/chat/rich/Markdown.tsx";
import { renderTex } from "../src/chat/rich/MathTex.tsx";

const maths = (text: string) => {
	const found: Pick<MathToken, "tex" | "display">[] = [];
	walkMath(lexMath(text, { gfm: true, breaks: false }), (token: Token) => {
		if (token.type === "math") found.push({ tex: (token as MathToken).tex, display: (token as MathToken).display });
	});
	return found;
};

describe("math", () => {
	it("finds display formulas on their own lines and inline ones in a sentence", () => {
		expect(
			maths(String.raw`The area:

$$
A = \pi r^2
$$

and \[ e^{i\pi} + 1 = 0 \]`),
		).toEqual([
			{ tex: String.raw`A = \pi r^2`, display: true },
			{ tex: String.raw`e^{i\pi} + 1 = 0`, display: true },
		]);
		expect(maths(String.raw`Euler wrote $e^{i\pi}+1=0$ and \(x^2\) here.`)).toEqual([
			{ tex: String.raw`e^{i\pi}+1=0`, display: false },
			{ tex: "x^2", display: false },
		]);
	});

	it("leaves dollar amounts, escaped dollars and code as they are", () => {
		expect(maths("It costs $5 and $10 a month.")).toEqual([]);
		expect(maths("A $ 5 and 10 $ gap is not math either.")).toEqual([]);
		expect(maths("Pay $20, then $30.")).toEqual([]);
		expect(maths(String.raw`Use ${"`"}$x$${"`"} and \$y\$ literally.`)).toEqual([]);
		expect(maths("```\n$$ not math $$\n```")).toEqual([]);
	});

	it("draws a formula, and refuses links, raw HTML and what does not parse", () => {
		expect(renderTex(katex, "x^2", false)).toContain("katex");
		expect(renderTex(katex, String.raw`\href{javascript:alert(1)}{x}`, false) ?? "").not.toContain("href=");
		expect(renderTex(katex, String.raw`\htmlId{a}{x}`, false) ?? "").not.toContain('id="a"');
		expect(renderTex(katex, String.raw`\frac{1}{`, false)).toBeUndefined();
	});

	it("shows a formula's source until KaTeX has loaded", () => {
		const html = renderToStaticMarkup(createElement(Markdown, { text: "Area is $\\pi r^2$." }));
		expect(html).toContain('<code class="kb-math--source">$\\pi r^2$</code>');
	});
});
