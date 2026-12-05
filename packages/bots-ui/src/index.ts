// Public entry point of @knightcode/bots-ui. Load "@knightcode/bots-ui/styles.css" once alongside it.
export { BotsApp, type BotsAppProps } from "./app.tsx";
export type { DesktopHost } from "./platform.ts";
export {
	AVATAR_STATES,
	type AvatarState,
	BotAvatarView,
	type BotAvatarViewProps,
	STATE_GROUPS,
} from "./avatar/BotAvatarView.tsx";
export {
	type CitationSource,
	InlineCitation,
	PlanCard,
	ReasoningSteps,
	type TaskItem,
	TaskList,
} from "./chat/agent/AgentBlocks.tsx";
export { Badge } from "./primitives/Badge.tsx";
export { Checkbox } from "./primitives/Checkbox.tsx";
export { type ComboOption, Combobox, MultiSelect } from "./primitives/Combobox.tsx";
export {
	Alert,
	type BadgeState,
	Empty,
	Progress,
	SkeletonReveal,
	Spinner,
	StatusBadge,
	TextSwap,
} from "./primitives/Feedback.tsx";
export { FilterChips } from "./primitives/FilterChips.tsx";
export { RadioGroup } from "./primitives/RadioGroup.tsx";
export { Slider } from "./primitives/Slider.tsx";
export { ToggleGroup } from "./primitives/ToggleGroup.tsx";
export { Button } from "./primitives/Button.tsx";
export { Card } from "./primitives/Card.tsx";
export { Dialog } from "./primitives/Dialog.tsx";
export { IconButton } from "./primitives/IconButton.tsx";
export { Input, Textarea } from "./primitives/Input.tsx";
export { Menu, MenuItem, MenuSeparator } from "./primitives/Menu.tsx";
export { Popover } from "./primitives/Popover.tsx";
export { Select } from "./primitives/Select.tsx";
export { Skeleton } from "./primitives/Skeleton.tsx";
export { Tabs } from "./primitives/Tabs.tsx";
export { ToastProvider, useToast } from "./primitives/Toast.tsx";
export { Toggle } from "./primitives/Toggle.tsx";
export { Tooltip } from "./primitives/Tooltip.tsx";
export { currentTheme, useResolvedTheme } from "./theme.ts";
export * as tokens from "./tokens/tokens.ts";
export {
	adoptAddress,
	currentHref,
	formatRoute,
	navigate,
	parseRoute,
	type Route,
	useRoute,
	viewParam,
} from "./shell/routes.ts";
export { type BotsClient, useBot, useBots, useConversation, useResource, useStore } from "./state/store.ts";
export { TEMPLATE_AREAS, TEMPLATES } from "./bot/templates-data.ts";
