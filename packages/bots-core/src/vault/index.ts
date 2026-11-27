// The vault topic: envelope encryption, sealed archives, the account's data key, vault items, model provider
// credentials, the desktop's enrollment tokens, website sign-ins, connecting providers, and the vault tools a bot uses.
export { type ArchiveManifest, openArchive, sealArchive } from "./archive.ts";
export { AUTHENTICATOR_FIELD, type AuthenticatorKey, authenticatorCode, authenticatorKey } from "./authenticator.ts";
export { type AccountCredentials, accountCredentials, disconnectProvider } from "./credentials.ts";
export { beginEnrollment, spendEnrollment } from "./enrollment.ts";
export { createDataKey, open, openBytes, seal, sealBytes, unwrapDataKey } from "./envelope.ts";
export {
	loginFields,
	type RevealPurpose,
	validateVaultInput,
	vaultDelete,
	vaultEnvironment,
	type VaultInput,
	VaultInputError,
	vaultList,
	vaultPut,
	vaultReveal,
} from "./items.ts";
export { accountDataKey, importKek } from "./keys.ts";
export {
	FakeOnePassword,
	type FillStatus,
	onePasswordFor,
	type OnePasswordProvider,
	UnsetOnePassword,
} from "./onepassword.ts";
export { checkedFields, ProviderError, providerFields } from "./provider-fields.ts";
export {
	completeEnrollment,
	connectApiKey,
	fillDefaultModel,
	type ProviderAccess,
	resolveAuth,
	signedInToProvider,
} from "./providers.ts";
export { hasWebSignIn, SignIns } from "./sign-in.ts";
export {
	callWithSecret,
	devVaultOrigins,
	encodings,
	generatePassword,
	injection,
	SCRUBBED,
	scrub,
	type VaultAccess,
	vaultTools,
} from "./tools.ts";
