// The document a code page runs in (a page whose block is `html`): the bot's HTML with its data, the app's theme and a
// small runtime, behind a policy that allows no network at all. The client loads it into a frame sandboxed to scripts
// only, so the page has an opaque origin, no cookies or storage of the app, and reaches the app only by messages.

/** The theme a page can use, as CSS custom properties. The host passes its own values; these are the fallbacks. */
export const PAGE_THEME_VARS = [
	"--bg",
	"--surface",
	"--surface-2",
	"--text",
	"--text-2",
	"--text-3",
	"--border",
	"--accent",
	"--on-accent",
	"--danger",
	"--success",
	"--warning",
	"--font",
	"--mono",
] as const;

export type PageTheme = Partial<Record<(typeof PAGE_THEME_VARS)[number], string>>;

/** What a page's runtime sends the app. */
export type PageMessage =
	| { kbPage: 1; type: "height"; height: number }
	| { kbPage: 1; type: "link"; url: string }
	| { kbPage: 1; type: "routine"; routineId: string; label?: string }
	| { kbPage: 1; type: "action"; appId: string; tool: string; args: Record<string, unknown>; label?: string };

/** A message from a page's runtime, checked; anything else is ignored. */
export function pageMessage(data: unknown): PageMessage | undefined {
	if (!data || typeof data !== "object" || (data as { kbPage?: unknown }).kbPage !== 1) return undefined;
	const message = data as Record<string, unknown>;
	const label = typeof message.label === "string" ? message.label.slice(0, 120) : undefined;
	switch (message.type) {
		case "height":
			return typeof message.height === "number" && Number.isFinite(message.height)
				? { kbPage: 1, type: "height", height: message.height }
				: undefined;
		case "link":
			return typeof message.url === "string" && /^https?:\/\//i.test(message.url)
				? { kbPage: 1, type: "link", url: message.url }
				: undefined;
		case "routine":
			return typeof message.routineId === "string"
				? { kbPage: 1, type: "routine", routineId: message.routineId, ...(label ? { label } : {}) }
				: undefined;
		case "action":
			return typeof message.appId === "string" &&
				typeof message.tool === "string" &&
				message.args &&
				typeof message.args === "object"
				? {
						kbPage: 1,
						type: "action",
						appId: message.appId,
						tool: message.tool,
						args: message.args as Record<string, unknown>,
						...(label ? { label } : {}),
					}
				: undefined;
	}
	return undefined;
}

/** No network, no forms, no plugins: inline styles and scripts, and images, fonts and media from data. */
export const PAGE_CSP =
	"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; form-action 'none'; base-uri 'none'";

const DARK: Required<PageTheme> = {
	"--bg": "#151515",
	"--surface": "#1f1f1f",
	"--surface-2": "#2a2a2a",
	"--text": "#ececec",
	"--text-2": "#a3a3a3",
	"--text-3": "#737373",
	"--border": "rgba(255,255,255,0.1)",
	"--accent": "#3b82f6",
	"--on-accent": "#ffffff",
	"--danger": "#ef4444",
	"--success": "#22c55e",
	"--warning": "#f59e0b",
	"--font": "system-ui, -apple-system, 'Segoe UI', sans-serif",
	"--mono": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
};

const LIGHT: Required<PageTheme> = {
	...DARK,
	"--bg": "#ffffff",
	"--surface": "#f7f7f7",
	"--surface-2": "#eeeeee",
	"--text": "#171717",
	"--text-2": "#525252",
	"--text-3": "#8a8a8a",
	"--border": "rgba(0,0,0,0.1)",
	"--accent": "#2563eb",
};

const vars = (theme: PageTheme) =>
	Object.entries(theme)
		.filter(
			([name, value]) =>
				(PAGE_THEME_VARS as readonly string[]).includes(name) && typeof value === "string" && !/[;{}<]/.test(value),
		)
		.map(([name, value]) => `${name}:${value}`)
		.join(";");

/** JSON that is safe inside a script element. */
const scriptJson = (value: unknown) =>
	JSON.stringify(value ?? {})
		.replace(/</g, "\\u003c")
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");

const BASE_CSS = `
*,*::before,*::after{box-sizing:border-box}
html{color-scheme:light dark}
body{margin:0;padding:28px 32px 40px;background:var(--bg);color:var(--text);font:14px/1.55 var(--font);-webkit-font-smoothing:antialiased}
h1{font-size:28px;line-height:1.2;margin:0 0 8px;font-weight:650;letter-spacing:-0.01em}
h2{font-size:17px;margin:28px 0 10px;font-weight:600}
h3{font-size:14px;margin:18px 0 8px;font-weight:600}
p{margin:0 0 10px}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
code,pre{font-family:var(--mono);font-size:12.5px}
pre{background:var(--surface);border:1px solid var(--border);border-radius:10px;padding:12px;overflow:auto}
table{width:100%;border-collapse:collapse;font-size:13px}
th{text-align:left;font-weight:500;color:var(--text-2);border-bottom:1px solid var(--border);padding:8px 10px;white-space:nowrap}
td{border-bottom:1px solid var(--border);padding:9px 10px;vertical-align:top}
tr:last-child td{border-bottom:0}
button{font:inherit;font-weight:500;color:var(--on-accent);background:var(--accent);border:0;border-radius:8px;padding:7px 14px;cursor:pointer}
button.secondary{color:var(--text);background:var(--surface-2)}
button:active{transform:scale(.97)}
.card{background:var(--surface);border:1px solid var(--border);border-radius:16px;padding:18px 20px}
.card>h2:first-child,.card>h3:first-child{margin-top:0}
.grid{display:grid;gap:16px;grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr))}
.row{display:flex;gap:12px;align-items:center;flex-wrap:wrap}
.muted{color:var(--text-2)}.faint{color:var(--text-3)}
.num{font-variant-numeric:tabular-nums}
.stat{font-size:30px;font-weight:650;letter-spacing:-0.02em;font-variant-numeric:tabular-nums}
.badge{display:inline-block;font-size:12px;padding:2px 8px;border-radius:999px;background:var(--surface-2);color:var(--text-2)}
.scroll{overflow-x:auto}
`;

/** The runtime: `page.data`, `page.theme`, actions and links through the app, and the content height for previews. */
const RUNTIME = `(function(){
var send=function(m){m.kbPage=1;try{parent.postMessage(m,"*")}catch(e){}};
window.page={data:__DATA__,theme:__THEME__,
runRoutine:function(routineId,label){send({type:"routine",routineId:String(routineId),label:label})},
runAction:function(appId,tool,args,label){send({type:"action",appId:String(appId),tool:String(tool),args:args||{},label:label})},
openLink:function(url){send({type:"link",url:String(url)})}};
document.addEventListener("click",function(e){var a=e.target&&e.target.closest&&e.target.closest("a[href]");if(!a)return;var href=a.getAttribute("href")||"";if(href.charAt(0)==="#")return;e.preventDefault();try{send({type:"link",url:new URL(href,"https://invalid.example/").href})}catch(x){}},true);
var last=-1,queued=0;var measure=function(){queued=0;var h=Math.ceil(Math.max(document.documentElement.scrollHeight,document.body?document.body.scrollHeight:0));if(h!==last){last=h;send({type:"height",height:h})}};
var schedule=function(){if(!queued)queued=requestAnimationFrame(measure)};
addEventListener("load",schedule);addEventListener("resize",schedule);
new MutationObserver(schedule).observe(document.documentElement,{childList:true,subtree:true,attributes:true,characterData:true});
if(window.ResizeObserver)new ResizeObserver(schedule).observe(document.documentElement);
schedule();
})();`;

export interface PageDocumentOptions {
	html: string;
	data?: unknown;
	/** The host's theme values; missing ones fall back to the built-in light or dark set. */
	theme?: PageTheme;
	/** "auto" follows the viewer's system setting (a shared page, outside the app). */
	scheme?: "light" | "dark" | "auto";
	/** A preview: no scrollbars, nothing clickable. */
	preview?: boolean;
}

/** The whole document for a frame's `srcdoc` (or a shared page's response). */
export function pageDocument(options: PageDocumentOptions): string {
	const scheme = options.scheme ?? "dark";
	const auto = scheme === "auto";
	const theme = { ...(scheme === "light" || auto ? LIGHT : DARK), ...options.theme };
	const colors = auto
		? `:root{${vars(theme)}}@media (prefers-color-scheme: dark){:root{${vars(DARK)}}}`
		: `:root{${vars(theme)}}`;
	// A preview sits on its card, so the page's background is the card's.
	const preview = options.preview
		? ":root{--bg:var(--surface)!important}html,body{overflow:hidden!important}body{pointer-events:none}"
		: "";
	const named = auto ? "matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'" : scriptJson(scheme);
	// Functions, so "$&" and the like in the data are not replacement patterns.
	const runtime = RUNTIME.replace("__DATA__", () => scriptJson(options.data)).replace("__THEME__", () => named);
	return `<!doctype html><html lang="en"${auto ? "" : ` data-theme="${scheme}"`}><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PAGE_CSP}"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${colors}${BASE_CSS}${preview}</style><script>${runtime}</script></head><body>${bodyOf(options.html)}</body></html>`;
}

/** A whole document's contents without its document, head and body tags (models often write a full document). */
function bodyOf(html: string): string {
	return html.replace(/<!doctype[^>]*>|<\/?(html|head|body)\b[^>]*>|<meta\b[^>]*>|<title>[\s\S]*?<\/title>/gi, "");
}
