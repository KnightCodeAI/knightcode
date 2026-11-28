// Signing in to the web app (spec section 4): GitHub, Google or a one-time email code, and choosing the handle a new
// account's bots' addresses use. Passkeys sign in from the same screen once one is added in Settings.
import { type ApiClient, ApiError } from "@knightcode/bots-protocol";
import { Button, Input } from "@knightcode/bots-ui";
import { type FormEvent, useState } from "react";
import "./signin.css";

const next = () => new URLSearchParams(location.search).get("next") ?? (location.pathname === "/signin" ? "/" : location.pathname + location.search);

const ERRORS: Record<string, string> = {
	state: "That sign-in expired. Try again.",
	denied: "Sign-in was cancelled.",
	profile: "We could not read your profile. Try again.",
	signups_closed: "Registration is closed.",
};

/** A server failure is not the person's mistake: their code or passkey may be fine, so it is not blamed. */
const UNAVAILABLE = "Sign-in is unavailable right now. Your details are kept; try again in a moment.";

export function SignIn() {
	const [email, setEmail] = useState("");
	const [code, setCode] = useState("");
	// The address the code went to: verification and the code step use it, whatever the field holds later.
	const [sentTo, setSentTo] = useState<string>();
	const sent = sentTo !== undefined;
	const [error, setError] = useState(() => ERRORS[new URLSearchParams(location.search).get("error") ?? ""] ?? "");
	// A request in flight: its button says so and the form cannot be sent twice.
	// "send" is a code on its way (first or again), "verify" the code being checked: each says so on its own control.
	const [busy, setBusy] = useState<"passkey" | "send" | "verify">();
	const pending = busy !== undefined;
	const post = (path: string, body: unknown) =>
		fetch(path, { method: "POST", headers: { "content-type": "application/json" }, credentials: "same-origin", body: JSON.stringify(body) });
	/** Runs one request with the form locked; a dropped connection says so instead of leaving the button stuck. */
	const submit = async (which: "passkey" | "send" | "verify", work: () => Promise<void>) => {
		setError("");
		setBusy(which);
		try {
			await work();
		} catch {
			setError("Could not reach KnightCode Bots. Check your connection and try again.");
		} finally {
			setBusy(undefined);
		}
	};
	const sendCode = (event: { preventDefault: () => void }) => {
		event.preventDefault();
		void submit("send", async () => {
			const to = sentTo ?? email;
			const response = await post("/auth/email", { email: to });
			if (response.ok) setSentTo(to);
			else if (response.status === 429) setError("Too many codes; wait a little.");
			else if (response.status === 403) setError(ERRORS.signups_closed!);
			else if (response.status >= 500) setError(UNAVAILABLE);
			else setError("We could not send a code to that address.");
		});
	};
	const verify = (event: FormEvent) => {
		event.preventDefault();
		void submit("verify", async () => {
			const response = await post("/auth/email/verify", { email: sentTo, code, next: next() });
			if (!response.ok)
				return setError(response.status >= 500 ? UNAVAILABLE : "That code is not right, or it expired.");
			const body = (await response.json().catch(() => ({}))) as { next?: string };
			location.assign(body.next ?? next());
		});
	};
	const oauth = (provider: "github" | "google") => location.assign(`/auth/${provider}?next=${encodeURIComponent(next())}`);
	const passkey = () => {
		if (!globalThis.PublicKeyCredential || !navigator.credentials)
			return setError("This browser cannot use passkeys. Continue with GitHub, Google or email instead.");
		void submit("passkey", async () => {
			const options: unknown = await (await post("/auth/passkey/options", {})).json();
			// The server sends the options as JSON (base64url fields); the browser wants bytes, and the assertion goes back as JSON.
			const parse = (globalThis.PublicKeyCredential as { parseRequestOptionsFromJSON?: (json: unknown) => PublicKeyCredentialRequestOptions } | undefined)?.parseRequestOptionsFromJSON;
			const publicKey = parse ? parse(options) : (options as PublicKeyCredentialRequestOptions);
			let credential: (Credential & { toJSON?: () => unknown }) | null;
			try {
				credential = (await navigator.credentials.get({ publicKey })) as (Credential & { toJSON?: () => unknown }) | null;
			} catch (failure) {
				// The browser's own dialog closed or timed out ("NotAllowedError"); anything else is a real failure.
				return setError(
					failure instanceof DOMException && failure.name === "NotAllowedError"
						? "Passkey sign-in was cancelled."
						: "The passkey could not be used here. Try again, or continue with GitHub, Google or email.",
				);
			}
			if (!credential) return setError("Passkey sign-in was cancelled.");
			const response = await post("/auth/passkey", credential.toJSON?.() ?? credential);
			if (!response.ok)
				return setError(response.status >= 500 ? UNAVAILABLE : "That passkey does not belong to an account here.");
			location.assign(next());
		});
	};
	return (
		<main className="kb-signin">
			<div className="kb-signin__card">
				<h1 className="kb-signin__title">Sign in to KnightCode Bots</h1>
				{error && (
					<p className="kb-signin__error" role="alert">
						{error}
					</p>
				)}
				<Button variant="primary" onClick={() => oauth("github")}>
					Continue with GitHub
				</Button>
				<Button onClick={() => oauth("google")}>Continue with Google</Button>
				<Button disabled={pending} onClick={passkey}>
					{busy === "passkey" ? "Waiting for your passkey…" : "Sign in with a passkey"}
				</Button>
				<div className="kb-signin__or">or</div>
				{sent ? (
					<form className="kb-signin__form" onSubmit={verify}>
						<label htmlFor="kb-signin-code">The code we sent to {sentTo}</label>
						<Input id="kb-signin-code" inputMode="numeric" autoComplete="one-time-code" placeholder="6-digit code" required value={code} onChange={(event) => setCode(event.target.value)} />
						<Button type="submit" disabled={pending}>
							{busy === "verify" ? "Signing in…" : "Sign in"}
						</Button>
						<div className="kb-signin__links">
							<button type="button" className="kb-signin__link" disabled={pending} onClick={() => { setSentTo(undefined); setCode(""); setError(""); }}>
								Use a different email
							</button>
							<button type="button" className="kb-signin__link" disabled={pending} onClick={(event) => sendCode(event)}>
								{busy === "send" ? "Sending a new code…" : "Send a new code"}
							</button>
						</div>
					</form>
				) : (
					<form className="kb-signin__form" onSubmit={sendCode}>
						<label htmlFor="kb-signin-email">Email</label>
						<Input id="kb-signin-email" type="email" autoComplete="email" placeholder="you@example.com" required readOnly={busy === "send"} value={email} onChange={(event) => setEmail(event.target.value)} />
						<Button type="submit" disabled={pending}>
							{busy === "send" ? "Sending a code…" : "Email me a code"}
						</Button>
					</form>
				)}
			</div>
		</main>
	);
}

const HANDLE_RESULTS: Record<string, string> = {
	taken: "That handle is taken.",
	invalid: "Use 3 to 20 lowercase letters, digits and hyphens.",
	reserved: "That handle is reserved.",
};

export function ChooseHandle({ api, suggestion }: { api: ApiClient; suggestion: string }) {
	const [handle, setHandle] = useState(suggestion);
	const [error, setError] = useState("");
	const submit = async (event: FormEvent) => {
		event.preventDefault();
		try {
			const { result } = await api.claimHandle({ handle });
			if (result === "ok") return location.assign(next() === "/handle" ? "/" : next());
			setError(HANDLE_RESULTS[result] ?? "That handle cannot be used.");
		} catch (failure) {
			setError(failure instanceof ApiError ? failure.message : "Something went wrong.");
		}
	};
	return (
		<main className="kb-signin">
			<form className="kb-signin__card" onSubmit={submit}>
				<h1 className="kb-signin__title">Choose your handle</h1>
				<p className="kb-signin__hint">It is part of every bot's email address, such as scout.{handle || "you"}@bots.knightcode.dev.</p>
				<label htmlFor="kb-handle">Handle</label>
				<Input id="kb-handle" value={handle} onChange={(event) => setHandle(event.target.value.toLowerCase())} />
				{error && (
					<p className="kb-signin__error" role="alert">
						{error}
					</p>
				)}
				<Button variant="primary" type="submit">
					Continue
				</Button>
			</form>
		</main>
	);
}

/** A handle suggested from the account's name: lowercase letters, digits and hyphens, 3 to 20 characters. */
export function suggestHandle(name: string): string {
	const base = name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 20);
	return base.length >= 3 ? base : "";
}
