// Routine colours: each routine has its own on the calendar. Fourteen hues set far apart, in the order new routines get
// them, so neighbours differ and the first fourteen routines of an account never share one. The UI paints each with
// --kb-routine-<name>, which each theme shades for its own background.
import { Type } from "typebox";

export const ROUTINE_COLORS = [
	"blue",
	"orange",
	"violet",
	"green",
	"pink",
	"teal",
	"yellow",
	"red",
	"indigo",
	"lime",
	"magenta",
	"sky",
	"brown",
	"slate",
] as const;

export const RoutineColorSchema = Type.Enum(ROUTINE_COLORS);
export type RoutineColor = (typeof ROUTINE_COLORS)[number];

/** The colour a new routine takes: the first of ROUTINE_COLORS that the fewest of the account's routines have. */
export function freeRoutineColor(taken: readonly (string | undefined)[]): RoutineColor {
	const uses = new Map<string, number>();
	for (const color of taken) if (color) uses.set(color, (uses.get(color) ?? 0) + 1);
	let best: RoutineColor = ROUTINE_COLORS[0];
	for (const color of ROUTINE_COLORS) if ((uses.get(color) ?? 0) < (uses.get(best) ?? 0)) best = color;
	return best;
}
