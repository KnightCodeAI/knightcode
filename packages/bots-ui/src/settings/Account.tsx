// Account: who you are (name, email, handle), appearance and time zone, the model new bots start with, sign-in methods
// and passkeys, and your data (export, delete). AI providers have their own page.
import { Copy, KeyRound, Trash2 } from "../icons/index.ts";
import { useEffect, useState } from "react";
import { ModelPicker, useModels } from "../bot/ModelPicker.tsx";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Input } from "../primitives/Input.tsx";
import { Select } from "../primitives/Select.tsx";
import { useToast } from "../primitives/Toast.tsx";
import { useResource, useStore } from "../state/store.ts";
import { getThemePreference, setThemePreference, type ThemePreference } from "../theme.ts";
import { PlanCard } from "../usage/Usage.tsx";
import { formatDay } from "../chat/layout.ts";
import { usePlatform } from "../platform.ts";
import { type Prefs, setPref, usePref } from "../prefs.ts";
import { Toggle } from "../primitives/Toggle.tsx";
import { signOut } from "../shell/signOut.ts";
import { DevicePush } from "./DevicePush.tsx";
import { SettingsCard, SettingsRow, SettingsSection } from "./parts.tsx";

const ZONES = [
	"UTC",
	"America/New_York",
	"America/Chicago",
	"America/Los_Angeles",
	"Europe/London",
	"Europe/Berlin",
	"Asia/Kolkata",
	"Asia/Singapore",
	"Asia/Tokyo",
	"Australia/Sydney",
];

/** The sign-ins an owner can add to their account from here. */
const LINKABLE = ["github", "google"] as const;

/** The account page. */
export function Account() {
	const store = useStore();
	const toast = useToast();
	const { data: account } = useResource("account", (api) => api.getAccount({}));
	const { data: signIn } = useResource("sign-in", (api) => api.listSignInMethods({}));
	const models = useModels();
	const [name, setName] = useState("");
	const [theme, setTheme] = useState<ThemePreference>(getThemePreference);
	const [deleting, setDeleting] = useState(false);
	const web = usePlatform() === "web";
	// A link from below that could not be made comes back here saying why.
	const [linkError] = useState(() => {
		const query = new URLSearchParams(location.search);
		return query.get("link_error") ? query.get("link") : null;
	});
	useEffect(() => setName(account?.name ?? ""), [account?.name]);
	const update = (patch: Parameters<typeof store.api.updateAccount>[0]) =>
		void store.api.updateAccount(patch).then(() => store.reload("account"));
	const zone = account?.timeZone ?? "UTC";
	const zones = ZONES.includes(zone) ? ZONES : [zone, ...ZONES];
	const exportData = async () => {
		const { fileId } = await store.api.exportAccount({});
		const { url } = await store.api.getFile({ id: fileId });
		window.open(url, "_blank", "noopener");
	};
	const addPasskey = async () => {
		const { options } = await store.api.beginPasskey({});
		// The server sends the options as JSON (base64url fields); the browser wants them as bytes, and the credential
		// goes back as its JSON form.
		const parse = (
			globalThis.PublicKeyCredential as
				{ parseCreationOptionsFromJSON?: (json: unknown) => PublicKeyCredentialCreationOptions } | undefined
		)?.parseCreationOptionsFromJSON;
		const publicKey = parse ? parse(options) : (options as PublicKeyCredentialCreationOptions);
		const credential = (await navigator.credentials?.create({ publicKey }).catch(() => null)) as
			(Credential & { toJSON?: () => unknown }) | null;
		if (!credential) return toast({ text: "Passkey not added." });
		await store.api.addPasskey({ name: "This device", response: credential.toJSON?.() ?? credential });
		store.reload("sign-in");
	};
	return (
		<>
			<PlanCard />
			<SettingsSection title="Account">
				<SettingsCard>
					<div className="kb-account-card">
						<span className="kb-account-card__avatar" aria-hidden>
							{(account?.name || account?.email || "?").slice(0, 1).toUpperCase()}
						</span>
						<div className="kb-account-card__body">
							<input
								className="kb-account-card__name"
								aria-label="Your name"
								placeholder="Enter your name"
								value={name}
								onChange={(e) => setName(e.target.value)}
								onBlur={() => name.trim() !== (account?.name ?? "") && update({ name: name.trim() })}
							/>
							<span className="kb-account-card__meta">
								{account?.email}
								{account?.handle && ` · ${account.handle}`}
								{account?.email && (
									<button
										type="button"
										className="kb-hover-actions__button"
										aria-label="Copy email address"
										onClick={() => void navigator.clipboard?.writeText(account.email!)}
									>
										<Copy size={13} />
									</button>
								)}
							</span>
						</div>
						<div className="kb-account-card__actions">
							<Button variant="secondary" onClick={() => void exportData()}>
								Export data
							</Button>
							{web && (
								<Button variant="secondary" onClick={() => void signOut()}>
									Sign Out
								</Button>
							)}
						</div>
					</div>
				</SettingsCard>
			</SettingsSection>
			<SettingsSection title="Appearance">
				<SettingsCard>
					{web && (
						<SettingsRow
							first
							title="Theme"
							control={
								<Select
									label="Theme"
									value={theme}
									onValueChange={(next) => {
										setTheme(next as ThemePreference);
										setThemePreference(next as ThemePreference);
									}}
									options={[
										{ value: "system", label: "System" },
										{ value: "light", label: "Light" },
										{ value: "dark", label: "Dark" },
									]}
								/>
							}
						/>
					)}
					<SettingsRow
						title="Time zone"
						control={
							<Select
								label="Time zone"
								value={zone}
								options={zones.map((z) => ({ value: z, label: z.replace(/_/g, " ") }))}
								onValueChange={(timeZone) => update({ timeZone })}
							/>
						}
					/>
					<SettingsRow
						title="Model for new bots"
						hint="Set from the first provider you connect. Change it any time."
						control={
							models.length > 0 ? (
								<ModelPicker
									label="Model for new bots"
									value={account?.defaultModel ?? null}
									onChange={(picked) => picked && update({ defaultModel: picked })}
								/>
							) : undefined
						}
					/>
				</SettingsCard>
			</SettingsSection>
			<SettingsSection title="Chat">
				<SettingsCard>
					<PrefRow
						name="sendWithEnter"
						title="Send with Enter"
						hint="Off: Enter starts a new line and Ctrl+Enter sends."
					/>
					<PrefRow
						name="streamReplies"
						title="Stream replies"
						hint="Show a reply as it is written. Off: it appears when it is finished."
					/>
					<PrefRow
						name="confirmLinks"
						title="Ask before opening links"
						hint="Show where a link to another site goes before it opens."
					/>
				</SettingsCard>
			</SettingsSection>
			<SettingsSection title="Sign-in">
				<SettingsCard>
					{(signIn?.methods ?? []).map((method) => (
						<SettingsRow
							key={method.kind + method.label}
							title={method.label}
							hint={method.kind === "email" ? "One-time email code" : undefined}
						/>
					))}
					{/* GitHub or Google not linked yet: linked here, the account opens with it whatever its email. */}
					{web &&
						signIn &&
						LINKABLE.filter((kind) => !signIn.methods.some((method) => method.kind === kind)).map((kind) => (
							<SettingsRow
								key={`link-${kind}`}
								title={kind === "github" ? "GitHub" : "Google"}
								hint={linkError === kind ? "That sign-in already opens another account." : "Not linked"}
								control={
									<form method="post" action={`/auth/${kind}/link?next=${encodeURIComponent("/settings/account")}`}>
										<Button variant="subtle" size="sm" type="submit">
											Link
										</Button>
									</form>
								}
							/>
						))}
					{(signIn?.passkeys ?? []).map((passkey) => (
						<SettingsRow
							key={passkey.id}
							title={
								<span className="kb-set-inline">
									<KeyRound size={14} /> {passkey.name}
								</span>
							}
							hint={`Added ${formatDay(passkey.createdAt)}${passkey.lastUsedAt ? ` · last used ${formatDay(passkey.lastUsedAt)}` : ""}`}
							control={
								<button
									type="button"
									className="kb-hover-actions__button"
									aria-label={`Remove ${passkey.name}`}
									onClick={() => void store.api.deletePasskey({ id: passkey.id }).then(() => store.reload("sign-in"))}
								>
									<Trash2 size={14} />
								</button>
							}
						/>
					))}
					<SettingsRow
						title="Passkeys"
						hint="Sign in, and confirm spending, with your device."
						control={
							<Button variant="subtle" size="sm" onClick={() => void addPasskey()}>
								Add a passkey
							</Button>
						}
					/>
				</SettingsCard>
			</SettingsSection>
			<DevicePush />
			<SettingsSection title="Your data">
				<SettingsCard>
					<SettingsRow
						title="Export everything"
						hint="Your bots, chats, memory, pages and files, as one archive."
						control={
							<Button variant="subtle" size="sm" onClick={() => void exportData()}>
								Export
							</Button>
						}
					/>
					<SettingsRow
						title="Delete account"
						hint="Deletes your bots, their computer and everything they made. This cannot be undone."
						control={
							<Button variant="subtle" size="sm" onClick={() => setDeleting(true)}>
								Delete
							</Button>
						}
					/>
				</SettingsCard>
			</SettingsSection>
			{deleting && account?.handle && <DeleteAccount handle={account.handle} onClose={() => setDeleting(false)} />}
		</>
	);
}

/** Typing the handle confirms deletion (every account has one; not every account has an email). */
function DeleteAccount({ handle, onClose }: { handle: string; onClose: () => void }) {
	const store = useStore();
	const [confirm, setConfirm] = useState("");
	const [problem, setProblem] = useState<string>();
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Delete your account?"
			width={440}
			footer={
				<>
					<Button variant="secondary" onClick={onClose}>
						Cancel
					</Button>
					<Button
						variant="primary"
						disabled={confirm !== handle}
						onClick={() =>
							void store.api
								.deleteAccount({ confirm })
								// A full load: the session is gone, so the app starts again at sign-in.
								.then(() => location.assign("/"))
								.catch((cause: unknown) =>
									setProblem(cause instanceof Error ? cause.message : "Could not delete the account. Try again."),
								)
						}
					>
						Delete everything
					</Button>
				</>
			}
		>
			<div className="kb-dialog__body kb-settings">
				<p className="kb-dialog__text">
					Type your handle, {handle}, to confirm. Your bots, their computer, chats, memory, pages and files are deleted.
				</p>
				<Input aria-label="Confirm handle" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
				{problem && <p className="kb-create__error">{problem}</p>}
			</div>
		</Dialog>
	);
}

/** One of this browser's preferences as a switch. */
function PrefRow({ name, title, hint }: { name: keyof Prefs; title: string; hint: string }) {
	const value = usePref(name);
	return (
		<SettingsRow
			title={title}
			hint={hint}
			control={<Toggle label={title} checked={value} onCheckedChange={(next) => setPref(name, next)} />}
		/>
	);
}
