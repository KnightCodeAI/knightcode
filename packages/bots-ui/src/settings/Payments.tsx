// Payments: link a Link wallet once; each purchase then needs a spending approval confirmed with your passkey, and
// per-bot limits (per purchase, per month) refuse anything above them. Available where Stripe offers it.
import type { SpendLimit } from "@knightcode/bots-protocol";
import { useEffect, useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { Input } from "../primitives/Input.tsx";
import { useBots, useResource, useStore } from "../state/store.ts";
import { Finance } from "./Finance.tsx";
import { NotLoaded, SettingsCard, SettingsRow, SettingsSection } from "./parts.tsx";

/** A dollar amount as typed: digits, and at most two decimals. Empty is no limit set. */
const AMOUNT = /^(\d+(\.\d{0,2})?)?$/;

export function Payments() {
	const store = useStore();
	const { data, error, reload } = useResource("payments", (api) => api.getPayments({}));
	const { data: bots } = useBots();
	const [limits, setLimits] = useState<SpendLimit[]>([]);
	useEffect(() => setLimits(data?.limits ?? []), [data]);
	// What each field shows, as typed: converting on every keystroke would drop a trailing "." mid-entry.
	const [typed, setTyped] = useState<Record<string, string>>({});
	const [saving, setSaving] = useState<"saving" | "saved" | "failed">();
	const invalid = Object.values(typed).some((text) => !AMOUNT.test(text.trim()));
	const edited = Object.keys(typed).length > 0;
	const type = (key: string, text: string) => {
		setTyped((t) => ({ ...t, [key]: text }));
		setSaving(undefined);
	};
	if (!data) return <NotLoaded error={error} onRetry={reload} />;
	const limitFor = (botId: string) => limits.find((l) => l.botId === botId) ?? { botId, perPurchase: 0, perMonth: 0 };
	const set = (botId: string, patch: Partial<SpendLimit>) =>
		setLimits((list) => [...list.filter((l) => l.botId !== botId), { ...limitFor(botId), ...patch }]);
	return (
		<>
			{!data.available ? (
				<SettingsSection>
					<p className="kb-set-section__hint">Bot payments are not available in your country yet.</p>
				</SettingsSection>
			) : (
				<>
					<SettingsSection title="Link wallet">
						<SettingsCard>
							<SettingsRow
								title={data.linked ? "Linked" : "Not linked"}
								hint="Bots get a single-use card for one approved merchant and amount. KnightCode never stores card numbers."
								control={
									<Button
										variant="subtle"
										size="sm"
										onClick={() => void store.api.linkWallet({}).then((r) => window.open(r.url, "_blank", "noopener"))}
									>
										{data.linked ? "Relink" : "Link wallet"}
									</Button>
								}
							/>
						</SettingsCard>
					</SettingsSection>
					<SettingsSection
						title="Limits per bot"
						hint="Purchases above a limit are refused without asking, and a bot with no limits set cannot buy anything. Every purchase still needs your passkey."
					>
						<SettingsCard>
							{/* Column names stay visible once the fields hold numbers (their placeholders do not). */}
							<div className="kb-set-row kb-limits__head" aria-hidden>
								<span>Bot</span>
								<div className="kb-limits">
									<span>
										<span className="kb-limits__long">Per purchase, $</span>
										<span className="kb-limits__short">Purchase, $</span>
									</span>
									<span>
										<span className="kb-limits__long">Per month, $</span>
										<span className="kb-limits__short">Month, $</span>
									</span>
								</div>
							</div>
							{(bots?.bots ?? [])
								.filter((b) => !b.archived)
								.map((bot) => (
									<SettingsRow
										key={bot.id}
										title={bot.name}
										control={
											<div className="kb-limits">
												<Input
													aria-label={`${bot.name} per purchase`}
													placeholder="None"
													inputMode="decimal"
													readOnly={saving === "saving"}
													value={typed[`${bot.id}:purchase`] ?? (limitFor(bot.id).perPurchase || "")}
													aria-invalid={!AMOUNT.test((typed[`${bot.id}:purchase`] ?? "").trim()) || undefined}
													onChange={(e) => {
														type(`${bot.id}:purchase`, e.target.value);
														set(bot.id, { perPurchase: Number(e.target.value) || 0 });
													}}
												/>
												<Input
													aria-label={`${bot.name} per month`}
													placeholder="None"
													inputMode="decimal"
													readOnly={saving === "saving"}
													value={typed[`${bot.id}:month`] ?? (limitFor(bot.id).perMonth || "")}
													aria-invalid={!AMOUNT.test((typed[`${bot.id}:month`] ?? "").trim()) || undefined}
													onChange={(e) => {
														type(`${bot.id}:month`, e.target.value);
														set(bot.id, { perMonth: Number(e.target.value) || 0 });
													}}
												/>
											</div>
										}
									/>
								))}
							{/* In view while the list scrolls: what the edits are waiting on, and Save. */}
							<div className="kb-set-pad kb-set-end kb-limits__save">
								{invalid && (
									<span className="kb-set-row__hint kb-set-error" role="alert">
										Use a dollar amount, like 25 or 12.50.
									</span>
								)}
								{!invalid && edited && saving === undefined && (
									<span className="kb-set-row__hint">Unsaved changes</span>
								)}
								{saving === "saved" && (
									<span className="kb-set-row__hint" role="status">
										Limits saved.
									</span>
								)}
								{saving === "failed" && (
									<span className="kb-set-row__hint kb-set-error" role="alert">
										Could not save the limits. Your changes are still here; try again.
									</span>
								)}
								<Button
									variant="primary"
									size="sm"
									disabled={saving === "saving" || invalid || !edited}
									onClick={() => {
										setSaving("saving");
										void store.api.setSpendLimits({ limits }).then(
											() => {
												// The fields show what was stored from here on, not the text as typed.
												setTyped({});
												setSaving("saved");
												store.reload("payments");
											},
											() => setSaving("failed"),
										);
									}}
								>
									{saving === "saving" ? "Saving…" : "Save limits"}
								</Button>
							</div>
						</SettingsCard>
					</SettingsSection>
				</>
			)}
			<Finance />
		</>
	);
}
