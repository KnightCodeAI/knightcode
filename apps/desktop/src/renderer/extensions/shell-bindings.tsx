/** Public structural read models and shared controls, backed by existing host state and services. */
import type {
	experimental_Controls,
	experimental_ShellServices,
	experimental_NavigationState,
	experimental_ThreadListState,
	experimental_PickerServices,
} from "@knightcodeai/cli/desktop";
import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { client } from "../client.ts";
import { SIDEBAR_WIDTH, WINDOW_CHROME } from "../../shared/host-protocol.ts";
import { DESKTOP_KEYBINDINGS, type KeybindingId } from "../../shared/keybindings.ts";
import { IconButton, Kbd } from "../components/button.tsx";
import { showContextMenu } from "../components/context-menu.ts";
import { Switch } from "../components/switch.tsx";
import { Totals } from "../components/changes.tsx";
import { Dialog, ConfirmDialog } from "../components/dialog.tsx";
import { Composer } from "../components/composer.tsx";
import { ProjectPicker } from "../components/composer-pickers.tsx";
import * as menu from "../components/menu.tsx";
import { NavRow } from "../components/nav-row.tsx";
import { HoverCard, Popover, ListCaption, ListRow, ListSeparator } from "../components/popover.tsx";
import { RenameThreadDialog, DeleteThreadDialog, threadActions } from "../components/thread-actions.tsx";
import { Tooltip } from "../components/tooltip.tsx";
import { followDrag } from "../drag.ts";
import { basename, samePath, messageTime, tokens, clockTime, duration } from "../format.ts";
import { bindingLabel, isMac, matches, isControl, isEditable, useBinding, useBindings } from "../keys.ts";
import { sidebarModel, threadSlots, selectRows } from "../sidebar-model.ts";
import {
	archiveThreads,
	checkForUpdates,
	errorText,
	installUpdate,
	openUpdatePage,
	selectProjects,
	selectPreferences,
	selectUnread,
	setFinding,
	setPaletteOpen,
	setSidebarOption,
	setSidebarWidth,
	sidebarOptionsOf,
	swapComposerDrafts,
	toast,
	toggleProject,
	toggleSection,
	useStore,
	type State,
} from "../store.ts";
import { HomeSetup } from "./home-support.tsx";
import { desktopExtensions } from "./runtime.ts";
import { useCommandContext } from "./command-context.ts";
import { composerKey } from "./composer-controller.ts";
import { startupLayout } from "./startup.ts";

const EMPTY: string[] = [];

/** Read only navigation state; unrelated transcript deltas do not become public snapshots. */
export function useNavigation(): experimental_NavigationState {
	const view = useStore((s) => s.view);
	const sidebarOpen = useStore((s) => s.sidebarOpen);
	const history = useStore((s) => s.history);
	return { view, sidebarOpen, canGoBack: history.index > 0, canGoForward: history.index < history.stack.length - 1 };
}

/** Read the list's supported domain data and presentation settings, not arbitrary store selectors. */
export function useThreadList<T = experimental_ThreadListState>(
	// Without a selector T is the whole list, which the default type argument says but cannot prove here.
	select: (list: experimental_ThreadListState) => T = (list) => list as T,
): T {
	return useStore((s) => select(threadListOf(s)));
}

let lastList: experimental_ThreadListState | undefined;
/** One list object for as long as none of its parts change. */
function threadListOf(s: State): experimental_ThreadListState {
	const { organize, sort } = sidebarOptionsOf(s);
	const next: experimental_ThreadListState = {
		threads: s.threads,
		projects: selectProjects(s),
		pins: s.desktop?.pinnedThreads ?? EMPTY,
		unread: selectUnread(s),
		folded: s.desktop?.sidebar.collapsedSections ?? EMPTY,
		organize,
		sort,
		width: s.desktop?.sidebar.width ?? SIDEBAR_WIDTH.default,
	};
	const last = lastList;
	if (
		last &&
		last.threads === next.threads &&
		last.projects === next.projects &&
		last.pins === next.pins &&
		last.unread === next.unread &&
		last.folded === next.folded &&
		last.organize === next.organize &&
		last.sort === next.sort &&
		last.width === next.width
	)
		return last;
	return (lastList = next);
}

/** Choosing another project keeps what is typed: it goes along, and a draft waiting there takes its place. */
function HomeComposer({ cwd, onChange }: { cwd?: string; onChange(cwd: string): void }) {
	const shown = useRef(cwd);
	useLayoutEffect(() => {
		if (shown.current === cwd) return;
		swapComposerDrafts(composerKey({ cwd: shown.current }), composerKey({ cwd }));
		shown.current = cwd;
	}, [cwd]);
	return <Composer project={{ cwd, onChange }} />;
}

export const pickerServices: experimental_PickerServices = {
	experimental_useModels: () => useStore((s) => s.models),
	experimental_useAllowFullAccess: () => useStore((s) => selectPreferences(s).allowFullAccess),
	experimental_useProjects: () => useStore(selectProjects),
};

export const controls: experimental_Controls = {
	experimental_Dialog: Dialog,
	experimental_Switch: Switch,
	experimental_ListCaption: ListCaption,
	experimental_GitTotals: Totals,
	experimental_IconButton: IconButton,
	experimental_Menu: menu.Menu,
	experimental_MenuTrigger: menu.MenuTrigger,
	experimental_MenuContent: menu.MenuContent,
	experimental_MenuItem: menu.MenuItem,
	experimental_MenuSub: menu.MenuSub,
	experimental_MenuSeparator: menu.MenuSeparator,
	experimental_Kbd: Kbd,
	experimental_MenuLabel: menu.MenuLabel,
	experimental_ListRow: ListRow,
	experimental_ListSeparator: ListSeparator,
	experimental_Popover: Popover,
	experimental_MenuRadioGroup: menu.MenuRadioGroup,
	experimental_MenuRadioItem: menu.MenuRadioItem,
	experimental_HoverCard: HoverCard,
	experimental_Tooltip: Tooltip,
	experimental_ConfirmDialog: ConfirmDialog,
	experimental_NavRow: NavRow,
	experimental_RenameThreadDialog: RenameThreadDialog,
	experimental_DeleteThreadDialog: DeleteThreadDialog,
	experimental_HomeComposer: HomeComposer,
	experimental_ProjectPicker: ProjectPicker,
	experimental_HomeSetup: HomeSetup,
};

export const shellServices: experimental_ShellServices = {
	experimental_platform: window.knightcode?.platform ?? "unknown",
	experimental_titleBarHeight: WINDOW_CHROME.titleBarHeight,
	experimental_sidebarWidth: SIDEBAR_WIDTH,
	experimental_tokens: tokens,
	experimental_basename: basename,
	experimental_samePath: samePath,
	experimental_messageTime: messageTime,
	experimental_clockTime: clockTime,
	experimental_duration: duration,
	experimental_isControl: isControl,
	experimental_isEditable: isEditable,
	experimental_useBinding: (id, handler, enabled = true) =>
		useBinding(id as KeybindingId, handler, enabled && Object.hasOwn(DESKTOP_KEYBINDINGS, id)),
	experimental_useBindings: (actions, enabled) =>
		useBindings(
			actions.map((action) => ({
				...action,
				binding:
					action.binding && Object.hasOwn(DESKTOP_KEYBINDINGS, action.binding)
						? (action.binding as KeybindingId)
						: undefined,
			})),
			enabled,
		),
	experimental_isMac: isMac,
	experimental_bindingLabel: (id) => (Object.hasOwn(DESKTOP_KEYBINDINGS, id) ? bindingLabel(id as KeybindingId) : ""),
	experimental_matches: (event, id) => Object.hasOwn(DESKTOP_KEYBINDINGS, id) && matches(event, id as KeybindingId),
	experimental_followDrag: followDrag,
	experimental_showContextMenu: (items) =>
		showContextMenu(
			items.map((item) => {
				const leaf = (entry: { label: string; run(): void; disabled?: boolean; binding?: string } | "-") => {
					if (entry === "-") return entry;
					const { binding, ...rest } = entry;
					// Public binding IDs are resolved against the configured host vocabulary.
					return {
						...rest,
						...(binding && Object.hasOwn(DESKTOP_KEYBINDINGS, binding) ? { binding: binding as KeybindingId } : {}),
					};
				};
				return item !== "-" && "items" in item ? { label: item.label, items: item.items.map(leaf) } : leaf(item);
			}),
		),
	experimental_showInFolder: async (path) => {
		try {
			await client.host("host/shell/showInFolder", { path });
			return true;
		} catch (error) {
			toast(errorText(error), "error");
			return false;
		}
	},
	experimental_profile: async (action) => {
		if (action === "read") return client.host("host/profile/read", {});
		if (action === "signIn") return client.host("host/profile/signIn", {});
		await client.host("host/profile/signOut", {});
		return { signedIn: false };
	},
	experimental_openDocumentation: async () => {
		try {
			await client.host("host/shell/openExternal", { url: "https://knightcode.dev/docs" });
			return true;
		} catch (error) {
			toast(errorText(error), "error");
			return false;
		}
	},
	experimental_checkForUpdates: checkForUpdates,
	experimental_installUpdate: installUpdate,
	experimental_openUpdatePage: openUpdatePage,
	experimental_setPaletteOpen: setPaletteOpen,
	experimental_setFinding: setFinding,
	experimental_toggleSection: toggleSection,
	experimental_toggleProject: toggleProject,
	experimental_setSidebarWidth: setSidebarWidth,
	experimental_setSidebarOption: setSidebarOption,
	experimental_archiveThreads: archiveThreads,
	experimental_threadMenu: threadActions,
	experimental_sidebarModel: sidebarModel,
	experimental_threadSlots: threadSlots,
	experimental_selectRows: selectRows,
	experimental_useHiddenNavigation: () => {
		useSyncExternalStore(desktopExtensions.subscribe, desktopExtensions.getSnapshot);
		const cached = useSyncExternalStore(startupLayout.subscribe, startupLayout.getSnapshot);
		const context = useCommandContext();
		return [
			...new Set([
				...desktopExtensions.hiddenNavigation(context).map((entry) => entry.target),
				...cached.hidden.map((entry) => entry.target),
			]),
		];
	},
	experimental_usePages: () => {
		useSyncExternalStore(desktopExtensions.subscribe, desktopExtensions.getSnapshot);
		const context = useCommandContext();
		return desktopExtensions
			.pages(context)
			.map((entry) => ({ id: entry.id, label: entry.contribution.label, hidden: entry.contribution.hidden }));
	},
};
