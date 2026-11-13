// Markdown files bundled as text (wrangler's Text rule).
declare module "*.md" {
	const text: string;
	export default text;
}

// Font files bundled as bytes (wrangler's Data rule), for chart pictures.
declare module "*.woff2" {
	const data: ArrayBuffer;
	export default data;
}

// A compiled WebAssembly module (wrangler's own rule for .wasm).
declare module "*.wasm" {
	const module: WebAssembly.Module;
	export default module;
}
