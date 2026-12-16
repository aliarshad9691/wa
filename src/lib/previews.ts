import "server-only";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { getMedia } from "./storage";

/**
 * Small WebP copies of images for chat bubbles, kept in the account's folder on this server. The
 * originals stay in media storage (S3) and are still used for the full-size viewer and downloads.
 * A preview is made when an image is saved, or on first view for older ones; it can always be
 * rebuilt from the original, so losing the folder only costs a re-render.
 */
const WIDTH = 720; // bubbles are ~330 CSS px wide: enough for 2x screens
const inflight = new Map<string, Promise<Buffer | null>>();

function previewPath(accountDir: string, mediaKey: string) {
  const h = crypto.createHash("sha1").update(mediaKey).digest("hex");
  return path.join(accountDir, "previews", h.slice(0, 2), `${h}.webp`);
}

function render(original: Buffer) {
  // sharp works off the main thread; rotate() applies the photo's EXIF orientation.
  return sharp(original, { failOn: "none" })
    .rotate()
    .resize({ width: WIDTH, height: WIDTH * 3, fit: "inside", withoutEnlargement: true })
    .webp({ quality: 72 })
    .toBuffer();
}

async function write(file: string, data: Buffer) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.promises.writeFile(tmp, data);
  await fs.promises.rename(tmp, file);
}

/** Make the preview from bytes already in memory (right after downloading an image). */
export async function savePreview(accountDir: string, mediaKey: string, original: Buffer) {
  try {
    await write(previewPath(accountDir, mediaKey), await render(original));
  } catch (e) {
    console.warn("[media] preview failed", { error: (e as Error).message });
  }
}

/** The preview, made from the stored original if it doesn't exist yet. Null if the image can't be read. */
export function getPreview(accountDir: string, mediaKey: string): Promise<Buffer | null> {
  const file = previewPath(accountDir, mediaKey);
  const running = inflight.get(file);
  if (running) return running;
  const job = (async () => {
    try {
      return await fs.promises.readFile(file);
    } catch {
      /* not made yet */
    }
    try {
      const data = await render(await getMedia(mediaKey));
      await write(file, data);
      return data;
    } catch (e) {
      console.warn("[media] preview failed", { error: (e as Error).message });
      return null;
    }
  })().finally(() => inflight.delete(file));
  inflight.set(file, job);
  return job;
}
