// Teach a task in the full view (measured from the reference): before recording, a banner offers Start recording;
// while recording, a bar says the bot is watching, with Stop & save (the elapsed time) and Discard.
import { X } from "../icons/index.ts";
import { useEffect, useState } from "react";
import { RecordMark } from "../chat/Composer.tsx";
import { useStore } from "../state/store.ts";
import { recordingTime, startRecording, stopRecording } from "./teach.ts";

/** The banner before recording. */
export function TeachBanner({
	botId,
	name,
	onStarted,
	onDismiss,
}: {
	botId: string;
	name: string;
	onStarted: () => void;
	onDismiss: () => void;
}) {
	const store = useStore();
	const [starting, setStarting] = useState(false);
	return (
		<div className="kb-teach-banner">
			<span className="kb-teach-banner__text">
				Record yourself doing a task. {name} learns the steps and can run them again on its own.
			</span>
			<button
				type="button"
				className="kb-teach-record"
				disabled={starting}
				onClick={() => {
					setStarting(true);
					void startRecording(store, botId)
						.then(onStarted)
						.finally(() => setStarting(false));
				}}
			>
				<RecordMark />
				Start recording
			</button>
			<button type="button" className="kb-teach-dismiss" aria-label="Dismiss" onClick={onDismiss}>
				<X size={16} strokeWidth={1.75} aria-hidden="true" />
			</button>
		</div>
	);
}

/** The bar while recording; Stop & save drafts the skill into the chat and closes the full view. */
export function RecordingBar({ startedAt, name, onSaved }: { startedAt: number; name: string; onSaved: () => void }) {
	const store = useStore();
	const time = useElapsed(startedAt);
	return (
		<div className="kb-teach-recording">
			<div className="kb-teach-recording__bar">
				<span className="kb-teach-recording__text" role="status">
					{name} is watching and learning
				</span>
				<button
					type="button"
					className="kb-teach-stop"
					aria-label="Stop and save recording"
					onClick={() => {
						void stopRecording(store, true);
						onSaved();
					}}
				>
					<StopMark />
					{time}
				</button>
				<button
					type="button"
					className="kb-teach-discard"
					aria-label="Discard recording"
					onClick={() => void stopRecording(store, false)}
				>
					<X size={16} strokeWidth={1.75} aria-hidden="true" />
				</button>
			</div>
		</div>
	);
}

/** m:ss since `startedAt`, ticking each second. */
export function useElapsed(startedAt: number): string {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, []);
	return recordingTime(startedAt, now);
}

function StopMark() {
	return (
		<svg width={14} height={14} viewBox="0 0 14 14" aria-hidden="true">
			<rect x={3} y={3} width={8} height={8} rx={1.5} fill="currentColor" />
		</svg>
	);
}
