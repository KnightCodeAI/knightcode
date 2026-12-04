// The look of who has the bot's screen, drawn over it (its frame's screen box) and never taking a click: the WebGL
// effect of agent-effect.ts, fed the mode and the bot's pointer. Where WebGL is missing, a CSS edge glow and wash stand
// in. It draws only while something shows or changes, and not in a hidden tab.
import { useEffect, useRef, useState } from "react";
import { type BotCursor as Cursor, cursorKey } from "../state/cursor.ts";
import { useStore } from "../state/store.ts";
import type { ControlMode } from "./agent-control.ts";
import { AgentEffect, Glide } from "./agent-effect.ts";

const SCREEN = { width: 1280, height: 800 };

export function AgentLayer({ botId, mode, compact }: { botId: string; mode: ControlMode; compact?: boolean }) {
	const store = useStore();
	const canvas = useRef<HTMLCanvasElement>(null);
	const effect = useRef<AgentEffect | undefined>(undefined);
	const wake = useRef<() => void>(() => undefined);
	const [drawn, setDrawn] = useState(false);
	const fine = compact ?? false;

	useEffect(() => {
		const element = canvas.current;
		if (!element) return;
		const made = AgentEffect.create(element, fine);
		if (!made) return;
		effect.current = made;
		setDrawn(true);
		made.fit();
		const glide = new Glide();
		let frame = 0;
		let running = false;
		const tick = (now: number) => {
			const target = store.peek<Cursor>(cursorKey(botId));
			if (target) glide.go(target.x, target.y, now);
			const place = glide.place(now);
			const box = element.getBoundingClientRect();
			if (place) made.pointer((place.x / SCREEN.width) * box.width, (place.y / SCREEN.height) * box.height);
			if (!document.hidden) made.draw(now);
			if (made.busy(now)) frame = requestAnimationFrame(tick);
			else running = false;
		};
		wake.current = () => {
			if (running) return;
			running = true;
			frame = requestAnimationFrame(tick);
		};
		const observer = new ResizeObserver(() => {
			made.fit();
			wake.current();
		});
		observer.observe(element);
		const shown = () => !document.hidden && wake.current();
		document.addEventListener("visibilitychange", shown);
		return () => {
			cancelAnimationFrame(frame);
			observer.disconnect();
			document.removeEventListener("visibilitychange", shown);
			effect.current = undefined;
			wake.current = () => undefined;
		};
	}, [botId, fine, store]);

	useEffect(() => {
		effect.current?.setMode(mode, performance.now());
		wake.current();
	}, [mode, drawn]);

	return (
		<div
			className="kb-agent"
			data-mode={mode}
			data-compact={fine || undefined}
			data-gl={drawn || undefined}
			aria-hidden="true"
		>
			<span className="kb-agent__tint" />
			<canvas ref={canvas} className="kb-agent__canvas" />
			<span className="kb-agent__glow" />
		</div>
	);
}
