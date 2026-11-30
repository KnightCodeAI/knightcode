// Sign-in, sessions and connection tickets: email codes, GitHub and Google, the handle. Passkeys and the desktop code
// exchange arrive in phase 3b.
export {
	type AccountRef,
	accountById,
	accountForIdentity,
	createAccount,
	handleOf,
	isDeleted,
	maySignIn,
	type Signups,
	SignupsClosed,
} from "./accounts.ts";
export { type SendMail, sendEmailCode, TooManyCodes, verifyEmailCode } from "./email-code.ts";
export { claimHandle } from "./handle.ts";
export {
	completeOAuth,
	type OAuthCallback,
	type OAuthConfig,
	type OAuthProvider,
	type Redirect,
	STATE_COOKIE,
	startOAuth,
} from "./oauth.ts";
export {
	CLEAR_SESSION_COOKIE,
	deviceName,
	issueSession,
	listDevices,
	type Principal,
	readSession,
	revokeSession,
	SESSION_COOKIE,
	type SessionCredentials,
	sessionCookie,
	sessionLive,
	signOutDevices,
} from "./session.ts";
export { issueTicket, type TicketScope, verifyTicket } from "./tickets.ts";
export {
	base64url,
	cookie,
	fromBase64url,
	hmac,
	hmacVerify,
	randomToken,
	readCookie,
	safeEqual,
	safeNext,
	sha256,
} from "./util.ts";
