// Copied from the Worker's memory/redact.ts unchanged apart from this line.
// Secret redaction (spec section 13): secrets are removed from logs, excerpts and history search. A credential a user
// once pasted into a chat must not come back through search_history or read_history, nor sit in the search index.

const PATTERNS: RegExp[] = [
	/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
	/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g,
	/\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}\b/g,
	/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
	/\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
	/\bAKIA[0-9A-Z]{16}\b/g,
	/\bAIza[0-9A-Za-z_-]{35}\b/g,
	/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
	/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
	/\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/g,
];

/** `password: x`, `api_key=x`, `token: "x"`: the label stays, the value goes. */
const LABELLED =
	/\b(password|passwd|passcode|pwd|secret|token|api[_ -]?key|access[_ -]?key|client[_ -]?secret)(\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi;

/** `?key=x`, `&access_token=x`: a credential in a URL's query (Gemini puts the API key there). */
const QUERY =
	/([?&](?:key|api[_-]?key|apikey|token|access[_-]?token|auth|sig|signature|password|secret)=)[^&\s"'<>]+/gi;
/** `https://user:password@host`: the user stays, the password goes. */
const URL_LOGIN = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@"']+:)[^\s@/"']+@/gi;
/** 13 to 19 digits starting 2-6 (the card networks), in one run or printed groups (4-4-4-4, Amex 4-6-5, Diners 4-6-4).
 * Luhn decides, so ids and millisecond timestamps (which start with 1) stay. */
const CARD = /\b[2-6]\d(?:[ -]?\d){11,17}\b/g;

export const REDACTED = "[redacted]";

function luhn(digits: string): boolean {
	let sum = 0;
	for (let index = 0; index < digits.length; index++) {
		let digit = Number(digits[digits.length - 1 - index]);
		if (index % 2 === 1) {
			digit *= 2;
			if (digit > 9) digit -= 9;
		}
		sum += digit;
	}
	return sum % 10 === 0;
}

export function redactSecrets(text: string): string {
	let out = text;
	for (const pattern of PATTERNS) out = out.replace(pattern, REDACTED);
	out = out
		.replace(QUERY, (_match, name: string) => `${name}${REDACTED}`)
		.replace(URL_LOGIN, (_match, user: string) => `${user}${REDACTED}@`);
	out = out.replace(CARD, (match) => (luhn(match.replace(/[ -]/g, "")) ? REDACTED : match));
	return out.replace(LABELLED, (_match, label: string, separator: string) => `${label}${separator}${REDACTED}`);
}
