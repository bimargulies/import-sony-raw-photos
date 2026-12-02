import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { findSidecars } from "./description.js";

const run = promisify(execFile);

/**
 * The crop of a photo, as Camera Raw, Bridge and Lightroom store it in XMP (`crs:CropTop` and so on): fractions
 * 0..1 of the raw image's default crop area, measured on the sensor, before the photo's orientation is applied.
 *
 * The capture app (macro-capture-for-sony) writes one into each photo's sidecar: the camera's own aspect-ratio
 * crop, or its 4x5 frame when that was showing. dnglab keeps neither (it drops Sony's crop tags), so the crop is
 * written into the DNG afterwards. Only the sidecar is read; Sony's private crop tags in the ARW are not.
 */
export interface Crop {
	top: number;
	left: number;
	bottom: number;
	right: number;
	angle: number;
}

/** The tags read from a sidecar. */
export const CROP_TAGS = ["HasCrop", "CropTop", "CropLeft", "CropBottom", "CropRight", "CropAngle"] as const;

/** A crop from an exiftool JSON row (bare tag names), or undefined if there is none or it makes no sense. */
export function parseCrop(row: Record<string, unknown>): Crop | undefined {
	const has = row.HasCrop;
	if (has !== true && String(has).toLowerCase() !== "true") return undefined;
	const num = (k: string) => {
		const v = typeof row[k] === "string" ? Number(row[k]) : row[k];
		return typeof v === "number" && Number.isFinite(v) ? v : undefined;
	};
	const [top, left, bottom, right] = [num("CropTop"), num("CropLeft"), num("CropBottom"), num("CropRight")];
	if (top === undefined || left === undefined || bottom === undefined || right === undefined) return undefined;
	const inRange = [top, left, bottom, right].every((v) => v >= 0 && v <= 1);
	if (!inRange || top >= bottom || left >= right) return undefined;
	return { top, left, bottom, right, angle: num("CropAngle") ?? 0 };
}

/** Read the crop from a file (normally an `.xmp` sidecar) with exiftool. */
export async function readCrop(file: string): Promise<Crop | undefined> {
	const { stdout } = await run("exiftool", ["-json", "-n", ...CROP_TAGS.map((t) => `-XMP-crs:${t}`), file]);
	return parseCrop((JSON.parse(stdout)[0] ?? {}) as Record<string, unknown>);
}

/** exiftool arguments that write the crop into `dst`'s XMP, in place. */
export function writeCropArgs(crop: Crop, dst: string): string[] {
	return [
		"-overwrite_original",
		"-q",
		"-XMP-crs:HasCrop=True",
		`-XMP-crs:CropTop=${crop.top}`,
		`-XMP-crs:CropLeft=${crop.left}`,
		`-XMP-crs:CropBottom=${crop.bottom}`,
		`-XMP-crs:CropRight=${crop.right}`,
		`-XMP-crs:CropAngle=${crop.angle}`,
		dst,
	];
}

export interface CropResult {
	crop: Crop;
	/** The sidecar it came from. */
	source: string;
}

/**
 * Find the crop in the ARW's sidecar and write it into the DNG. Does nothing, leaving the DNG uncropped,
 * when there is no sidecar or it has no usable crop.
 */
export async function copyCrop(arw: string, dng: string): Promise<CropResult | undefined> {
	for (const sidecar of await findSidecars(arw)) {
		const crop = await readCrop(sidecar);
		if (crop) {
			await run("exiftool", writeCropArgs(crop, dng));
			return { crop, source: sidecar };
		}
	}
	return undefined;
}
