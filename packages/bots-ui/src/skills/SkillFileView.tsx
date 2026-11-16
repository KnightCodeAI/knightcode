// One file of a skill, over its editor: text to read and change, an image to look at, anything else to download. A new
// text file starts here too, with its path to fill in. Changes are kept with the skill's other edits until it is saved.
import type { SkillFileUpload } from "@knightcode/bots-protocol";
import { Download } from "../icons/index.ts";
import { useEffect, useMemo, useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Input, Textarea } from "../primitives/Input.tsx";
import { decodeText, fromBase64, imageType, lookOf, pathProblem, sizeText, uploadBytes } from "./skill-files.ts";

/** What the view shows: the bytes when they are here, else how to fetch them. */
export type FileSource = { upload: SkillFileUpload } | { load: () => Promise<{ text?: string; base64?: string }> };

export function SkillFileView({
	path,
	source,
	readOnly,
	taken,
	onSave,
	onClose,
}: {
	/** Undefined for a new text file. */
	path?: string;
	source?: FileSource;
	readOnly: boolean;
	/** Paths the skill already has: a new file may not take one. */
	taken: readonly string[];
	onSave: (upload: SkillFileUpload) => void;
	onClose: () => void;
}) {
	const [bytes, setBytes] = useState<Uint8Array | undefined>(
		source && "upload" in source ? uploadBytes(source.upload) : path ? undefined : new Uint8Array(),
	);
	const [problem, setProblem] = useState<string>();
	const [name, setName] = useState("references/");
	const [text, setText] = useState<string>();
	useEffect(() => {
		if (!source || !("load" in source)) return;
		let live = true;
		source
			.load()
			.then(
				(file) =>
					live &&
					setBytes(file.text !== undefined ? new TextEncoder().encode(file.text) : fromBase64(file.base64 ?? "")),
			)
			.catch(
				(error: unknown) => live && setProblem(error instanceof Error ? error.message : "The file could not be read."),
			);
		return () => {
			live = false;
		};
	}, [source]);
	const original = useMemo(() => (bytes ? decodeText(bytes) : undefined), [bytes]);
	useEffect(() => setText(original), [original]);
	const isNew = path === undefined;
	const shownPath = isNew ? name.trim() : path;
	const look = lookOf(shownPath);
	const isText = bytes !== undefined && original !== undefined && look !== "image";
	const [imageUrl, setImageUrl] = useState<string>();
	// Made and revoked in one effect, so a remount (React's strict mode) never shows a revoked address.
	useEffect(() => {
		if (!bytes || look !== "image") return setImageUrl(undefined);
		const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: imageType(shownPath) }));
		setImageUrl(url);
		return () => URL.revokeObjectURL(url);
	}, [bytes, look, shownPath]);
	const nameProblem = isNew
		? (pathProblem(name) ?? (taken.includes(name.trim()) ? "The skill already has a file at that path." : undefined))
		: undefined;
	const changed = isNew ? Boolean(name.trim()) : isText && text !== original;
	const download = () => {
		if (!bytes) return;
		const link = document.createElement("a");
		link.href = URL.createObjectURL(new Blob([bytes as BlobPart]));
		link.download = shownPath.split("/").pop() || "file";
		link.click();
		setTimeout(() => URL.revokeObjectURL(link.href), 1_000);
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={isNew ? "New file" : (path.split("/").pop() ?? path)}
			width={640}
			footer={
				<>
					{!isNew && bytes && (
						<Button variant="secondary" onClick={download}>
							<Download size={14} /> Download
						</Button>
					)}
					<span className="kb-create__spacer" />
					<Button variant="secondary" onClick={onClose}>
						{readOnly || !changed ? "Close" : "Cancel"}
					</Button>
					{!readOnly && (isNew || isText) && (
						<Button
							variant="primary"
							disabled={!changed || Boolean(nameProblem)}
							onClick={() => {
								onSave({ path: shownPath, content: text ?? "" });
								onClose();
							}}
						>
							{isNew ? "Add file" : "Keep changes"}
						</Button>
					)}
				</>
			}
		>
			<div className="kb-dialog__body kb-settings kb-skill-file">
				{isNew ? (
					<label className="kb-settings__field">
						<span className="kb-settings__label">Path</span>
						<Input
							aria-label="File path"
							value={name}
							autoFocus
							onChange={(event) => setName(event.target.value)}
							placeholder="references/notes.md"
						/>
						<span
							className={
								nameProblem && name.trim() !== "references/"
									? "kb-create__error kb-skill-file__problem"
									: "kb-settings__hint"
							}
						>
							{nameProblem && name.trim() !== "references/"
								? nameProblem
								: "references/ for notes the bot reads, scripts/ for code it runs."}
						</span>
					</label>
				) : (
					<p className="kb-skill-file__meta">
						<span className="kb-skill-file__path">{path}</span>
						{bytes && <span>{sizeText(bytes.byteLength)}</span>}
					</p>
				)}
				{problem && (
					<p className="kb-create__error kb-skill-file__problem" role="alert">
						{problem}
					</p>
				)}
				{!problem && !bytes && <p className="kb-settings__hint">Loading…</p>}
				{imageUrl && <img className="kb-skill-file__image" src={imageUrl} alt={shownPath} />}
				{bytes && (isText || isNew) && (
					<Textarea
						aria-label="File contents"
						className={look === "code" ? "kb-skill-file__text kb-skill-file__text--code" : "kb-skill-file__text"}
						rows={16}
						spellCheck={look !== "code"}
						value={text ?? ""}
						readOnly={readOnly}
						onChange={(event) => setText(event.target.value)}
					/>
				)}
				{bytes && !isText && !isNew && look !== "image" && (
					<p className="kb-skill-file__binary">
						This file is not text, so it is not shown here. The bot gets it as it is.
					</p>
				)}
			</div>
		</Dialog>
	);
}
