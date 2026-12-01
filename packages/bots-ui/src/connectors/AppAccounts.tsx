// A connected app's accounts: the main one bots use, and others beside it (a personal Gmail next to the work one),
// each with a name bots use to pick it ("my personal Gmail"). Add one, rename any, remove an extra one.
import type { AppAccount, CatalogEntry } from "@knightcode/bots-protocol";
import { useEffect, useState } from "react";
import { Plus } from "../icons/index.ts";
import { Badge } from "../primitives/Badge.tsx";
import { Button } from "../primitives/Button.tsx";
import { Confirm } from "../primitives/Confirm.tsx";
import { Input } from "../primitives/Input.tsx";
import { useResource, useStore } from "../state/store.ts";
import { signInWindow } from "./sign-in-window.ts";

/** The Accounts section of `entry`'s page. */
export function AppAccounts({ entry, onChange }: { entry: CatalogEntry; onChange: () => void }) {
	const store = useStore();
	const key = `app-accounts:${entry.id}`;
	const { data } = useResource(key, (api) => api.listAppAccounts({ appId: entry.id }));
	const [adding, setAdding] = useState(false);
	const [renaming, setRenaming] = useState<AppAccount>();
	const [removing, setRemoving] = useState<AppAccount>();
	const accounts = data?.accounts ?? [];
	const reload = () => {
		store.reload(key);
		onChange();
	};
	// An account signing in finishes in another window: coming back to this one shows it connected.
	const pending = accounts.some((account) => account.status === "pending");
	useEffect(() => {
		if (!pending) return;
		const onFocus = () => store.reload(key);
		window.addEventListener("focus", onFocus);
		return () => window.removeEventListener("focus", onFocus);
	});
	if (accounts.length === 0) return null;
	return (
		<section className="kb-settings__field" data-ref="app-accounts">
			<div className="kb-settings__label">Accounts</div>
			<p className="kb-settings__hint">
				{accounts.length > 1
					? `Bots use ${accounts.find((account) => account.main)?.label} unless you name another, as in "my ${accounts.find((account) => !account.main)?.label.toLowerCase()} ${entry.name}".`
					: `Add another ${entry.name} account, such as a personal one beside work. Bots use it when you name it.`}
			</p>
			<ul className="kb-knowledge__list">
				{accounts.map((account) =>
					renaming?.id === account.id ? (
						<li key={account.id} className="kb-knowledge__item">
							<NameForm
								label="Account name"
								initial={account.label}
								submit="Save"
								onCancel={() => setRenaming(undefined)}
								onSubmit={async (label) => {
									await store.api.renameAppAccount({ appId: entry.id, id: account.id, label });
									setRenaming(undefined);
									reload();
								}}
							/>
						</li>
					) : (
						<li key={account.id} className="kb-knowledge__item kb-app-account">
							<span className="kb-knowledge__name">{account.label}</span>
							{account.main && <Badge>Default</Badge>}
							{account.status !== "connected" && (
								<Badge tone="accent">{account.status === "pending" ? "Signing in" : "Needs a new sign-in"}</Badge>
							)}
							<span className="kb-app-account__actions">
								<button type="button" className="kb-pill" onClick={() => setRenaming(account)}>
									Rename
								</button>
								{!account.main && (
									<button
										type="button"
										className="kb-pill"
										aria-label={`Remove ${account.label}`}
										onClick={() => setRemoving(account)}
									>
										Remove
									</button>
								)}
							</span>
						</li>
					),
				)}
			</ul>
			{adding ? (
				<AddAccount
					entry={entry}
					onCancel={() => setAdding(false)}
					onAdded={() => {
						setAdding(false);
						reload();
					}}
				/>
			) : (
				accounts.length < 5 && (
					<Button variant="subtle" size="sm" onClick={() => setAdding(true)}>
						<Plus size={14} aria-hidden /> Add another account
					</Button>
				)
			)}
			{removing && (
				<Confirm
					danger
					title={`Remove ${removing.label}?`}
					action="Remove"
					pending="Removing…"
					onConfirm={() => store.api.removeAppAccount({ appId: entry.id, id: removing.id }).then(reload)}
					onClose={() => setRemoving(undefined)}
				>
					Bots can no longer use this {entry.name} account, and its sign-in is revoked.{" "}
					{accounts.find((account) => account.main)?.label} stays connected.
				</Confirm>
			)}
		</section>
	);
}

/** Names the new account, then its sign-in opens (or its API key connects it at once). */
function AddAccount({ entry, onCancel, onAdded }: { entry: CatalogEntry; onCancel: () => void; onAdded: () => void }) {
	const store = useStore();
	const [apiKey, setApiKey] = useState("");
	const needsKey = entry.auth === "api_key";
	return (
		<div className="kb-app-account__add">
			{needsKey && (
				<Input
					aria-label="API key of the other account"
					type="password"
					placeholder="API key"
					value={apiKey}
					onChange={(e) => setApiKey(e.target.value)}
				/>
			)}
			<NameForm
				label="Name of the other account"
				initial=""
				placeholder="Personal"
				submit={needsKey ? "Add account" : "Sign in"}
				disabled={needsKey && !apiKey.trim()}
				onCancel={onCancel}
				onSubmit={async (label) => {
					const signIn = needsKey ? undefined : signInWindow();
					try {
						const result = await store.api.addAppAccount({
							appId: entry.id,
							label,
							...(needsKey ? { apiKey: apiKey.trim() } : {}),
						});
						if (!result.authorizeUrl) signIn?.close();
						else if (!signIn?.go(result.authorizeUrl)) window.location.assign(result.authorizeUrl);
						onAdded();
					} catch (error) {
						signIn?.close();
						throw error;
					}
				}}
			/>
		</div>
	);
}

/** A one-field form for an account's name; says what went wrong when saving fails. */
function NameForm({
	label,
	initial,
	placeholder,
	submit,
	disabled,
	onCancel,
	onSubmit,
}: {
	label: string;
	initial: string;
	placeholder?: string;
	submit: string;
	disabled?: boolean;
	onCancel: () => void;
	onSubmit: (name: string) => Promise<void>;
}) {
	const [name, setName] = useState(initial);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	return (
		<form
			className="kb-set-inline kb-set-inline--wrap"
			onSubmit={(event) => {
				event.preventDefault();
				setBusy(true);
				setError(undefined);
				void onSubmit(name.trim())
					.catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
					.finally(() => setBusy(false));
			}}
		>
			<Input
				aria-label={label}
				autoFocus
				maxLength={40}
				placeholder={placeholder}
				value={name}
				onChange={(e) => setName(e.target.value)}
			/>
			<button type="submit" className="kb-pill" disabled={busy || disabled || !name.trim() || name.trim() === initial}>
				{submit}
			</button>
			<button type="button" className="kb-pill" onClick={onCancel}>
				Cancel
			</button>
			{error && (
				<span className="kb-settings__hint" role="alert">
					{error}
				</span>
			)}
		</form>
	);
}
