// The mail port (spec section 10): one outgoing message, sent from a bot's own address or the site's sign-in address.
// Cloudflare Email Service's REST API is the default provider; the tests use a recording fake.

/** A message to send. `headers` carries threading (Message-ID, In-Reply-To, References). */
export interface OutgoingMail {
	from: string;
	to: string;
	subject: string;
	text: string;
	headers?: Record<string, string>;
	attachments?: { filename: string; type: string; content: Uint8Array }[];
}

/** Sends mail. Throws when the provider refused or did not answer: the message may not have gone. */
export interface MailSender {
	send(mail: OutgoingMail): Promise<void>;
}
