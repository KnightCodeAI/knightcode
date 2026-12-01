// Shared, vendor-neutral adapter code lives in src/<topic>/; each provider stands alone in src/providers/<family>/<id>/
// and is imported as @knightcode/bots-adapters/providers/<family>/<id>.
export * from "./runs/index.ts";

export * from "./bots/index.ts";
export { type ConnectorSettings, connectorSettingsFrom } from "./connectors/settings.ts";
export * from "./desktop/index.ts";
export * from "./files/index.ts";
export * from "./network/public-fetch.ts";
export * from "./vault/index.ts";
export { type Channels, type ChannelSettings, channelSettingsFrom, openChannels } from "./channels/settings.ts";
export { holdDiscordGateway } from "./channels/discord-gateway.ts";
export { type BotMeetingsConfig, meetingSettingsFrom, meetingStatus, type MeetingService } from "./meetings/index.ts";
export { chartPng, replyWithCharts } from "./channels/charts.ts";
export { type EventSettings, eventSettingsFrom } from "./routines/settings.ts";
