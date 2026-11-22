// Agent payments (spec section 22) through a payments provider (Stripe's Link wallet for agents). The owner links their
// wallet once; for each approved purchase the bot gets a shared payment token where the merchant accepts one (it never
// exposes a card number, so it is preferred), else a single-use card limited to the approved merchant and amount.
// KnightCode never stores card numbers. Payments are offered only in the countries the deployment lists
// (PAYMENTS_COUNTRIES). Copied from the Worker's payments/link.ts, the provider-free part; the providers (Stripe, test
// mode) are in bots-adapters.

export interface Purchase {
	merchant: string;
	/** In the currency's minor unit (cents). */
	amount: number;
	currency: string;
	item: string;
}

export type PaymentCredential =
	| { kind: "shared_token"; token: string; limitedTo: Purchase }
	| { kind: "card"; number: string; expMonth: number; expYear: number; cvc: string; limitedTo: Purchase };

export interface PaymentsProvider {
	/** A page where the owner links their wallet; the customer the wallet belongs to. */
	linkWallet(input: { accountId: string; returnUrl: string }): Promise<{ url: string; customerId: string }>;
	/** One purchase's credential, limited to its merchant and amount. */
	requestCredential(input: Purchase & { customerId: string; acceptsSharedTokens: boolean }): Promise<PaymentCredential>;
}

export class CardsUnavailable extends Error {
	constructor(message = "Agent payments are not available yet: they need Stripe's agent payments access.") {
		super(message);
		this.name = "CardsUnavailable";
	}
}

/** Whether payments are offered to an account in `country` (ISO 3166-1 alpha-2), given the deployment's list. */
export const paymentsAvailable = (countries: string | undefined, country: string | undefined) =>
	!!country &&
	(countries ?? "US")
		.split(",")
		.map((code) => code.trim().toUpperCase())
		.includes(country.toUpperCase());
