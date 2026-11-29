import { describe, expect, it } from "vitest";
import { type StackFrame, stackAbandoned, stackLeftOpen } from "./stack.js";

describe("stackAbandoned", () => {
	it("abandons a stack left open overnight", () => {
		expect(stackAbandoned("2026:11:22 16:29:00.000", "2026:11:23 10:43:00.000")).toBe(true);
	});
	it("continues a stack shot across midnight", () => {
		expect(stackAbandoned("2026:11:22 23:59:30.000", "2026:11:23 00:00:30.000")).toBe(false);
	});
	it("continues a long stack on the same day", () => {
		expect(stackAbandoned("2026:11:23 08:00:00.000", "2026:11:23 18:00:00.000")).toBe(false);
	});
	it("ignores a frame captured earlier than the stack", () => {
		expect(stackAbandoned("2026:11:23 10:00:00.000", "2026:11:22 10:00:00.000")).toBe(false);
	});
});

describe("stackLeftOpen", () => {
	const frame = (captured: string, delivered: string, marker: boolean): StackFrame => ({
		captured,
		deliveredMs: new Date(delivered).getTime(),
		marker,
	});
	const yesterday = frame("2026:11:27 16:20:42.000", "2026-11-27T16:20:44", false);
	// Delivered today, but stamped just after the last photo, two days ago.
	const opener = frame("2026:11:27 16:20:42.002", "2026-11-29T09:24:46", true);
	const photo = frame("2026:11:29 09:25:05.000", "2026-11-29T09:25:07", false);

	it("keeps a stack whose opening marker carries an earlier day's time", () => {
		expect(stackLeftOpen(opener, photo)).toBe(false);
	});
	it("abandons yesterday's stack when today's marker is stamped yesterday", () => {
		expect(stackLeftOpen(yesterday, opener)).toBe(true);
	});
	it("abandons an empty stack really opened on an earlier day", () => {
		expect(stackLeftOpen({ ...opener, deliveredMs: yesterday.deliveredMs }, photo)).toBe(true);
	});
	it("compares two photos by capture time, however late they were delivered", () => {
		expect(stackLeftOpen(yesterday, photo)).toBe(true);
		expect(stackLeftOpen(yesterday, { ...yesterday, deliveredMs: photo.deliveredMs })).toBe(false);
	});
	it("keeps a stack across midnight, and ignores the camera clock when a marker is involved", () => {
		const m = frame("2026:11:28 22:00:00.000", "2026-11-28T23:59:30", true);
		expect(stackLeftOpen(m, frame("2026:11:29 01:00:30.000", "2026-11-29T00:00:30", false))).toBe(false);
	});
});
