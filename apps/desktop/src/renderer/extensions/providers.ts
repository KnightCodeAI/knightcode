/** Stable built-in IDs and the host-supported replacement surface vocabulary. */
export const STRUCTURAL_BUILTINS = {
	feedback: "builtin.feedback/toasts",
	layout: "builtin.layout/default",
	navigation: "builtin.navigation/default",
	threadList: "builtin.thread-list/default",
	home: "builtin.home/default",
	titleBar: "builtin.title-bar/default",
	composer: "builtin.composer/default",
	threadHeader: "builtin.thread-header/default",
	requests: "builtin.requests/default",
	terminal: "builtin.workspace/terminal",
	code: "builtin.workspace/code",
	diff: "builtin.workspace/diff",
	settings: "builtin.settings/default",
	settingsNav: "builtin.settings/nav",
} as const;
export type ProviderSurface = keyof typeof STRUCTURAL_BUILTINS;
/** Surfaces as Settings and the recovery notice name them. */
export const SURFACE_LABELS: Record<ProviderSurface, string> = {
	feedback: "Feedback",
	layout: "Layout",
	navigation: "Navigation",
	threadList: "Thread list",
	home: "Home",
	titleBar: "Title bar",
	composer: "Composer",
	threadHeader: "Thread header",
	requests: "Requests",
	terminal: "Terminal",
	code: "Code",
	diff: "Diff",
	settings: "Settings",
	settingsNav: "Settings navigation",
};
