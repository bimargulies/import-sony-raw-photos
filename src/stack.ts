import { localIsoDate } from "./naming.js";

/** A gap this long across a date change means an open stack was forgotten, not shot past midnight. */
export const ABANDONED_STACK_GAP_MS = 60 * 60_000;

function captureMs(captured: string): number {
	return Date.parse(`${captured.slice(0, 10).replaceAll(":", "-")}T${captured.slice(11, 19)}`);
}

export interface StackFrame {
	captured: string;
	/** The file's modification time: when a marker was written, or a photo downloaded from the camera. */
	deliveredMs: number;
	marker: boolean;
}

/**
 * Was the stack whose latest frame is `last` left open on an earlier day than `next`? A marker's capture
 * time is not when it was shot: the capture app stamps it just after the previous photo, which may be days
 * old. So if either frame is a marker, compare delivery times; two photos compare by the camera's clock.
 */
export function stackLeftOpen(last: StackFrame, next: StackFrame): boolean {
	if (!last.marker && !next.marker) return stackAbandoned(last.captured, next.captured);
	return (
		localIsoDate(new Date(last.deliveredMs)) !== localIsoDate(new Date(next.deliveredMs)) &&
		next.deliveredMs - last.deliveredMs >= ABANDONED_STACK_GAP_MS
	);
}

/**
 * Should an open stack be abandoned rather than continued by this capture? Times are
 * "YYYY:MM:DD HH:MM:SS.sss". True for a later calendar day at least an hour after the stack's last frame.
 */
export function stackAbandoned(last: string, next: string): boolean {
	return last.slice(0, 10) !== next.slice(0, 10) && captureMs(next) - captureMs(last) >= ABANDONED_STACK_GAP_MS;
}
