// Provider sign-ins that run from the website. A login stays alive in the process that started it while the page polls
// it, and writes straight to the account's credentials, so no token ever passes through a browser or another computer.
// Only flows that need no local callback server work here: a device code, or a code the user pastes back. Copied from
// the Worker's user/sign-in.ts; `onChange` (new) hears every state, so bots-api can keep it where any replica reads it.
import type { AuthInteraction, AuthPrompt } from "@knightcode/ai";
import type { SignInState } from "@knightcode/bots-protocol";

const WEB_SIGN_INS = new Set(["anthropic", "openai-codex", "github-copilot", "xai", "kimi-coding", "meta", "radius"]);
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
const FIRST_STEP_TIMEOUT_MS = 20_000;

export const hasWebSignIn = (provider: string) => WEB_SIGN_INS.has(provider);

const isHttps = (url: string) => {
	try {
		return new URL(url).protocol === "https:";
	} catch {
		return false;
	}
};

interface Attempt {
	provider: string;
	state: SignInState;
	stop: AbortController;
	answer?: (value: string) => void;
	/** Wakes `begin` once the login has something to show. */
	stepped: () => void;
}

export class SignIns {
	readonly #attempts = new Map<string, Attempt>();
	readonly #onChange: (provider: string, state: SignInState) => void;

	/** `onChange` hears each attempt's state as it changes, and `idle` when one is cancelled. */
	constructor(onChange: (provider: string, state: SignInState) => void = () => undefined) {
		this.#onChange = onChange;
	}

	/** Starts a login, replacing any unfinished one, and resolves at its first step. */
	async begin(provider: string, login: (interaction: AuthInteraction) => Promise<unknown>): Promise<SignInState> {
		this.cancel(provider);
		const attempt: Attempt = {
			provider,
			state: { status: "waiting" },
			stop: new AbortController(),
			stepped: () => undefined,
		};
		this.#attempts.set(provider, attempt);
		this.#onChange(provider, attempt.state);
		const first = new Promise<void>((resolve) => {
			attempt.stepped = resolve;
			setTimeout(resolve, FIRST_STEP_TIMEOUT_MS);
		});
		void login(this.#interaction(attempt)).then(
			() => this.#finish(attempt, { status: "connected" }),
			(error: unknown) =>
				this.#finish(attempt, { status: "failed", error: error instanceof Error ? error.message : String(error) }),
		);
		await first;
		return attempt.state;
	}

	read(provider: string): SignInState {
		return this.#attempts.get(provider)?.state ?? { status: "idle" };
	}

	/** The code the user pasted back. */
	answer(provider: string, value: string): SignInState {
		const attempt = this.#attempts.get(provider);
		if (!attempt?.answer) return this.read(provider);
		attempt.answer(value);
		attempt.answer = undefined;
		attempt.state = { ...attempt.state, needsCode: false };
		this.#onChange(provider, attempt.state);
		return attempt.state;
	}

	/** Whether a login for `provider` runs here now. */
	holds(provider: string): boolean {
		return this.#attempts.has(provider);
	}

	cancel(provider: string): void {
		const attempt = this.#attempts.get(provider);
		if (!attempt) return;
		attempt.stop.abort(new Error("Sign-in cancelled"));
		this.#attempts.delete(provider);
		this.#onChange(provider, { status: "idle" });
	}

	#finish(attempt: Attempt, state: SignInState) {
		// A cancelled or replaced attempt's late ending changes nothing.
		if (this.#attempts.get(attempt.provider) !== attempt) return attempt.stepped();
		attempt.state = state;
		this.#onChange(attempt.provider, state);
		attempt.stepped();
	}

	#show(attempt: Attempt, step: Partial<SignInState>) {
		attempt.state = { ...attempt.state, ...step };
		this.#onChange(attempt.provider, attempt.state);
		attempt.stepped();
	}

	#interaction(attempt: Attempt): AuthInteraction {
		const signal = AbortSignal.any([attempt.stop.signal, AbortSignal.timeout(SIGN_IN_TIMEOUT_MS)]);
		return {
			signal,
			notify: (event) => {
				if (event.type === "auth_url" && isHttps(event.url))
					this.#show(attempt, { url: event.url, instructions: event.instructions });
				if (event.type === "device_code" && isHttps(event.verificationUri))
					this.#show(attempt, { url: event.verificationUri, code: event.userCode });
			},
			prompt: (prompt) => this.#prompt(attempt, prompt, signal),
		};
	}

	#prompt(attempt: Attempt, prompt: AuthPrompt, signal: AbortSignal): Promise<string> {
		// The browser-free way in, wherever a flow offers a choice.
		if (prompt.type === "select") {
			const choice = prompt.options.find((option) => /device|copy code/i.test(option.label)) ?? prompt.options[0];
			return Promise.resolve(choice?.id ?? "");
		}
		// ponytail: blank is GitHub Copilot's github.com; a GitHub Enterprise domain would need a real prompt.
		if (prompt.type === "text") return Promise.resolve("");
		if (prompt.type === "secret") return Promise.reject(new Error(`"${prompt.message}" cannot be answered here`));
		return new Promise((resolve, reject) => {
			attempt.answer = resolve;
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
			this.#show(attempt, { needsCode: true });
		});
	}
}
