// Everything about one bot that is not in the details pane: avatar, name, what it is for, instructions and their
// history, model, knowledge files, the sites it may open, notifications, tools shown, and export. Opened from the pane's avatar, the row
// menu, or /bots/<id>/settings?edit=1. Credentials, tools and approval rules stay out of chat; here they are explicit.
import { ApiError, type Bot, type Notify, SITE_RULES_MAX, type SiteRules, siteName } from "@knightcode/bots-protocol";
import { useEffect, useState } from "react";
import { X } from "../icons/index.ts";
import { Button } from "../primitives/Button.tsx";
import { AppTile } from "../connectors/Catalog.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Input, Textarea } from "../primitives/Input.tsx";
import { Select } from "../primitives/Select.tsx";
import { Toggle } from "../primitives/Toggle.tsx";
import { navigate } from "../shell/routes.ts";
import { BOTS, type BotList, useResource, useStore } from "../state/store.ts";
import { AvatarPicker } from "./CreateBot.tsx";
import { ExportBot } from "./ExportBot.tsx";
import { InstructionsHistory } from "./InstructionsHistory.tsx";
import { KnowledgeFiles } from "./KnowledgeFiles.tsx";
import { ManagedBots } from "./ManagedBots.tsx";
import { ModelPicker } from "./ModelPicker.tsx";
import { CapFields } from "../usage/UsageCaps.tsx";

type Patch = Partial<
	Pick<
		Bot,
		| "name"
		| "purpose"
		| "instructions"
		| "model"
		| "avatar"
		| "notify"
		| "showTools"
		| "preparation"
		| "computerAccess"
		| "privateComputer"
		| "appIds"
		| "disabledTools"
		| "sites"
		| "caps"
		| "suggestSkills"
		| "starters"
	>
>;

/** The dialog. Each field saves when it changes; instructions save as a new version. */
export function BotSettings({ bot, onClose }: { bot: Bot; onClose: () => void }) {
	const store = useStore();
	const { data: catalog } = useResource("catalog", (api) => api.listCatalog({}));
	const connectedApps = (catalog?.entries ?? []).filter((entry) => entry.connection?.status === "connected");
	const [name, setName] = useState(bot.name);
	const [purpose, setPurpose] = useState(bot.purpose);
	const [instructions, setInstructions] = useState(bot.instructions);
	const [starters, setStarters] = useState((bot.starters ?? []).join("\n"));
	const [history, setHistory] = useState(false);
	const [computerError, setComputerError] = useState<string>();
	const [nameError, setNameError] = useState<string>();
	useEffect(() => setInstructions(bot.instructions), [bot.instructions]);
	const update = async (patch: Patch) => {
		const next = await store.api.updateBot({ botId: bot.id, ...patch });
		store.set<BotList>(BOTS, (list) => list && { ...list, bots: list.bots.map((b) => (b.id === next.id ? next : b)) });
	};
	const saveText = (field: "name" | "purpose", value: string) => {
		const trimmed = value.trim();
		if (field === "name" && !trimmed) return setName(bot.name);
		if (field === "name") setNameError(undefined);
		if (trimmed !== bot[field])
			void update({ [field]: trimmed }).catch((error: unknown) => {
				// Another bot has the name: say so under the field and keep the old one.
				if (!(error instanceof ApiError && error.code === "name_taken")) throw error;
				setName(bot.name);
				setNameError(error.message);
			});
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={`${bot.name} settings`}
			width={560}
			className="kb-bot-settings"
		>
			<div className="kb-dialog__body kb-settings">
				<Field label="Avatar">
					{/* Picking a drawn face replaces a picture. */}
					<AvatarPicker
						value={bot.avatar}
						onChange={(avatar) => void update({ avatar: { shape: avatar.shape, color: avatar.color } })}
					/>
					<AvatarImage
						bot={bot}
						onChange={(imageId) =>
							void update({
								avatar: { shape: bot.avatar.shape, color: bot.avatar.color, ...(imageId ? { imageId } : {}) },
							})
						}
					/>
				</Field>
				<Field label="Name">
					<Input
						aria-label="Name"
						value={name}
						maxLength={60}
						onChange={(e) => setName(e.target.value)}
						onBlur={() => saveText("name", name)}
					/>
					{nameError && (
						<p className="kb-settings__hint" role="alert">
							{nameError}
						</p>
					)}
				</Field>
				<Field label="What I'm for" hint="One line. Other bots read it to know when to ask this one.">
					<Input
						aria-label="What I'm for"
						value={purpose}
						maxLength={160}
						onChange={(e) => setPurpose(e.target.value)}
						onBlur={() => saveText("purpose", purpose)}
					/>
				</Field>
				<Field
					label="Example tasks"
					hint="Up to three, one per line. A new chat with this bot offers them to start from."
				>
					<Textarea
						aria-label="Example tasks"
						rows={3}
						value={starters}
						placeholder={"Summarise my unread mail\nWhat is on my calendar today?"}
						onChange={(e) => setStarters(e.target.value)}
						onBlur={() => {
							const next = starters
								.split("\n")
								.map((line) => line.trim())
								.filter(Boolean)
								.slice(0, 3);
							if (next.join("\n") !== (bot.starters ?? []).join("\n"))
								void update({ starters: next }).then(() => setStarters(next.join("\n")));
						}}
					/>
				</Field>
				<Field label="Instructions">
					<Textarea
						aria-label="Instructions"
						rows={6}
						value={instructions}
						onChange={(e) => setInstructions(e.target.value)}
					/>
					<div className="kb-settings__row">
						<Button variant="subtle" size="sm" onClick={() => setHistory(!history)} aria-expanded={history}>
							{history ? "Hide history" : "History"}
						</Button>
						<Button
							variant="primary"
							size="sm"
							disabled={instructions === bot.instructions}
							onClick={() => void update({ instructions })}
						>
							Save instructions
						</Button>
					</div>
					{history && <InstructionsHistory bot={bot} />}
				</Field>
				<Field label="Model">
					<ModelPicker thinking value={bot.model} onChange={(model) => model && void update({ model })} />
				</Field>
				<Field label="Knowledge files" hint="Reference documents this bot reads when they are relevant.">
					<KnowledgeFiles bot={bot} />
				</Field>
				<Field
					label="Connected apps"
					hint="Choose which connected apps this bot may use. App permissions and approvals still apply."
				>
					<ul className="kb-knowledge__list">
						{connectedApps.map((entry) => (
							<li key={entry.id} className="kb-knowledge__item">
								<AppTile entry={entry} size={24} />
								<span className="kb-knowledge__name">{entry.name}</span>
								<Toggle
									label={`Use ${entry.name}`}
									checked={bot.appIds.includes(entry.id)}
									onCheckedChange={(enabled) =>
										void update({
											appIds: enabled ? [...bot.appIds, entry.id] : bot.appIds.filter((id) => id !== entry.id),
										})
									}
								/>
							</li>
						))}
					</ul>
					<Button variant="subtle" size="sm" onClick={() => navigate({ name: "connectors" })}>
						Connect apps
					</Button>
				</Field>
				<Field label="Tools" hint="Turn off what this bot should never use. Connected apps have their own permissions.">
					<BotTools bot={bot} onChange={(disabledTools) => void update({ disabledTools })} />
				</Field>
				<Field
					label="Sites"
					hint="The sites it may open and read, on the web and in its browser. A site includes its subdomains. Commands it runs on its computer are not limited by this."
				>
					<BotSites bot={bot} onChange={(sites) => update({ sites })} />
				</Field>
				<Field
					label="Usage caps"
					hint="Limits on this bot's model use. When one is reached, work nobody is waiting on stops (see Settings, Usage). Empty is no cap."
				>
					<CapFields
						label={`${bot.name}'s caps`}
						limits={bot.caps}
						onSave={(caps) => update({ caps }).then(() => store.reload("usage-caps"))}
					/>
				</Field>
				<Field
					label="Suggest skills from its work"
					hint="After a stretch of work, it reviews what it did and may propose a skill, or a better version of one of its own, as a card in the chat. Nothing is kept until you save it."
				>
					<Toggle
						label="Suggest skills from its work"
						checked={bot.suggestSkills ?? false}
						onCheckedChange={(suggestSkills) => void update({ suggestSkills })}
					/>
				</Field>
				<Field label="Notifications">
					<Select
						label="Notifications"
						value={bot.notify}
						onValueChange={(notify) => void update({ notify: notify as Notify })}
						options={[
							{ value: "finish", label: "When it finishes" },
							{ value: "input", label: "When it needs me" },
							{ value: "never", label: "Never" },
						]}
					/>
				</Field>
				<Field
					label="Automatic preparation"
					hint="It reads its apps on its own, prepares drafts for things that need you, and nudges you when one is worth it."
				>
					<Toggle
						label="Automatic preparation"
						checked={bot.preparation}
						onCheckedChange={(preparation) => void update({ preparation })}
					/>
				</Field>
				<Field label="Show tools used" hint="List the tools behind each reply.">
					<Toggle
						label="Show tools used"
						checked={bot.showTools}
						onCheckedChange={(showTools) => void update({ showTools })}
					/>
				</Field>
				<Field
					label="Computer access"
					hint="With it, the bot can do in its browser or shell what a connector's Blocked rules stop; turn it off to make those rules hold."
				>
					<Toggle
						label="Computer access"
						checked={bot.computerAccess}
						onCheckedChange={(computerAccess) => void update({ computerAccess })}
					/>
				</Field>
				{bot.computerAccess && (
					<Field
						label="Its own computer"
						hint={
							computerError ??
							"A separate cloud computer only this bot uses, instead of its own user on your shared one. It starts empty, and its running time is billed like another computer."
						}
					>
						<Toggle
							label="Its own computer"
							checked={bot.privateComputer ?? false}
							onCheckedChange={(privateComputer) =>
								void update({ privateComputer }).then(
									() => setComputerError(undefined),
									(error: unknown) =>
										setComputerError(error instanceof Error ? error.message : "Could not change the computer."),
								)
							}
						/>
					</Field>
				)}
				<Field label="Manages" hint="Bots this one may change (a Chief of Staff).">
					<ManagedBots bot={bot} />
				</Field>
				<Field label="Memory">
					<Button variant="subtle" size="sm" onClick={() => navigate({ name: "bot", botId: bot.id, pane: "memory" })}>
						Open memory
					</Button>
				</Field>
				<Field label="Share">
					<ExportBot bot={bot} />
				</Field>
			</div>
		</Dialog>
	);
}

/** The bot's own tools, each with a switch; folded until asked for, with how many are off. */
function BotTools({ bot, onChange }: { bot: Bot; onChange: (disabled: string[]) => void }) {
	// The list depends on the bot's powers (computer access adds the shell and browser).
	const { data } = useResource(`bot-tools:${bot.id}:${bot.computerAccess}`, (api) =>
		api.listBotTools({ botId: bot.id }),
	);
	const tools = data?.tools ?? [];
	const off = new Set(bot.disabledTools ?? []);
	const count = tools.filter((tool) => off.has(tool.name)).length;
	if (tools.length === 0) return null;
	return (
		<details className="kb-tool-list kb-bot-tools" data-ref="bot-tools">
			<summary>
				{tools.length} tools{count > 0 ? ` · ${count} off` : ""}
			</summary>
			<ul className="kb-knowledge__list">
				{tools.map((tool) => (
					<li key={tool.name} className="kb-knowledge__item kb-bot-tools__item">
						<span className="kb-tool-list__main">
							<span className="kb-tool-list__name">{tool.name}</span>
							{tool.description && <span className="kb-tool-list__detail">{tool.description}</span>}
						</span>
						<Toggle
							label={`Use ${tool.name}`}
							checked={!off.has(tool.name)}
							onCheckedChange={(enabled) => {
								const next = new Set(off);
								if (enabled) next.delete(tool.name);
								else next.add(tool.name);
								onChange([...next]);
							}}
						/>
					</li>
				))}
			</ul>
		</details>
	);
}

/** The bot's site rules: any site or only those listed, and the sites it never opens. */
function BotSites({ bot, onChange }: { bot: Bot; onChange: (sites: SiteRules) => Promise<void> }) {
	const sites = bot.sites ?? {};
	const save = (next: SiteRules) => onChange(next);
	return (
		<div className="kb-sites" data-ref="bot-sites">
			<Select
				label="Sites it may open"
				dataRef="bot-sites-mode"
				value={sites.only ? "only" : "any"}
				onValueChange={(mode) =>
					void save({
						...(mode === "only" ? { only: sites.only ?? [] } : {}),
						...(sites.never?.length ? { never: sites.never } : {}),
					})
				}
				options={[
					{ value: "any", label: "Any site" },
					{ value: "only", label: "Only the sites I list" },
				]}
			/>
			{sites.only && (
				<SiteList
					title="Only these"
					empty="None yet: it cannot open any site until you add one."
					sites={sites.only}
					onChange={(only) => save({ only, ...(sites.never?.length ? { never: sites.never } : {}) })}
				/>
			)}
			<SiteList
				title="Never these"
				empty="None."
				sites={sites.never ?? []}
				onChange={(never) => save({ ...(sites.only ? { only: sites.only } : {}), never })}
			/>
		</div>
	);
}

/** One list of sites as chips, with a field to add one. */
function SiteList({
	title,
	empty,
	sites,
	onChange,
}: {
	title: string;
	empty: string;
	sites: readonly string[];
	onChange: (sites: string[]) => Promise<void>;
}) {
	const [draft, setDraft] = useState("");
	const [problem, setProblem] = useState<string>();
	const saved = (next: string[]) => void onChange(next).catch(() => setProblem("That did not save. Try again."));
	const add = () => {
		const site = siteName(draft);
		if (!site) return setProblem("Write a site like trainline.com, or paste its address.");
		setProblem(undefined);
		setDraft("");
		if (sites.includes(site)) return;
		if (sites.length >= SITE_RULES_MAX) return setProblem(`A list holds up to ${SITE_RULES_MAX} sites.`);
		saved([...sites, site]);
	};
	return (
		<div className="kb-sites__list">
			<span className="kb-sites__title">{title}</span>
			{sites.length > 0 ? (
				<ul className="kb-sites__chips" aria-label={title}>
					{sites.map((site) => (
						<li key={site} className="kb-chip">
							<span className="kb-chip__label">{site}</span>
							<button
								type="button"
								className="kb-chip__remove"
								aria-label={`Remove ${site} from ${title.toLowerCase()}`}
								onClick={() => saved(sites.filter((other) => other !== site))}
							>
								<X size={12} />
							</button>
						</li>
					))}
				</ul>
			) : (
				<span className="kb-settings__hint">{empty}</span>
			)}
			<form
				className="kb-sites__add"
				onSubmit={(event) => {
					event.preventDefault();
					add();
				}}
			>
				<Input
					aria-label={`Add to ${title.toLowerCase()}`}
					placeholder="example.com"
					value={draft}
					onChange={(event) => {
						setDraft(event.target.value);
						setProblem(undefined);
					}}
				/>
				<Button size="sm" type="submit" disabled={!draft.trim()}>
					Add
				</Button>
			</form>
			{problem && (
				<span className="kb-sites__problem" role="alert">
					{problem}
				</span>
			)}
		</div>
	);
}

/** The picture side of the avatar: upload one (cropped to a square, 256 px) or go back to the drawn face. */
function AvatarImage({ bot, onChange }: { bot: Bot; onChange: (imageId: string | undefined) => void }) {
	const store = useStore();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const upload = async (file: File | undefined) => {
		if (!file) return;
		setError(undefined);
		if (!file.type.startsWith("image/")) return setError("Choose an image file.");
		setBusy(true);
		try {
			const bitmap = await createImageBitmap(file);
			const side = Math.min(bitmap.width, bitmap.height);
			const canvas = document.createElement("canvas");
			canvas.width = canvas.height = 256;
			canvas
				.getContext("2d")!
				.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, 256, 256);
			const blob = await new Promise<Blob>((resolve, reject) =>
				canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("no image"))), "image/png"),
			);
			const bytes = new Uint8Array(await blob.arrayBuffer());
			let binary = "";
			for (const byte of bytes) binary += String.fromCharCode(byte);
			const ref = await store.api.uploadFile({
				name: `${bot.name} avatar.png`,
				mime: "image/png",
				kind: "attachment",
				botId: bot.id,
				data: btoa(binary),
			});
			onChange(ref.id);
		} catch {
			setError("That image could not be read.");
		} finally {
			setBusy(false);
		}
	};
	return (
		<div className="kb-settings__row">
			<Button
				variant="subtle"
				size="sm"
				disabled={busy}
				onClick={() => document.getElementById(`avatar-file-${bot.id}`)?.click()}
			>
				{busy ? "Uploading…" : bot.avatar.imageId ? "Change picture" : "Upload a picture"}
			</Button>
			{bot.avatar.imageId && (
				<Button variant="subtle" size="sm" onClick={() => onChange(undefined)}>
					Use the drawn face
				</Button>
			)}
			<input
				id={`avatar-file-${bot.id}`}
				type="file"
				accept="image/*"
				hidden
				onChange={(event) => void upload(event.target.files?.[0]).then(() => (event.target.value = ""))}
			/>
			{error && (
				<p className="kb-settings__hint" role="alert">
					{error}
				</p>
			)}
		</div>
	);
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
	return (
		<section className="kb-settings__field">
			<div className="kb-settings__label">{label}</div>
			{hint && <p className="kb-settings__hint">{hint}</p>}
			{children}
		</section>
	);
}
