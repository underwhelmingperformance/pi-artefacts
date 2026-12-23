import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { link, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import pMap from "p-map";
import type { Locator, Page } from "playwright-core";

interface Point {
	readonly x: number;
	readonly y: number;
	readonly click?: boolean;
}
interface Shot {
	readonly caption?: string;
	readonly data?: string;
	readonly frame?: string;
	readonly point?: Point;
}
declare function paint(shot: Shot): Promise<void>;

const fps = 20;
const checkOnly = process.argv.includes("--check");

const media = fileURLToPath(new URL("../../docs/demos/", import.meta.url));

export async function studio(
	stage: Readonly<Pick<Page, "screenshot" | "setContent" | "evaluate" | "addStyleTag" | "addScriptTag">>,
	scratch: string,
) {
	await mkdir(media, { recursive: true });
	await stage.setContent(await readFile(new URL("studio.html", import.meta.url), "utf8"));
	await stage.addStyleTag({ path: fileURLToPath(import.meta.resolve("@xterm/xterm/css/xterm.css")) });
	await stage.addScriptTag({ path: fileURLToPath(import.meta.resolve("@xterm/xterm")) });
	return async function record(title: string, page: Readonly<Pick<Page, "screenshot">>) {
		const path = join(scratch, title);
		await mkdir(path);
		let index = 0;
		const framePath = () => join(path, `${++index}.png`);
		let position = { x: 960, y: 560 };
		async function capture(shot: Shot, frames: number) {
			await stage.evaluate((input) => paint(input), shot);
			if (checkOnly) {
				return;
			}
			const first = framePath();
			await stage.screenshot({ path: first });
			await Promise.all(Array.from({ length: frames - 1 }, () => link(first, framePath())));
		}
		async function show(caption: string, frames = 36, visiblePage = page) {
			const frame = await visiblePage.screenshot();
			await capture({ caption, frame: `data:image/png;base64,${frame.toString("base64")}` }, frames);
		}
		async function click(
			target: Readonly<Pick<Locator, "click" | "boundingBox" | "page" | "scrollIntoViewIfNeeded">>,
			caption: string,
			fraction?: Pick<Point, "x" | "y">,
		) {
			// The preview can receive a trial click before Playwright intercepts it.
			await target.scrollIntoViewIfNeeded();
			const box = await target.boundingBox();
			assert.ok(box);
			const offset = { x: box.width * (fraction?.x ?? 0.5), y: box.height * (fraction?.y ?? 0.5) };
			const end = { x: box.x + offset.x, y: box.y + offset.y };
			await show(caption, 6, target.page());
			await pMap(
				[0, 0.04, 0.12, 0.24, 0.4, 0.56, 0.72, 0.84, 0.93, 0.98, 1],
				async (factor) => {
					const left = position.x + (end.x - position.x) * factor;
					const top = position.y + (end.y - position.y) * factor;
					await capture({ point: { x: left, y: top } }, 1);
				},
				{ concurrency: 1 },
			);
			position = end;
			await capture({ point: { ...end, click: true } }, 6);
			await target.click(fraction ? { position: offset } : undefined);
		}
		async function finish() {
			if (checkOnly) {
				process.stdout.write(`Verified ${title}\n`);
				return;
			}
			const ffmpeg = spawn(
				"ffmpeg",
				[
					"-loglevel",
					"error",
					"-y",
					"-framerate",
					String(fps),
					"-i",
					join(path, "%d.png"),
					"-c:v",
					"libx264",
					"-threads",
					"4",
					"-crf",
					"17",
					"-pix_fmt",
					"yuv420p",
					"-movflags",
					"+faststart",
					join(media, `${title}.mp4`),
					"-vf",
					"fps=10,scale=880:-2:flags=lanczos",
					"-c:v",
					"libwebp_anim",
					"-quality",
					"80",
					"-loop",
					"1",
					join(media, `${title}.webp`),
				],
				{ stdio: "inherit" },
			);
			const exit: readonly unknown[] = await once(ffmpeg, "close");
			const [code] = exit;
			assert.equal(code, 0, "FFmpeg could not encode the recording");
			process.stdout.write(`Recorded ${title} (${index / fps}s)\n`);
		}
		return {
			capture,
			show,
			click,
			finish,
		};
	};
}
