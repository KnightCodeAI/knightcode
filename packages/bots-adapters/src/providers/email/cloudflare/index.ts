// The email/cloudflare provider: the mail port over Cloudflare Email Service's REST API (node-runtime.md 4.6), with an
// API token that may send for the account (CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_EMAIL_API_TOKEN). The from domain
// must be onboarded to Email Sending. The REST API's names differ from the Workers binding's: `content` is base64.
import type { MailSender, OutgoingMail } from "@knightcode/bots-ports";

export interface CloudflareMailConfig {
	accountId: string;
	apiToken: string;
	/** Tests point it at a fake. */
	apiUrl?: string;
}

/** A mail sender over the REST API. A refusal or no answer throws: the message may not have gone. */
export function cloudflareMail(config: CloudflareMailConfig): MailSender {
	const url = `${config.apiUrl ?? "https://api.cloudflare.com/client/v4"}/accounts/${config.accountId}/email/sending/send`;
	return {
		async send(mail: OutgoingMail): Promise<void> {
			// The API gives each mail its own Message-ID and refuses one in `headers` (email.invalid); the threading
			// headers, In-Reply-To and References, go as given.
			const headers = Object.fromEntries(
				Object.entries(mail.headers ?? {}).filter(([name]) => name.toLowerCase() !== "message-id"),
			);
			const response = await fetch(url, {
				method: "POST",
				headers: { authorization: `Bearer ${config.apiToken}`, "content-type": "application/json" },
				body: JSON.stringify({
					from: mail.from,
					to: mail.to,
					subject: mail.subject,
					text: mail.text,
					...(Object.keys(headers).length ? { headers } : {}),
					...(mail.attachments?.length
						? {
								attachments: mail.attachments.map((file) => ({
									filename: file.filename,
									type: file.type,
									disposition: "attachment",
									content: Buffer.from(file.content).toString("base64"),
								})),
							}
						: {}),
				}),
				signal: AbortSignal.timeout(30_000),
			});
			if (!response.ok)
				throw new Error(
					`mail provider answered ${response.status}: ${(await response.text().catch(() => "")).slice(0, 300)}`,
				);
		},
	};
}
