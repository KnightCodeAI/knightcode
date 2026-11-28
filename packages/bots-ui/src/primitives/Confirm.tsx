// A question before an action that cannot be taken back: what goes and what that affects, then Cancel and the action.
import { type ReactNode, useRef, useState } from "react";
import { Button } from "./Button.tsx";
import { Dialog } from "./Dialog.tsx";

/** Asks before `onConfirm` runs; closes when it succeeds, and says what went wrong when it fails. */
export function Confirm({
	title,
	action,
	pending,
	danger,
	onConfirm,
	onClose,
	children,
}: {
	title: string;
	/** The action button's label ("Delete", "Disconnect"). */
	action: string;
	/** The label while it runs ("Deleting…"). */
	pending: string;
	/** An action that cannot be undone: its label is drawn in the danger colour. */
	danger?: boolean;
	onConfirm: () => Promise<unknown>;
	onClose: () => void;
	children: ReactNode;
}) {
	const [busy, setBusy] = useState(false);
	const cancel = useRef<HTMLButtonElement>(null);
	const [problem, setProblem] = useState<string>();
	const confirm = async () => {
		setBusy(true);
		setProblem(undefined);
		try {
			await onConfirm();
			onClose();
		} catch (cause) {
			setProblem(cause instanceof Error ? cause.message : "That did not work. Try again.");
			setBusy(false);
		}
	};
	return (
		<Dialog
			open
			// While it runs the dialog stays: closing it would look like a cancel that did not happen.
			onOpenChange={(open) => !open && !busy && onClose()}
			title={title}
			width={420}
			// Cancel takes the focus, so an Enter pressed by habit never confirms.
			onOpenAutoFocus={(event) => {
				event.preventDefault();
				cancel.current?.focus();
			}}
			footer={
				<>
					<Button ref={cancel} variant="secondary" disabled={busy} onClick={onClose}>
						Cancel
					</Button>
					<Button
						variant={danger ? "secondary" : "primary"}
						className={danger ? "kb-button--danger" : undefined}
						disabled={busy}
						onClick={() => void confirm()}
					>
						{busy ? pending : action}
					</Button>
				</>
			}
		>
			<div className="kb-dialog__body kb-settings">
				<p className="kb-clear-chat__text">{children}</p>
				{problem && (
					<p className="kb-server-status" data-state="error" role="alert">
						{problem}
					</p>
				)}
			</div>
		</Dialog>
	);
}
