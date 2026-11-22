// The owner's own computer through the desktop app: the link's frames, HTTP over a raw connection the app makes, and
// Tailscale's single-use keys and join script.
export { type DesktopFrame, type ExecResult, LOCAL_OFFLINE, OFFLINE } from "./frames.ts";
export { HttpResponseReader, requestBytes, type ResponseHandlers } from "./http-tunnel.ts";
export { BOT_TAG, ephemeralKey, joinScript, LOCAL_PROXY } from "./tailscale.ts";
