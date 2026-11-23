// The model providers' sign-in flows, compiled into the bots-api and bots-worker bundles. Left alone, @knightcode/ai
// loads each flow from its own file at run time, and a bundle has no such files ("Cannot find module
// .../openai-codex.js"). Each entry point calls this once, before it starts.
export { registerBunOAuthFlows as registerSignInFlows } from "@knightcode/ai/bun-oauth";
