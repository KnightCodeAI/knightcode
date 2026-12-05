// The look of who has the bot's screen, drawn on one WebGL canvas over it. Written for Bots from the reference's measured
// behaviour (its timings, sizes and rates), not from its code. Four parts, drawn in this order:
//   1. a dark grain: slowly warped noise that dims the page in soft patches (at most a quarter);
//   2. a field of white dots on an 8 px grid, lit by drifting noise and a ripple that travels up from the bottom, with
//      sparser, larger "bits" glinting among them, brighter towards the edges; dots near the bot's pointer light up
//      where it just was (a trail of its last 15 places, each fading);
//   3. a wide, soft glow around the edge and 4. a narrow bright one inside it, each rippling, in opposite directions.
// Two values drive it, each eased over its own time on the reference's curve: `control` (0 the bot, 1 the owner: the
// grain and dots fade out and the glow narrows to a thin line) over 700 ms, and `shown` (the whole look growing in from
// the edges, or shrinking back into them) over 900 ms. A change mid-way turns around from where it is.
import type { ControlMode } from "./agent-control.ts";

/** How long the bot-to-owner change takes. */
export const CONTROL_MS = 700;
/** How long the look takes to grow in from the edges, or go back into them. */
export const SHOW_MS = 900;
/** How many of the pointer's recent places light the dots behind it. */
export const TRAIL_POINTS = 15;

/** `cubic-bezier(x1, y1, x2, y2)` as a function of time's progress (0..1), solved by halving. */
export function cubicBezier(x1: number, y1: number, x2: number, y2: number): (q: number) => number {
	const along = (a: number, b: number, u: number) =>
		3 * (1 - u) * (1 - u) * u * a + 3 * (1 - u) * u * u * b + u * u * u;
	return (q) => {
		if (q <= 0) return 0;
		if (q >= 1) return 1;
		let low = 0;
		let high = 1;
		for (let step = 0; step < 20; step++) {
			const u = (low + high) / 2;
			if (along(x1, x2, u) < q) low = u;
			else high = u;
		}
		return along(y1, y2, (low + high) / 2);
	};
}

/** The reference's curve for a change of control. */
export const controlEase = cubicBezier(0.34, 0.69, 0.1, 1);
/** The pointer's glide: quick off the mark, settling softly. */
export const GLIDE_EASE = "cubic-bezier(0.2, 0, 0, 1)";
export const glideEase = cubicBezier(0.2, 0, 0, 1);

/** How long the pointer takes to glide `distance` screen pixels: 2 ms a pixel, between 120 and 420 ms. */
export function glideMs(distance: number): number {
	return Math.min(420, Math.max(120, Math.round(2 * distance)));
}

/** A value easing to its target; a new target starts from wherever the value is now. */
export class Tween {
	private from: number;
	private to: number;
	private at = Number.NEGATIVE_INFINITY;
	private readonly duration: number;
	private readonly ease: (q: number) => number;

	constructor(value: number, duration: number, ease: (q: number) => number = controlEase) {
		this.from = value;
		this.to = value;
		this.duration = duration;
		this.ease = ease;
	}

	get target(): number {
		return this.to;
	}

	/** Heads for `target`; `instant` jumps there (reduced motion). */
	set(target: number, now: number, instant = false): void {
		if (target === this.to && !instant) return;
		this.from = instant ? target : this.value(now);
		this.to = target;
		this.at = now;
	}

	value(now: number): number {
		const q = (now - this.at) / this.duration;
		if (q >= 1) return this.to;
		if (q <= 0) return this.from;
		return this.from + (this.to - this.from) * this.ease(q);
	}

	settled(now: number): boolean {
		return now - this.at >= this.duration;
	}
}

/**
 * The pointer's recent places, newest first, each with a weight that fades: a place is kept once the pointer has moved
 * more than `step` from the last one, its weight falls by 8% every 60th of a second, and it goes below 0.01.
 */
export class Trail {
	points: { x: number; y: number; w: number }[] = [];

	move(x: number, y: number, step = 6): void {
		const last = this.points[0];
		if (last && (x - last.x) ** 2 + (y - last.y) ** 2 <= step * step) return;
		this.points.unshift({ x, y, w: 1 });
		if (this.points.length > TRAIL_POINTS) this.points.length = TRAIL_POINTS;
	}

	fade(seconds: number): void {
		const keep = 0.92 ** (Math.min(Math.max(seconds, 0), 0.1) * 60);
		for (const point of this.points) point.w *= keep;
		this.points = this.points.filter((point) => point.w >= 0.01);
	}

	clear(): void {
		this.points = [];
	}
}

/**
 * What each mode looks like: who has control (null keeps it, so the look fades out as it was), whether the look shows,
 * and whether it is the asking amber. Watching shows nothing.
 */
export function effectTargets(mode: ControlMode): { control: number | null; shown: number; amber: number } {
	switch (mode) {
		case "agent":
			return { control: 0, shown: 1, amber: 0 };
		case "user":
			return { control: 1, shown: 1, amber: 0 };
		case "asking":
			return { control: 1, shown: 1, amber: 1 };
		case "watching":
			return { control: null, shown: 0, amber: 0 };
	}
}

const VERTEX = `
attribute vec2 aAt;
void main() { gl_Position = vec4(aAt, 0.0, 1.0); }
`;

const FRAGMENT = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform vec2 uSize;
uniform float uRatio;
uniform float uTime;
uniform float uControl;
uniform float uShown;
uniform float uAmber;
uniform float uDensity;
uniform vec2 uScroll;
uniform vec3 uAccent;
uniform vec3 uTrail[${TRAIL_POINTS}];

float hash(vec2 p) {
	vec3 q = fract(vec3(p.xyx) * 0.1031);
	q += dot(q, q.yzx + 33.33);
	return fract((q.x + q.y) * q.z);
}

float noise(vec2 p) {
	vec2 i = floor(p);
	vec2 f = fract(p);
	vec2 u = f * f * (3.0 - 2.0 * f);
	return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}

float fbm(vec2 p) {
	float total = 0.0;
	float amp = 0.5;
	for (int i = 0; i < 3; i++) {
		total += amp * noise(p);
		p = p * 2.03 + vec2(11.3, 7.7);
		amp *= 0.5;
	}
	return total / 0.875;
}

// How far inside a rounded box of this size the point is (negative outside it).
float inside(vec2 at, vec2 size, float radius) {
	vec2 q = abs(at - size * 0.5) - (size * 0.5 - radius);
	return radius - length(max(q, 0.0)) - min(max(q.x, q.y), 0.0);
}

void main() {
	vec2 px = vec2(gl_FragCoord.x, uSize.y * uRatio - gl_FragCoord.y) / uRatio;
	float shortSide = min(uSize.x, uSize.y);
	vec2 uv = px / uSize.y;
	float t = uTime;
	float live = (1.0 - uControl) * uShown;

	// The grain.
	// Patches of about 6 dots, so the grain reads as fine mottling rather than smoke.
	vec2 g = (floor(px / (6.0 * uDensity)) + 0.5) * 6.0 * uDensity / uSize.y * 9.0;
	vec2 warp = vec2(fbm(g * 0.3 + vec2(0.0, t * 0.19)), fbm(g * 0.3 + vec2(5.2, 1.3) - vec2(0.0, t * 0.19)));
	float n = fbm(g + 0.8 * warp);
	float dark = n < 0.5 ? mix(0.08, 0.0, smoothstep(0.25, 0.5, n)) : mix(0.0, 0.065, smoothstep(0.5, 0.78, n));
	dark += 0.05 * smoothstep(0.5, 1.0, px.y / uSize.y);
	vec4 color = vec4(0.0, 0.0, 0.0, dark * live);

	// The dots and bits.
	float spacing = 8.0 * uDensity;
	vec2 cell = floor(px / spacing);
	vec2 center = (cell + 0.5) * spacing;
	float d = length(px - center);
	vec2 cuv = center / uSize.y;
	float field = fbm(cuv * 2.6 + vec2(0.0, t * 0.5));
	float wave = 0.5 + 0.5 * sin(distance(cuv, vec2(0.51 * uSize.x / uSize.y, 1.0)) * 25.0 - t * 4.0);
	float m = mix(field, field * 0.55 + wave * 0.6, 0.7);
	float lit = smoothstep(0.2, 0.6, m);
	float glint = smoothstep(0.66, 0.76, m * (0.45 + hash(cell + floor(t * 1.5))));
	float edge = inside(px, uSize, 0.0) / shortSide;
	float emphasis = mix(1.0, 0.4, smoothstep(0.02, 0.3, edge));
	float trail = 0.0;
	float sigma = 16.0 * uDensity;
	for (int i = 0; i < ${TRAIL_POINTS}; i++) {
		vec2 off = center - uTrail[i].xy;
		trail += uTrail[i].z * exp(-dot(off, off) / (2.0 * sigma * sigma));
	}
	float small = 0.62 * uDensity + 0.25;
	float large = 0.9 * uDensity + 0.3;
	float dotA = (1.0 - smoothstep(small - 0.5, small + 0.5, d)) * (lit * emphasis * 0.55 + min(trail, 1.0) * 0.85);
	float bitA = (1.0 - smoothstep(large - 0.5, large + 0.5, d)) * glint * 0.35 * emphasis;
	float a = clamp(max(dotA, bitA), 0.0, 0.92) * live;
	color = vec4(vec3(a), a) + color * (1.0 - a);

	// The glow: wide and soft, narrow and bright, each rippling its own way; a thin line once the owner has control.
	float p = uControl;
	float unit = 5.0 * uDensity;
	float e = inside(px, uSize, 0.0);
	float outerW = max(0.001, (26.5 - 23.5 * p) * uShown * unit);
	float innerW = max(0.001, (8.0 - 5.0 * p) * uShown * unit * 0.4);
	float foot = smoothstep(0.45, 1.0, px.y / uSize.y);
	float waveO = 0.62 + 0.38 * sin((px.y + uScroll.x) / uSize.y * 7.54 + px.x / uSize.x * 2.4);
	float waveI = 0.7 + 0.3 * sin((px.y + uScroll.y) / uSize.y * 10.7 - px.x / uSize.x * 1.6);
	float outer = pow(1.0 - clamp(e / outerW, 0.0, 1.0), 2.6) * waveO * (0.38 + 0.3 * foot) * (1.0 - 0.6 * p);
	float inner = pow(1.0 - clamp(e / innerW, 0.0, 1.0), 1.6) * waveI * (0.7 - 0.2 * p);
	float line = (1.0 - smoothstep(0.6, 1.6, e)) * p * step(0.001, uShown);
	float breathe = mix(1.0, 0.72 + 0.28 * sin(t * 2.4), uAmber);
	float ga = clamp(outer + inner + line, 0.0, 0.92) * breathe;
	color = vec4(uAccent * ga, ga) + color * (1.0 - ga);
	gl_FragColor = color;
}
`;

const BLUE = [8 / 255, 128 / 255, 247 / 255];
const AMBER = [245 / 255, 158 / 255, 36 / 255];

const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The effect on one canvas. `create` gives undefined where WebGL is missing; the layer then falls back to CSS. */
export class AgentEffect {
	private readonly control = new Tween(0, CONTROL_MS);
	private readonly shown = new Tween(0, SHOW_MS);
	private readonly amber = new Tween(0, CONTROL_MS);
	private readonly trail = new Trail();
	private readonly uniforms: Record<string, WebGLUniformLocation | null> = {};
	private readonly still = reducedMotion();
	private readonly started = performance.now();
	private scroll = { outer: 0, inner: 0 };
	private last = 0;
	private width = 0;
	private height = 0;
	private ratio = 1;
	private readonly canvas: HTMLCanvasElement;
	private readonly gl: WebGLRenderingContext;
	private readonly density: number;

	private constructor(canvas: HTMLCanvasElement, gl: WebGLRenderingContext, density: number) {
		this.canvas = canvas;
		this.gl = gl;
		this.density = density;
		const program = gl.createProgram()!;
		for (const [type, source] of [
			[gl.VERTEX_SHADER, VERTEX],
			[gl.FRAGMENT_SHADER, FRAGMENT],
		] as const) {
			const shader = gl.createShader(type)!;
			gl.shaderSource(shader, source);
			gl.compileShader(shader);
			if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) ?? "shader");
			gl.attachShader(program, shader);
		}
		gl.linkProgram(program);
		if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? "program");
		gl.useProgram(program);
		const buffer = gl.createBuffer();
		gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
		// One triangle that covers the canvas.
		gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
		const at = gl.getAttribLocation(program, "aAt");
		gl.enableVertexAttribArray(at);
		gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
		for (const name of [
			"uSize",
			"uRatio",
			"uTime",
			"uControl",
			"uShown",
			"uAmber",
			"uDensity",
			"uScroll",
			"uAccent",
			"uTrail",
		])
			this.uniforms[name] = gl.getUniformLocation(program, name);
	}

	/** `compact` draws finer for the small frame. */
	static create(canvas: HTMLCanvasElement, compact: boolean): AgentEffect | undefined {
		let gl: WebGLRenderingContext | null = null;
		try {
			gl = canvas.getContext("webgl", { alpha: true, premultipliedAlpha: true, antialias: false, depth: false });
		} catch {
			return undefined;
		}
		if (!gl) return undefined;
		try {
			return new AgentEffect(canvas, gl, compact ? 0.72 : 1);
		} catch (error) {
			console.warn("agent effect:", error);
			return undefined;
		}
	}

	/** Heads for the look of `mode`. */
	setMode(mode: ControlMode, now: number): void {
		const target = effectTargets(mode);
		if (target.control !== null) this.control.set(target.control, now, this.still);
		this.shown.set(target.shown, now, this.still);
		this.amber.set(target.amber, now, this.still);
	}

	/** Where the bot's pointer is now, in the canvas's CSS pixels. */
	pointer(x: number, y: number): void {
		if (!this.still) this.trail.move(x, y, 6 * this.density);
	}

	/** Fits the canvas to its box. */
	fit(): void {
		const box = this.canvas.getBoundingClientRect();
		this.ratio = Math.min(1.5, window.devicePixelRatio || 1);
		this.width = box.width;
		this.height = box.height;
		this.canvas.width = Math.max(1, Math.round(box.width * this.ratio));
		this.canvas.height = Math.max(1, Math.round(box.height * this.ratio));
		this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
	}

	/** Whether another frame would differ: the look shows, moves, or is still changing. */
	busy(now: number): boolean {
		return this.shown.target > 0 || !this.shown.settled(now) || !this.control.settled(now);
	}

	/** Draws the frame for `now` (performance.now()). */
	draw(now: number): void {
		const gl = this.gl;
		const seconds = this.last ? (now - this.last) / 1000 : 0;
		this.last = now;
		const control = this.control.value(now);
		const shown = this.shown.value(now);
		if (!this.still) {
			this.trail.fade(seconds);
			// Each glow's ripple runs on from where it was; the narrow one the other way, and both slow once the owner has it.
			const unit = 5 * this.density;
			this.scroll.outer =
				(this.scroll.outer + (30 - 20 * control) * unit * Math.min(seconds, 0.1)) % (this.height || 1);
			this.scroll.inner =
				(this.scroll.inner - (40 - 25 * control) * unit * Math.min(seconds, 0.1)) % (this.height || 1);
		}
		const amber = this.amber.value(now);
		const u = this.uniforms;
		gl.clearColor(0, 0, 0, 0);
		gl.clear(gl.COLOR_BUFFER_BIT);
		if (shown <= 0.001) return;
		gl.uniform2f(u.uSize!, this.width, this.height);
		gl.uniform1f(u.uRatio!, this.ratio);
		gl.uniform1f(u.uTime!, this.still ? 1.2 : ((now - this.started) / 1000) % 600);
		gl.uniform1f(u.uControl!, control);
		gl.uniform1f(u.uShown!, shown);
		gl.uniform1f(u.uAmber!, amber);
		gl.uniform1f(u.uDensity!, this.density);
		gl.uniform2f(u.uScroll!, this.scroll.outer, this.scroll.inner);
		gl.uniform3f(
			u.uAccent!,
			BLUE[0]! + (AMBER[0]! - BLUE[0]!) * amber,
			BLUE[1]! + (AMBER[1]! - BLUE[1]!) * amber,
			BLUE[2]! + (AMBER[2]! - BLUE[2]!) * amber,
		);
		const trail = new Float32Array(TRAIL_POINTS * 3);
		this.trail.points.forEach((point, index) => trail.set([point.x, point.y, point.w], index * 3));
		gl.uniform3fv(u.uTrail!, trail);
		gl.drawArrays(gl.TRIANGLES, 0, 3);
	}
}

/** The pointer's place as it glides from one point to the next (screen pixels), as the drawn pointer does. */
export class Glide {
	private from: { x: number; y: number } | undefined;
	private to: { x: number; y: number } | undefined;
	private at = 0;
	private duration = 0;

	/** Starts gliding to (x, y) from wherever the pointer is now; the first point is jumped to. */
	go(x: number, y: number, now: number): void {
		if (this.to && this.to.x === x && this.to.y === y) return;
		const here = this.place(now) ?? { x, y };
		this.from = here;
		this.to = { x, y };
		this.at = now;
		this.duration = glideMs(Math.hypot(x - here.x, y - here.y));
	}

	place(now: number): { x: number; y: number } | undefined {
		if (!this.from || !this.to) return undefined;
		const k = glideEase(Math.min(1, (now - this.at) / this.duration));
		return { x: this.from.x + (this.to.x - this.from.x) * k, y: this.from.y + (this.to.y - this.from.y) * k };
	}
}
