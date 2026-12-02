import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { copyCrop, parseCrop, readCrop, writeCropArgs } from "./crop.js";

const run = promisify(execFile);

describe("parseCrop", () => {
	const good = { HasCrop: true, CropTop: 0, CropLeft: 0.083333, CropBottom: 1, CropRight: 0.916667, CropAngle: 0 };
	it("reads a crop, with HasCrop as a boolean or text", () => {
		expect(parseCrop(good)).toEqual({ top: 0, left: 0.083333, bottom: 1, right: 0.916667, angle: 0 });
		expect(parseCrop({ ...good, HasCrop: "True", CropLeft: "0.25" })?.left).toBe(0.25);
		expect(parseCrop({ ...good, CropAngle: undefined })?.angle).toBe(0);
	});
	it("ignores a missing, switched-off or nonsensical crop", () => {
		expect(parseCrop({})).toBeUndefined();
		expect(parseCrop({ ...good, HasCrop: false })).toBeUndefined();
		expect(parseCrop({ ...good, CropRight: undefined })).toBeUndefined();
		expect(parseCrop({ ...good, CropRight: 1.5 })).toBeUndefined();
		expect(parseCrop({ ...good, CropLeft: 0.9, CropRight: 0.1 })).toBeUndefined();
		expect(parseCrop({ ...good, CropTop: "junk" })).toBeUndefined();
	});
});

describe("writeCropArgs", () => {
	it("writes all the crop settings into the file in place", () => {
		expect(writeCropArgs({ top: 0, left: 0.1, bottom: 1, right: 0.9, angle: 0 }, "x.dng")).toEqual([
			"-overwrite_original",
			"-q",
			"-XMP-crs:HasCrop=True",
			"-XMP-crs:CropTop=0",
			"-XMP-crs:CropLeft=0.1",
			"-XMP-crs:CropBottom=1",
			"-XMP-crs:CropRight=0.9",
			"-XMP-crs:CropAngle=0",
			"x.dng",
		]);
	});
});

describe("copyCrop (needs exiftool)", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await mkdtemp(path.join(tmpdir(), "crop-test-"));
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	/** A sidecar as the capture app writes it (crop settings as attributes). */
	const sidecar = (attrs: string) => `<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about="" xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/" ${attrs}/>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>
`;
	const cropAttrs =
		'crs:HasCrop="True" crs:CropTop="0.000000" crs:CropLeft="0.083333" crs:CropBottom="1.000000" crs:CropRight="0.916667" crs:CropAngle="0"';

	it("copies the sidecar's crop into the target file", async () => {
		await writeFile(path.join(dir, "CAP-0001.ARW"), "x");
		await writeFile(path.join(dir, "CAP-0001.xmp"), sidecar(cropAttrs));
		// An XMP file stands in for the DNG: exiftool writes the same XMP-crs tags into either.
		const target = path.join(dir, "out.xmp");
		await run("exiftool", ["-q", "-o", target, "-XMP-dc:Description=keep me"]);
		const result = await copyCrop(path.join(dir, "CAP-0001.ARW"), target);
		expect(result?.source).toBe(path.join(dir, "CAP-0001.xmp"));
		expect(await readCrop(target)).toEqual({ top: 0, left: 0.083333, bottom: 1, right: 0.916667, angle: 0 });
		const { stdout } = await run("exiftool", ["-s3", "-XMP-dc:Description", target]);
		expect(stdout.trim()).toBe("keep me");
	});

	it("leaves the target alone when the sidecar has no crop, or there is no sidecar", async () => {
		await writeFile(path.join(dir, "CAP-0002.ARW"), "x");
		await writeFile(path.join(dir, "CAP-0002.xmp"), sidecar(""));
		expect(await copyCrop(path.join(dir, "CAP-0002.ARW"), path.join(dir, "missing.dng"))).toBeUndefined();
		await writeFile(path.join(dir, "CAP-0003.ARW"), "x");
		expect(await copyCrop(path.join(dir, "CAP-0003.ARW"), path.join(dir, "missing.dng"))).toBeUndefined();
	});
});
