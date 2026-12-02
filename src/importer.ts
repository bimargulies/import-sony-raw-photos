import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { Counter, DEFAULT_COUNTER_FILE } from "./counter.js";
import { copyCrop } from "./crop.js";
import { copyDescription, findSidecars } from "./description.js";
import { detectBlackFrame } from "./blackframe.js";
import { checkComplete } from "./completeness.js";
import { PendingRemovals } from "./removal.js";
import { type StackFrame, stackLeftOpen } from "./stack.js";
import type { StackStatus } from "./watch-control.js";
import {
	DEFAULT_SIDECAR_PREFIX,
	DEFAULT_SIDECAR_WAIT_MS,
	earliest,
	expectsSidecar,
	sidecarSaysMarker,
	splitAtBarrier,
	waitedMs,
} from "./sidecar-wait.js";
import { exifDateToIso, formatName, formatStackName, localIsoDate } from "./naming.js";

const run = promisify(execFile);

export interface ImportOptions {
	source: string;
	dest: string;
	dryRun: boolean;
	keepOriginals: boolean;
	/** Skip files modified more recently than this (still being delivered). */
	minAgeMs: number;
	/** Also require a file's size and mtime to be unchanged for this long across scans. */
	settleMs?: number;
	/** Don't retry a failed file again until it changes or this long has passed. */
	retryMs?: number;
	/**
	 * Files whose name starts with this (default "CAP-") must have a sidecar .xmp before they are
	 * imported; "" turns the wait off. See sidecar-wait.ts.
	 */
	sidecarPrefix?: string;
	/** How long to wait for a sidecar before importing without it (default 30 minutes). */
	sidecarWaitMs?: number;
	/** Give up on a file whose header says it's incomplete once it has not changed for this long (default 10 min). */
	incompleteGiveUpMs?: number;
	/** Log each new / growing / ready file (for watch mode). */
	verbose?: boolean;
	/** File holding the last sequence number used. */
	counterFile?: string;
	/** File holding the last stack number used (default: "stack-counter" beside the counter file). */
	stackCounterFile?: string;
	log?: (msg: string) => void;
	/** Called for conditions the user should see (e.g. an empty stack); watch mode shows a popup. */
	warn?: (msg: string) => void;
	/** Called after each scan that handled files, so watch mode can publish whether a stack is open. */
	onStackState?: (state: StackStatus) => void;
}

export interface ImportResult {
	imported: number;
	skipped: number;
	failed: number;
}

interface Candidate {
	file: string;
	captured: string; // "YYYY:MM:DD HH:MM:SS.sss" — sorts lexically
	width?: number;
	height?: number;
	blackFrame?: boolean;
	deliveredMs: number;
}

async function findArws(dir: string, out: string[] = []): Promise<string[]> {
	for (const e of await fs.readdir(dir, { withFileTypes: true })) {
		if (e.name.startsWith(".")) continue;
		const p = path.join(dir, e.name);
		if (e.isDirectory()) await findArws(p, out);
		else if (e.isFile() && /\.arw$/i.test(e.name)) out.push(p);
	}
	return out;
}

async function readCapture(file: string): Promise<Candidate> {
	const { stdout } = await run("exiftool", [
		"-json",
		"-DateTimeOriginal",
		"-SubSecTimeOriginal",
		"-ImageWidth",
		"-ImageHeight",
		file,
	]);
	const row = JSON.parse(stdout)[0] as {
		DateTimeOriginal?: string;
		SubSecTimeOriginal?: string | number;
		ImageWidth?: number;
		ImageHeight?: number;
	};
	if (!row.DateTimeOriginal || !exifDateToIso(row.DateTimeOriginal)) {
		throw new Error("no usable EXIF DateTimeOriginal");
	}
	const sub = String(row.SubSecTimeOriginal ?? "0").padEnd(3, "0");
	return {
		file,
		deliveredMs: (await fs.stat(file)).mtimeMs,
		captured: `${row.DateTimeOriginal}.${sub}`,
		width: row.ImageWidth,
		height: row.ImageHeight,
	};
}

function stackFrame(c: Candidate): StackFrame {
	return { captured: c.captured, deliveredMs: c.deliveredMs, marker: c.blackFrame === true };
}

/** dnglab can emit thousands of lines for a corrupt file; keep just the head. */
function firstLines(text: string, lines = 3, maxChars = 400): string {
	const head = text.split(/\r?\n/).filter(Boolean).slice(0, lines).join(" | ");
	return head.length > maxChars ? `${head.slice(0, maxChars)}…` : head;
}

/** Confirm the converted DNG is readable and matches its source before the source is deleted. */
async function verifyDng(dng: string, src: Candidate): Promise<void> {
	const { stdout } = await run("exiftool", ["-json", "-DateTimeOriginal", "-ImageWidth", "-ImageHeight", dng]);
	const row = JSON.parse(stdout)[0] as { DateTimeOriginal?: string; ImageWidth?: number; ImageHeight?: number };
	if (row.DateTimeOriginal !== src.captured.slice(0, 19)) throw new Error("DNG capture time doesn't match the source");
	if (src.width && src.height && (row.ImageWidth !== src.width || row.ImageHeight !== src.height)) {
		throw new Error(`DNG size ${row.ImageWidth}x${row.ImageHeight} doesn't match source ${src.width}x${src.height}`);
	}
}

interface Seen {
	size: number;
	mtimeMs: number;
	since: number;
}

/** Scans the source folder and imports whatever is ready. Keeps state between scans for watch mode. */
export class Importer {
	private seen = new Map<string, Seen>();
	private failed = new Map<string, { size: number; mtimeMs: number; at: number }>();
	/** Incomplete files we gave up on (and warned about), keyed by path; retried only if the file changes. */
	private gaveUp = new Map<string, { size: number; mtimeMs: number }>();
	/** Last "incomplete" message logged per file, so a waiting file doesn't log every scan. */
	private incompleteLogged = new Map<string, string>();
	/** Files we have said we are waiting for a sidecar for, and those we gave up on (warned once). */
	private sidecarLogged = new Set<string>();
	private sidecarGaveUp = new Set<string>();
	private holdLogged = "";
	private readonly log: (msg: string) => void;
	/** A marker frame was seen and the next imported photo starts a new stack. */
	private stackPending = false;
	/** Folder of the stack currently being filled; persists across scans so watch mode can continue it. */
	private stackDir: string | undefined;
	/** Photos imported into the current stack so far. */
	private stackPhotos = 0;
	/** The open stack's latest frame, to notice a stack left open overnight. */
	private stackLast: StackFrame | undefined;
	/** Imported originals whose delete failed; these are retried as deletes, never imported again. */
	private readonly removals: PendingRemovals;

	constructor(private readonly opts: ImportOptions) {
		this.log = opts.log ?? console.log;
		this.removals = new PendingRemovals(this.log, opts.warn, opts.incompleteGiveUpMs ?? 10 * 60_000);
	}

	stackState(): StackStatus {
		if (this.stackDir) return { stack: path.basename(this.stackDir), photos: this.stackPhotos };
		return { stack: this.stackPending ? "pending" : "none", photos: 0 };
	}

	/** Drop an open stack from an earlier day so the next marker opens a stack instead of closing it. */
	private abandonStaleStack(c: Candidate): void {
		const open = this.stackPending || this.stackDir !== undefined;
		const last = this.stackLast;
		if (!open || !last || !stackLeftOpen(last, stackFrame(c))) return;
		const name = this.stackDir ? path.basename(this.stackDir) : "A stack with no photos";
		const d = new Date(last.deliveredMs);
		const since = last.marker ? `${localIsoDate(d)} ${d.toTimeString().slice(0, 5)}` : last.captured.slice(0, 16);
		const msg = `${name} was left open from ${since} and has been closed. ${path.basename(c.file)} is being treated as outside it.`;
		this.log(`WARNING: ${msg}`);
		this.opts.warn?.(msg);
		this.stackPending = false;
		this.stackDir = undefined;
		this.stackPhotos = 0;
		this.stackLast = undefined;
	}

	async scan(now: Date = new Date()): Promise<ImportResult> {
		const { opts, log } = this;
		const result: ImportResult = { imported: 0, skipped: 0, failed: 0 };
		const t = now.getTime();
		const settleMs = opts.settleMs ?? 0;
		const retryMs = opts.retryMs ?? 5 * 60_000;

		await this.removals.retry(t);
		const all = await findArws(opts.source);
		const present = new Set(all);
		for (const k of [...this.seen.keys()]) if (!present.has(k)) this.seen.delete(k);
		for (const k of [...this.failed.keys()]) if (!present.has(k)) this.failed.delete(k);
		for (const k of [...this.gaveUp.keys()]) if (!present.has(k)) this.gaveUp.delete(k);
		for (const k of [...this.incompleteLogged.keys()]) if (!present.has(k)) this.incompleteLogged.delete(k);
		for (const k of [...this.sidecarLogged]) if (!present.has(k)) this.sidecarLogged.delete(k);
		for (const k of [...this.sidecarGaveUp]) if (!present.has(k)) this.sidecarGaveUp.delete(k);
		const giveUpMs = opts.incompleteGiveUpMs ?? 10 * 60_000;
		const sidecarPrefix = opts.sidecarPrefix ?? DEFAULT_SIDECAR_PREFIX;
		const sidecarWaitMs = opts.sidecarWaitMs ?? DEFAULT_SIDECAR_WAIT_MS;
		/** Capture times of files still waiting for their sidecar: nothing captured after them is imported yet. */
		const holdTimes: string[] = [];

		let candidates: Candidate[] = [];
		for (const file of all) {
			if (this.removals.has(file)) continue; // already imported; only its delete is outstanding
			try {
				const st = await fs.stat(file);
				const prev = this.seen.get(file);
				if (!prev || prev.size !== st.size || prev.mtimeMs !== st.mtimeMs) {
					this.seen.set(file, { size: st.size, mtimeMs: st.mtimeMs, since: t });
					if (opts.verbose) {
						log(prev ? `growing: ${file} (${prev.size} -> ${st.size} bytes)` : `new file: ${file} (${st.size} bytes)`);
					}
				}
				const cur = this.seen.get(file)!;
				const f = this.failed.get(file);
				if (f && f.size === st.size && f.mtimeMs === st.mtimeMs && t - f.at < retryMs) continue;
				if (t - st.mtimeMs < opts.minAgeMs || t - cur.since < settleMs) {
					if (!opts.verbose) log(`skip (still being written?): ${file}`);
					result.skipped++;
					continue;
				}
				const gu = this.gaveUp.get(file);
				if (gu && gu.size === st.size && gu.mtimeMs === st.mtimeMs) continue;
				const comp = await checkComplete(file, st.size);
				if (!comp.complete) {
					const msg = `incomplete, waiting: ${file} (${comp.reason})`;
					if (this.incompleteLogged.get(file) !== msg) {
						this.incompleteLogged.set(file, msg);
						log(msg);
					}
					if (t - cur.since >= giveUpMs) {
						const mins = Math.round(giveUpMs / 60_000);
						const w = `giving up on ${file}: still incomplete (${comp.reason}) after ${mins} minutes without change. It was left in place; re-copy it if it is truncated.`;
						log(`WARNING: ${w}`);
						opts.warn?.(w);
						this.gaveUp.set(file, { size: st.size, mtimeMs: st.mtimeMs });
					}
					result.skipped++;
					continue;
				}
				this.incompleteLogged.delete(file);

				// Files from the capture app come with a sidecar .xmp written after the ARW. On a slow share the
				// ARW can appear first, so wait for it (a long time), holding back anything captured after.
				const expects = expectsSidecar(file, sidecarPrefix);
				const sidecars = expects ? await findSidecars(file) : [];
				if (expects && sidecars.length === 0) {
					const waited = waitedMs(t, cur.since, st.mtimeMs);
					if (waited < sidecarWaitMs) {
						holdTimes.push((await readCapture(file)).captured);
						if (!this.sidecarLogged.has(file)) {
							this.sidecarLogged.add(file);
							log(`waiting for sidecar (up to ${Math.round(sidecarWaitMs / 60_000)} min): ${file}`);
						}
						result.skipped++;
						continue;
					}
					if (!this.sidecarGaveUp.has(file)) {
						this.sidecarGaveUp.add(file);
						const w = `no sidecar for ${path.basename(file)} after ${Math.round(sidecarWaitMs / 60_000)} minutes; importing it without a description.`;
						log(`WARNING: ${w}`);
						opts.warn?.(w);
					}
				}
				this.sidecarLogged.delete(file);

				if (opts.verbose) log(`stable, importing: ${file}`);
				const cand = await readCapture(file);
				if (sidecars.length > 0 && (await sidecarSaysMarker(sidecars))) {
					cand.blackFrame = true; // the sidecar says so: no need to judge the picture
				} else {
					try {
						cand.blackFrame = await detectBlackFrame(file);
					} catch (err) {
						log(`black frame check failed for ${file}, treating as a photo: ${(err as Error).message}`);
					}
				}
				candidates.push(cand);
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code === "ENOENT") continue; // vanished mid-scan
				log(`FAILED ${file}: ${(err as Error).message}`);
				await this.remember(file);
				result.failed++;
			}
		}
		candidates.sort((a, b) => a.captured.localeCompare(b.captured) || a.file.localeCompare(b.file));
		const { ready, held } = splitAtBarrier(candidates, earliest(holdTimes));
		candidates = ready;
		if (held.length > 0) {
			result.skipped += held.length;
			const msg = `holding back ${held.length} file(s) captured after one that is waiting for its sidecar`;
			if (msg !== this.holdLogged) {
				this.holdLogged = msg;
				log(msg);
			}
		} else {
			this.holdLogged = "";
		}
		if (candidates.length === 0) {
			if (!opts.verbose) log("Nothing to import.");
			return result;
		}

		const folder = path.join(opts.dest, localIsoDate(now));
		const counter = new Counter(opts.counterFile ?? DEFAULT_COUNTER_FILE);
		let seq = await counter.last();
		const stackCounter = new Counter(
			opts.stackCounterFile ?? path.join(path.dirname(opts.counterFile ?? DEFAULT_COUNTER_FILE), "stack-counter"),
		);
		let stackSeq = await stackCounter.last();
		const partialDir = path.join(folder, `.partial-${process.pid}`);

		for (const c of candidates) {
			this.abandonStaleStack(c);
			if (c.blackFrame) {
				// Markers come in open/close pairs: the first opens a stack, the next closes it.
				const closing = this.stackPending || this.stackDir !== undefined;
				if (closing && this.stackPhotos === 0) {
					const msg = `empty stack: a marker frame closed a stack with no photos in it (${c.file}). A photo may have been mistaken for a marker, or a marker was shot by accident.`;
					log(`WARNING: ${msg}`);
					opts.warn?.(msg);
				}
				this.stackPending = !closing;
				this.stackDir = undefined;
				this.stackPhotos = 0;
				this.stackLast = closing ? undefined : stackFrame(c);
				if (opts.dryRun) {
					log(`would drop marker frame ${c.file} (${closing ? "closes" : "opens"} a stack)`);
				} else {
					// The marker has now counted, so a failed delete must not let it be counted again.
					if (!opts.keepOriginals) await this.removals.removeOrRemember(c.file, t);
					log(`marker frame, ${closing ? "closing the stack" : "starting a new stack"}: ${c.file}`);
				}
				result.imported++;
				continue;
			}
			let destDir = folder;
			if (this.stackPending) {
				stackSeq++;
				this.stackPending = false;
				this.stackDir = path.join(folder, formatStackName(stackSeq));
			}
			if (this.stackDir) destDir = this.stackDir;
			const name = formatName(exifDateToIso(c.captured)!, seq + 1);
			const target = path.join(destDir, name);
			if (opts.dryRun) {
				log(`would import ${c.file} -> ${target}`);
				seq++;
				if (destDir !== folder) this.stackPhotos++;
				result.imported++;
				continue;
			}
			try {
				await fs.mkdir(partialDir, { recursive: true });
				const tmp = path.join(partialDir, name);
				await run("dnglab", ["convert", c.file, tmp]);
				const st = await fs.stat(tmp);
				if (st.size === 0) throw new Error("converter produced an empty file");
				// dnglab drops the description; carry it over from the sidecar .xmp (or the ARW's own fields).
				const desc = await copyDescription(c.file, tmp);
				if (desc) log(`description for ${name} from ${path.basename(desc.source)}`);
				// dnglab drops the camera's crop too; the capture app puts the crop to use (the camera's, or 4x5) in the sidecar.
				const crop = await copyCrop(c.file, tmp);
				if (crop) {
					const { top, left, bottom, right } = crop.crop;
					log(`crop for ${name} from ${path.basename(crop.source)}: top ${top} left ${left} bottom ${bottom} right ${right}`);
				}
				await verifyDng(tmp, c);
				await fs.mkdir(destDir, { recursive: true });
				await fs.rename(tmp, target);
				seq++;
				await counter.commit(seq);
				if (destDir !== folder) {
					await stackCounter.commit(stackSeq);
					this.stackPhotos++;
					this.stackLast = stackFrame(c);
				}
				// The DNG is in place, so from here a failure must not import this file again.
				if (!opts.keepOriginals) await this.removals.removeOrRemember(c.file, t);
				log(`${c.file} -> ${target}`);
				result.imported++;
			} catch (err) {
				const e = err as Error & { stderr?: string };
				log(`FAILED ${c.file}: ${firstLines(e.stderr?.trim() || e.message)}`);
				await this.remember(c.file);
				result.failed++;
			}
		}
		await fs.rm(partialDir, { recursive: true, force: true });
		opts.onStackState?.(this.stackState());
		return result;
	}

	private async remember(file: string): Promise<void> {
		try {
			const st = await fs.stat(file);
			this.failed.set(file, { size: st.size, mtimeMs: st.mtimeMs, at: Date.now() });
		} catch {
			/* gone */
		}
	}
}

export function importPhotos(opts: ImportOptions): Promise<ImportResult> {
	return new Importer(opts).scan();
}
