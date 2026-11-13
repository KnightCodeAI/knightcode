// The account's security log: sign-ins, credentials added, used and removed, apps and servers connected, approval
// rules changed, sign-ins handed to coding runs, data exported. One line each, never a secret's value; the newest
// 2,000 are kept. The owner reads it under Activity.
import type { SecurityEvent } from "@knightcode/bots-protocol";

const KEEP = 2_000;

export function createAuditTable(sql: SqlStorage): void {
	sql.exec("CREATE TABLE IF NOT EXISTS security_events (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, bot_id TEXT)");
}

export function recordSecurityEvent(sql: SqlStorage, event: { kind: SecurityEvent["kind"]; text: string; botId?: string }): void {
	sql.exec("INSERT INTO security_events (at, kind, text, bot_id) VALUES (?, ?, ?, ?)", Date.now(), event.kind, event.text.slice(0, 300), event.botId ?? null);
	sql.exec("DELETE FROM security_events WHERE id <= (SELECT MAX(id) FROM security_events) - ?", KEEP);
}

export function listSecurityEvents(sql: SqlStorage, limit = 200): SecurityEvent[] {
	return sql
		.exec<{ id: number; at: number; kind: SecurityEvent["kind"]; text: string; bot_id: string | null }>(
			"SELECT id, at, kind, text, bot_id FROM security_events ORDER BY id DESC LIMIT ?",
			Math.min(Math.max(1, Math.floor(limit)), 500),
		)
		.toArray()
		.map((row) => ({ id: String(row.id), at: row.at, kind: row.kind, text: row.text, ...(row.bot_id ? { botId: row.bot_id } : {}) }));
}
