/**
 * Public copies' images (PRD 023, R7): the hero image (PRD 009), resized to a
 * 1200px WebP in the public Blob store, so anyone can load it. Without
 * PUBLIC_BLOB_STORE_ID, copies have no image.
 */
import { del, head, putImage } from "@vercel/blob";
import { memberEnv } from "./env";
import { downloadDriveFile, getDriveFileMeta } from "./google-api";

const WIDTH = 1200;
const MAX_SOURCE_BYTES = 15 * 1024 * 1024;
const SOURCE_TYPES = new Set(["image/png", "image/jpeg"]);

/** Logged once per file per instance, as PRD 009 does (R7.5). */
const reported = new Set<string>();
function reportOnce(fileId: string, message: string) {
  if (reported.has(fileId)) return;
  reported.add(fileId);
  console.error(`[public-events] image ${fileId.slice(0, 6)}…: ${message}`);
}

/** `public-events/<copy ID>-<version>.webp`; the version is the Drive file's modified time (R7.2). */
export function publicImagePathname(copyId: string, modifiedTime: string | undefined): string {
  return `public-events/${copyId}-${(modifiedTime ?? "0").replace(/[^0-9]/g, "")}.webp`;
}

export function publicImagesEnabled(): boolean {
  return Boolean(memberEnv.publicBlobStoreId());
}

const auth = () => ({ storeId: memberEnv.publicBlobStoreId() ?? undefined });

/**
 * The public URL of `fileId` for copy `copyId`, uploading it if it isn't
 * there yet (R7.3). Null when there's no store, or the image can't be read or
 * uploaded (R7.5). Never throws.
 */
export async function publishImage(copyId: string, fileId: string): Promise<string | null> {
  if (!publicImagesEnabled()) return null;
  try {
    const meta = await getDriveFileMeta(fileId);
    if (!meta) {
      reportOnce(fileId, "not found");
      return null;
    }
    if (!SOURCE_TYPES.has(meta.mimeType) || Number(meta.size ?? 0) > MAX_SOURCE_BYTES) {
      reportOnce(fileId, `skipped (${meta.mimeType}, ${meta.size ?? "?"} bytes)`);
      return null;
    }
    const pathname = publicImagePathname(copyId, meta.modifiedTime);
    const existing = await head(pathname, auth()).catch(() => null);
    if (existing) return existing.url;
    const source = await downloadDriveFile(fileId);
    const blob = await putImage(pathname, Buffer.from(source), {
      access: "public",
      optimizeImage: { width: WIDTH, quality: 80, format: "webp" },
      addRandomSuffix: false,
      allowOverwrite: true,
      ...auth(),
    });
    return blob.url;
  } catch (error) {
    reportOnce(fileId, `couldn't be copied: ${error instanceof Error ? error.message : error}`);
    return null;
  }
}

/** Deletes a copy's old image (R7.4). Never throws. */
export async function deletePublicImage(url: string | null): Promise<void> {
  if (!url || !publicImagesEnabled()) return;
  try {
    await del(url, auth());
  } catch (error) {
    console.error("[public-events] couldn't delete an old image:", error);
  }
}
