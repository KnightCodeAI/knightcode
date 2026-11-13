// Backup models: an ordered list every bot falls back through when its own model does not answer (an outage, a rate
// limit, no credit). The chat says when a backup answered; the bot's own model stays its setting.
import { ArrowDown, ArrowUp, X } from "lucide-react";
import { modelKey, modelLabel, useModels } from "../bot/ModelPicker.tsx";
import { Select } from "../primitives/Select.tsx";
import { useResource, useStore } from "../state/store.ts";
import { SettingsCard, SettingsRow, SettingsSection } from "./parts.tsx";

const KEY = "backup-models";
const MAX = 5;

export function BackupModels() {
	const store = useStore();
	const models = useModels();
	const { data } = useResource(KEY, (api) => api.getBackupModels({}));
	const backups = data?.models ?? [];
	// Nothing to fall back to with fewer than two models.
	if (models.length < 2) return null;
	const save = async (next: { provider: string; modelId: string }[]) => {
		store.set(KEY, () => ({ models: next }));
		await store.api.setBackupModels({ models: next });
		store.reload(KEY);
	};
	const move = (index: number, by: number) => {
		const next = [...backups];
		const [item] = next.splice(index, 1);
		next.splice(index + by, 0, item!);
		void save(next);
	};
	const nameOf = (model: { provider: string; modelId: string }) =>
		models.find((m) => modelKey(m) === modelKey(model))?.name ?? model.modelId;
	const rest = models.filter((m) => !backups.some((b) => modelKey(b) === modelKey(m)));
	return (
		<SettingsSection
			title="Backup models"
			hint="When a bot's model does not answer, it carries on with the first of these that does. The chat says so."
		>
			<SettingsCard>
				{backups.map((model, index) => (
					<SettingsRow
						key={modelKey(model)}
						title={
							<>
								<span className="kb-backup__rank">{index + 1}</span> {nameOf(model)}
							</>
						}
						hint={model.provider.startsWith("local-") ? "On your computer" : model.provider}
						control={
							<span className="kb-backup__actions">
								<button
									type="button"
									className="kb-hover-actions__button"
									aria-label={`Move ${nameOf(model)} up`}
									disabled={index === 0}
									onClick={() => move(index, -1)}
								>
									<ArrowUp size={14} />
								</button>
								<button
									type="button"
									className="kb-hover-actions__button"
									aria-label={`Move ${nameOf(model)} down`}
									disabled={index === backups.length - 1}
									onClick={() => move(index, 1)}
								>
									<ArrowDown size={14} />
								</button>
								<button
									type="button"
									className="kb-hover-actions__button"
									aria-label={`Remove ${nameOf(model)}`}
									onClick={() => void save(backups.filter((_, i) => i !== index))}
								>
									<X size={14} />
								</button>
							</span>
						}
					/>
				))}
				{backups.length < MAX && rest.length > 0 && (
					<SettingsRow
						title={backups.length === 0 ? "No backup yet" : "Add another"}
						hint={backups.length === 0 ? "Without one, a failed model stops the bot until you step in." : undefined}
						control={
							<Select
								label="Add a backup model"
								value="none"
								onValueChange={(key) => {
									const picked = rest.find((m) => modelKey(m) === key);
									if (picked) void save([...backups, { provider: picked.provider, modelId: picked.modelId }]);
								}}
								options={[
									{ value: "none", label: "Add a model" },
									...rest.map((m) => ({ value: modelKey(m), label: modelLabel(m) })),
								]}
							/>
						}
					/>
				)}
			</SettingsCard>
		</SettingsSection>
	);
}
