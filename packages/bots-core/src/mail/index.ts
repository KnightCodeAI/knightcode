// The mail topic (spec section 10): bots' addresses on the mail domain, mail read as text, and sending within the
// account's limits through the mail port.
export {
	AddressRefused,
	addressOwner,
	botAddress,
	botEmail,
	botPart,
	claimBotAddress,
	claimNameAddress,
	DEFAULT_MAIL_DOMAIN,
	refusal,
} from "./addresses.ts";
export {
	INBOX_DAILY_LIMIT,
	inboxTools,
	keepMail,
	mailKept,
	type MailFile,
	mailThread,
	mayStartBot,
	type StoredMail,
} from "./inbox.ts";
export {
	admitSend,
	BOUNCE_RATE,
	emailSender,
	htmlToText,
	type MailConfig,
	type MailAttachment,
	mailAttachments,
	mailHeaders,
	mailText,
	messageId,
	NEW_RECIPIENTS_PER_DAY,
	recordBounce,
	recordCorrespondent,
	sendMail,
	threadHeaders,
	verifyInboundMail,
} from "./mail.ts";
