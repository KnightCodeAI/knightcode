// The KnightCode Bots app: one store and socket, the three-column shell, and the screen the URL names.
import { type ApiClient, type CatchUp as CatchUpData, type WebSocketLike } from "@knightcode/bots-protocol";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BotSettings } from "./bot/BotSettings.tsx";
import { MemoryViewer } from "./bot/MemoryViewer.tsx";
import { ClearChat } from "./bot/ClearChat.tsx";
import { LinkGuard } from "./shell/LinkGuard.tsx";
import { SharePicker } from "./shell/SharePicker.tsx";
import { takeShareFromLocation } from "./shell/share.ts";
import { CreateBot } from "./bot/CreateBot.tsx";
import { ChatView } from "./chat/ChatView.tsx";
import { Catalog } from "./connectors/Catalog.tsx";
import { GroupChat } from "./groups/GroupChat.tsx";
import { GroupPane } from "./groups/GroupPane.tsx";
import { CreateGroup } from "./groups/CreateGroup.tsx";
import { awayFor, CatchUp, isAway, markActive } from "./inbox/CatchUp.tsx";
import { Inbox } from "./inbox/Inbox.tsx";
import {
	Checklist,
	ONBOARDING_SKIPPED,
	type OnboardingItem,
	onboardingSkipped,
	openItems,
} from "./onboarding/Checklist.tsx";
import { PagesLibrary } from "./pages/Library.tsx";
import { PageView } from "./pages/PageView.tsx";
import { SettingsDialog } from "./settings/SettingsDialog.tsx";
import { SkillsLibrary } from "./skills/Library.tsx";
import { RoutineCalendar } from "./routines/RoutineCalendar.tsx";
import { BoardPage } from "./board/BoardPage.tsx";
import { Button } from "./primitives/Button.tsx";
import { trackScrollHover } from "./primitives/scrollbars.ts";
import { ToastProvider } from "./primitives/Toast.tsx";
import { applyThemePreference } from "./theme.ts";
import { CommandK, useCommandKShortcut } from "./shell/CommandK.tsx";
import { InfoPane } from "./shell/InfoPane.tsx";
import { RoutineEditor } from "./routines/RoutineEditor.tsx";
import { type DesktopHost, DesktopHostContext, PlatformContext } from "./platform.ts";
import { MobileNav, useIsPhone } from "./shell/MobileNav.tsx";
import { formatRoute, navigate, type Route, routeInMemory, useQueryParam, useRoute } from "./shell/routes.ts";
import { Sidebar, sidebarBotOrder } from "./shell/Sidebar.tsx";
import { ThreadSocket } from "./state/socket.ts";
import { BotsStore, StoreContext, useBots, useResource } from "./state/store.ts";

export interface BotsAppProps {
	api: ApiClient;
	connect: () => WebSocketLike;
	platform: "web" | "desktop";
	/** Shown at the start of the sidebar's header: the desktop app's product switcher. */
	sidebarHeader?: ReactNode;
	/** The desktop app's own settings ("Let bots use this computer"). */
	desktop?: DesktopHost;
}

/** The whole UI. The host provides the API, a socket factory and which platform it runs on. */
export function BotsApp({ api, connect, platform, sidebarHeader, desktop }: BotsAppProps) {
	// Before the first render reads a route.
	useState(() => platform === "desktop" && routeInMemory());
	const store = useMemo(
		() =>
			new BotsStore(api, new ThreadSocket(connect, async () => (await api.issueTicket({ scope: "socket" })).ticket)),
		[api, connect],
	);
	// React runs this twice in development (setup, cleanup, setup), so setup reopens what cleanup closed.
	useEffect(() => {
		store.socket.reopen();
		return () => store.socket.close();
	}, [store]);
	useEffect(() => trackScrollHover(), []);
	// Programmatic focus restoration can match :focus-visible after a mouse click, especially on a fresh page.
	// Track input on the document so chat controls and portalled menus share the same fallback-ring policy.
	useEffect(() => {
		const root = document.documentElement;
		const pointer = () => {
			root.dataset.kbInput = "pointer";
		};
		const keyboard = (event: KeyboardEvent) => {
			if (!event.metaKey && !event.altKey && !event.ctrlKey) root.dataset.kbInput = "keyboard";
		};
		document.addEventListener("pointerdown", pointer, true);
		document.addEventListener("keydown", keyboard, true);
		return () => {
			document.removeEventListener("pointerdown", pointer, true);
			document.removeEventListener("keydown", keyboard, true);
			delete root.dataset.kbInput;
		};
	}, []);
	// The desktop app sets the theme on the page itself.
	useEffect(() => {
		if (platform === "web") applyThemePreference();
	}, [platform]);
	return (
		<PlatformContext.Provider value={platform}>
			<DesktopHostContext.Provider value={desktop}>
				<StoreContext.Provider value={store}>
					<ToastProvider>
						<div className="kb-app" data-platform={platform} style={{ height: "100%" }}>
							<Shell sidebarHeader={sidebarHeader} />
						</div>
					</ToastProvider>
				</StoreContext.Provider>
			</DesktopHostContext.Provider>
		</PlatformContext.Provider>
	);
}

/** Dialog routes keep the last chat underneath them. */
function Shell({ sidebarHeader }: { sidebarHeader?: ReactNode }) {
	// Before the route is read: something shared from another app is taken off the address.
	const [shared, setShared] = useState(takeShareFromLocation);
	const route = useRoute();
	const { data } = useBots();
	// The installed app's icon carries how many bots wait for the person, else how many messages are unread.
	const waiting = (data?.bots ?? []).filter((b) => !b.archived && b.needsYou).length;
	const unread = (data?.bots ?? []).filter((b) => !b.archived).reduce((sum, b) => sum + b.unread, 0);
	useEffect(() => {
		const badge = navigator as Navigator & {
			setAppBadge?: (count?: number) => Promise<void>;
			clearAppBadge?: () => Promise<void>;
		};
		const count = waiting || unread;
		void (count > 0 ? badge.setAppBadge?.(count) : badge.clearAppBadge?.())?.catch(() => undefined);
	}, [waiting, unread]);
	const [paletteOpen, setPaletteOpen] = useState(false);
	const openPalette = useCallback(() => setPaletteOpen(true), []);
	useCommandKShortcut(openPalette);
	const lastBot = useRef<string | undefined>(undefined);
	if (route.name === "bot") lastBot.current = route.botId;

	const firstBot = data?.bots.find((b) => !b.archived);
	// Ctrl+Tab and Ctrl+Shift+Tab step through the bots (the desktop app; browsers keep those keys for their own
	// tabs, so Alt+Down and Alt+Up do the same everywhere).
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			const tab = event.ctrlKey && event.key === "Tab";
			const arrow =
				event.altKey && !event.ctrlKey && !event.metaKey && (event.key === "ArrowDown" || event.key === "ArrowUp");
			if (!tab && !arrow) return;
			// The next one down the sidebar, as the person sees it.
			const bots = sidebarBotOrder(
				(data?.bots ?? []).filter((b) => !b.archived),
				data?.sections ?? [],
				data?.pins ?? [],
			);
			if (bots.length < 2) return;
			const back = tab ? event.shiftKey : event.key === "ArrowUp";
			const at = bots.findIndex((b) => b.id === lastBot.current);
			const next = bots[(at + (back ? -1 : 1) + bots.length) % bots.length]!;
			event.preventDefault();
			navigate({ name: "bot", botId: next.id, pane: "closed" });
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [data?.bots, data?.sections, data?.pins]);
	const catchUp = useCatchUp(route.name === "home");
	const onboarding = useOnboarding(route.name === "home" && catchUp === null);
	const toChat = useCallback(
		(replace = false) =>
			firstBot && navigate({ name: "bot", botId: lastBot.current ?? firstBot.id, pane: "closed" }, { replace }),
		[firstBot],
	);
	useEffect(() => {
		if (route.name === "home" && catchUp === null && onboarding === null) toChat(true);
	}, [route.name, catchUp, onboarding, toChat]);
	useEffect(() => {
		const active = () => markActive();
		active();
		window.addEventListener("pointerdown", active);
		window.addEventListener("keydown", active);
		return () => {
			window.removeEventListener("pointerdown", active);
			window.removeEventListener("keydown", active);
		};
	}, []);

	const view = mainView(route, catchUp, onboarding);
	// Dialogs and main views keep the last bot behind them, with its pane closed, as the pane is closed by default.
	const botId =
		route.name === "bot" ? route.botId : isOverlay(route) || view ? (lastBot.current ?? firstBot?.id) : undefined;
	const bot = data?.bots.find((b) => b.id === botId);
	const group = route.name === "group" ? data?.groups.find((g) => g.id === route.groupId) : undefined;
	// The pages list spans every bot, so no one bot's pane sits beside it; an open page shows its bot's library.
	const pane = route.name === "bot" ? route.pane : route.name === "page" ? "library" : "closed";
	// On a phone the chat comes first: only a bot's own pane routes (?pane=details or a tab) open the pane.
	const phone = useIsPhone();
	const shownPane = phone && route.name !== "bot" ? "closed" : pane;
	const groupPane = route.name === "group" ? (route.pane ?? "closed") : "closed";
	const [navOpen, setNavOpen] = useState(false);
	const path = formatRoute(route);
	useEffect(() => setNavOpen(false), [path]);
	const edit = useQueryParam("edit");
	const avatar = useQueryParam("avatar");
	const editing = edit !== null || avatar !== null;
	const clearing = useQueryParam("clear") !== null;
	const backToChat = () =>
		botId ? navigate({ name: "bot", botId, pane: route.name === "bot" ? route.pane : "closed" }) : navigate("/");

	return (
		<>
			<div className="kb-shell" data-ref="shell" data-nav-open={phone && navOpen ? "" : undefined}>
				<Sidebar route={route} onSearch={openPalette} header={sidebarHeader} />
				<main className="kb-chat" data-ref="chat">
					{phone && <MobileNav open={navOpen} onOpenChange={setNavOpen} />}
					{route.name === "group" ? (
						group ? (
							<GroupChat group={group} paneOpen={groupPane !== "closed"} />
						) : route.groupId === "new" ? (
							<CreateGroup onClose={() => toChat()} />
						) : (
							<MainView route={route} loading={!data} />
						)
					) : view ? (
						<MainContent view={view} catchUp={catchUp} onboarding={onboarding} onDone={() => toChat()} />
					) : bot && route.name !== "home" ? (
						<ChatView bot={bot} paneOpen={shownPane !== "closed"} />
					) : (
						<MainView route={route} loading={!data} />
					)}
				</main>
				{group ? (
					<GroupPane key={group.id} group={group} view={groupPane} />
				) : (
					bot && <InfoPane bot={bot} view={shownPane} />
				)}
			</div>
			<CommandK open={paletteOpen} onOpenChange={setPaletteOpen} />
			<LinkGuard />
			{shared && (
				<SharePicker
					text={shared}
					bots={(data?.bots ?? []).filter((b) => !b.archived)}
					onClose={() => setShared(undefined)}
				/>
			)}
			{route.name === "new" && <CreateBot tab={route.tab} onClose={backToChat} />}
			{route.name === "connectors" && <Catalog appId={route.appId} onClose={backToChat} />}
			{route.name === "skills" && <SkillsLibrary onClose={backToChat} />}
			{route.name === "routines" && <RoutineCalendar onClose={backToChat} />}
			{route.name === "board" && <BoardPage onClose={backToChat} />}
			{/* One element for both routes: moving between them must not remount (and re-animate) the dialog. */}
			{(route.name === "settings" || route.name === "activity") && (
				<SettingsDialog view={route.name === "activity" ? "activity" : route.section} onClose={backToChat} />
			)}
			{route.name === "bot" && clearing && bot && (
				<ClearChat bot={bot} onClose={() => navigate({ name: "bot", botId: bot.id, pane: route.pane })} />
			)}
			{/* A routine and the bot's memory open in a sheet over the chat; the pane shows their tab underneath. */}
			{route.name === "bot" &&
				bot &&
				(route.pane === "routine-new" || (route.pane === "routines" && route.routineId)) && (
					<RoutineEditor
						bot={bot}
						routineId={route.pane === "routine-new" ? undefined : route.routineId}
						onClose={() => navigate({ name: "bot", botId: bot.id, pane: "details" })}
					/>
				)}
			{route.name === "bot" && bot && route.pane === "memory" && (
				<MemoryViewer bot={bot} onClose={() => navigate({ name: "bot", botId: bot.id, pane: "library" })} />
			)}
			{route.name === "bot" && route.pane === "settings" && editing && bot && (
				<BotSettings bot={bot} onClose={() => navigate({ name: "bot", botId: bot.id, pane: "settings" })} />
			)}
		</>
	);
}

type MainViewKind =
	| { kind: "inbox" }
	| { kind: "pages" }
	| { kind: "page"; pageId: string }
	| { kind: "catch-up" }
	| { kind: "onboarding" };

/** The views that take the chat column: the inbox, pages, and the catch-up on return. */
function mainView(
	route: Route,
	catchUp: CatchUpData | null | undefined,
	onboarding: OnboardingItem[] | null | undefined,
): MainViewKind | undefined {
	if (route.name === "inbox") return { kind: "inbox" };
	if (route.name === "pages") return { kind: "pages" };
	if (route.name === "page") return { kind: "page", pageId: route.pageId };
	if (route.name === "home" && catchUp) return { kind: "catch-up" };
	if (route.name === "home" && onboarding) return { kind: "onboarding" };
	return undefined;
}

function MainContent({
	view,
	catchUp,
	onboarding,
	onDone,
}: {
	view: MainViewKind;
	catchUp: CatchUpData | null | undefined;
	onboarding: OnboardingItem[] | null | undefined;
	onDone: () => void;
}) {
	if (view.kind === "inbox") return <Inbox />;
	if (view.kind === "pages") return <PagesLibrary />;
	if (view.kind === "page") return <PageView pageId={view.pageId} />;
	if (view.kind === "onboarding") return onboarding ? <Checklist items={onboarding} onSkip={onDone} /> : null;
	return catchUp ? <CatchUp catchUp={catchUp} onDone={onDone} /> : null;
}

/** On the home screen, the onboarding items still to do (unless skipped; ?onboarding=1 shows them anyway); null when none. */
function useOnboarding(home: boolean): OnboardingItem[] | null | undefined {
	const forced = useQueryParam("onboarding") !== null;
	// Skip with no bot yet stays on home, which must stop showing the list: the skip is state, not only storage.
	const [skipped, setSkipped] = useState(onboardingSkipped);
	useEffect(() => {
		const skip = () => setSkipped(true);
		window.addEventListener(ONBOARDING_SKIPPED, skip);
		return () => window.removeEventListener(ONBOARDING_SKIPPED, skip);
	}, []);
	const wanted = home && (forced || !skipped);
	const { data } = useResource(wanted ? "onboarding" : null, (api) => api.getOnboarding({}));
	if (!home) return undefined;
	if (!wanted) return null;
	if (data === undefined) return undefined;
	const open = openItems(data.items);
	return open.length > 0 ? open : null;
}

/** On the home screen after a long absence, the catch-up if something happened; null when there is none to show. */
function useCatchUp(home: boolean): CatchUpData | null | undefined {
	const away = useQueryParam("away");
	const [gap] = useState(() => awayFor(away));
	const { data } = useResource(home && isAway(away ? awayFor(away) : gap) ? "catch-up" : null, (api) =>
		api.getCatchUp({}),
	);
	if (!home) return undefined;
	if (!isAway(away ? awayFor(away) : gap)) return null;
	return data === undefined ? undefined : data.catchUp;
}

function isOverlay(route: Route): boolean {
	return (
		route.name === "new" ||
		route.name === "connectors" ||
		route.name === "skills" ||
		route.name === "routines" ||
		route.name === "board" ||
		route.name === "settings" ||
		route.name === "activity"
	);
}

function MainView({ route, loading }: { route: Route; loading: boolean }) {
	if (loading) return null;
	if (route.name === "not-found" || route.name === "bot" || route.name === "group")
		return (
			<div className="kb-view">
				<div className="kb-view__inner kb-view__inner--narrow">
					<h1 className="kb-view__title">Nothing here</h1>
					<p className="kb-view__lead">This page does not exist, or the bot was deleted.</p>
					<div>
						<Button variant="primary" onClick={() => navigate("/")}>
							Back to your bots
						</Button>
					</div>
				</div>
			</div>
		);
	return null;
}
