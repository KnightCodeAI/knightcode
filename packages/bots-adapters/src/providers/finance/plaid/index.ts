// The finance/plaid provider: Plaid's API for read-only bank data (spec section 22): link tokens, exchanging a public
// token, removing an item, and the accounts with balances. Copied from the Worker's finance/plaid.ts (PlaidClient); it
// imports no other provider.
import type { BankAccount, BankData } from "@knightcode/bots-core/payments";

/** Plaid's settings (PLAID_*), or undefined when bank data is not set up. */
export function plaidFrom(env: Readonly<Record<string, string | undefined>>): PlaidClient | undefined {
	const clientId = env.PLAID_CLIENT_ID?.trim();
	const secret = env.PLAID_SECRET?.trim();
	const apiUrl = env.PLAID_API_URL?.trim();
	return clientId && secret ? new PlaidClient({ clientId, secret, ...(apiUrl ? { apiUrl } : {}) }) : undefined;
}

export class PlaidClient implements BankData {
	readonly #clientId: string;
	readonly #secret: string;
	readonly #base: string;

	constructor(input: { clientId: string; secret: string; apiUrl?: string }) {
		this.#clientId = input.clientId;
		this.#secret = input.secret;
		this.#base = (input.apiUrl ?? "https://production.plaid.com").replace(/\/$/, "");
	}

	async #post<T>(path: string, body: Record<string, unknown>): Promise<T> {
		const response = await fetch(`${this.#base}${path}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ client_id: this.#clientId, secret: this.#secret, ...body }),
		});
		if (!response.ok) throw new Error(`Plaid answered ${response.status}`);
		return (await response.json()) as T;
	}

	/** The token the browser's Plaid Link starts with, for read-only products. */
	async linkToken(accountId: string, country: string): Promise<string> {
		const body = await this.#post<{ link_token: string }>("/link/token/create", {
			user: { client_user_id: accountId },
			client_name: "KnightCode Bots",
			products: ["transactions"],
			country_codes: [country.toUpperCase()],
			language: "en",
		});
		return body.link_token;
	}

	async exchange(publicToken: string): Promise<{ accessToken: string; itemId: string }> {
		const body = await this.#post<{ access_token: string; item_id: string }>("/item/public_token/exchange", {
			public_token: publicToken,
		});
		return { accessToken: body.access_token, itemId: body.item_id };
	}

	/** Ends a link: Plaid forgets the item and the token stops working. An item already gone counts as removed. */
	async removeItem(accessToken: string): Promise<void> {
		const response = await fetch(`${this.#base}/item/remove`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ client_id: this.#clientId, secret: this.#secret, access_token: accessToken }),
		});
		if (response.ok) return;
		const body = (await response.json().catch(() => ({}))) as { error_code?: string };
		if (body.error_code === "ITEM_NOT_FOUND") return;
		throw new Error(`Plaid answered ${response.status}`);
	}

	async accounts(accessToken: string): Promise<BankAccount[]> {
		const body = await this.#post<{
			accounts: {
				account_id: string;
				name: string;
				mask: string | null;
				type: string;
				balances: { current: number | null; iso_currency_code: string | null };
			}[];
		}>("/accounts/get", { access_token: accessToken });
		return body.accounts.map((account) => ({
			id: account.account_id,
			name: account.name,
			mask: account.mask ?? "",
			type: account.type,
			balance: account.balances.current ?? 0,
			currency: account.balances.iso_currency_code ?? "USD",
		}));
	}
}
