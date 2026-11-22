// The desktop link's frames (spec section 14): the desktop app keeps one outbound WebSocket and authenticates with a
// "socket" ticket in its first frame; bots send commands and raw connections down it, and the app answers. Copied from
// the Worker's desktop/link.ts (DesktopFrame, ExecResult, OFFLINE) and user object (LOCAL_OFFLINE).

export const OFFLINE =
	"The owner's computer is offline: the KnightCode desktop app is closed, the computer is asleep, or the owner has not let bots use it.";

/** What a local model request answers when no desktop app is linked. */
export const LOCAL_OFFLINE =
	"Your computer is not reachable: open the KnightCode desktop app on the computer that runs this model, signed in to this account.";

export type DesktopFrame =
	| { kind: "auth"; ticket: string }
	| { kind: "exec"; id: string; botId: string; session: string; command: string }
	| { kind: "exec-result"; id: string; output?: string; exitCode?: number; refused?: boolean; error?: string }
	| { kind: "proxy-open"; id: string; host: string; port: number }
	| { kind: "proxy-data"; id: string; data: string }
	| { kind: "proxy-close"; id: string; reason?: string };

export type ExecResult = { ok: true; output: string; exitCode: number } | { ok: false; error: string };
