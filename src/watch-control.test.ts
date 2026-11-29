import { describe, expect, it } from "vitest";
import { describeExit, describeStack, formatStamp, isWatchCommand } from "./watch-control.js";

const cli = "/work/import/dist/index.js";

describe("isWatchCommand", () => {
	it("recognizes the watcher", () => {
		expect(isWatchCommand(`/bin/node ${cli} --watch`, cli)).toBe(true);
	});
	it("ignores the control commands", () => {
		expect(isWatchCommand(`/bin/node ${cli} --watch-status`, cli)).toBe(false);
		expect(isWatchCommand(`/bin/node ${cli} --watch-restart`, cli)).toBe(false);
	});
	it("ignores one-off imports and other programs", () => {
		expect(isWatchCommand(`/bin/node ${cli}`, cli)).toBe(false);
		expect(isWatchCommand("/bin/node other.js --watch", cli)).toBe(false);
	});
});

describe("describeStack", () => {
	it("describes each state", () => {
		expect(describeStack({ stack: "none", photos: 0 })).toBe("no stack open");
		expect(describeStack({ stack: "pending", photos: 0 })).toMatch(/waiting for its first photo/);
		expect(describeStack({ stack: "stack-057", photos: 3 })).toBe("stack-057 is open with 3 photo(s)");
	});
});

describe("formatStamp", () => {
	it("uses the full local date", () => {
		expect(formatStamp(new Date(2026, 0, 2, 3, 4, 5))).toBe("2026-01-02 03:04:05");
	});
});

describe("describeExit", () => {
	const base = { version: "1.2.3", forced: false, code: 0 };
	it("names the signal", () => {
		expect(describeExit({ ...base, signal: "SIGTERM" })).toBe("watcher v1.2.3 stopped: received SIGTERM");
		expect(describeExit({ ...base, signal: "SIGINT", forced: true, code: 130 })).toMatch(/SIGINT, then a second signal/);
	});
	it("reports errors and other exits", () => {
		expect(describeExit({ ...base, code: 1, error: new Error("boom") })).toMatch(/error: boom/);
		expect(describeExit({ ...base, code: 1 })).toMatch(/exit code 1/);
	});
});
