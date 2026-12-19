/**
 * Gets a chosen image under the upload limits before it leaves the browser
 * (PRD 018, R4.8): at most 2400 px on the long edge and 4 MB. Images already
 * within both, as PNG or JPEG, are sent as they are; others are re-encoded as
 * JPEG.
 */
import { MAX_IMAGE_BYTES, MAX_IMAGE_EDGE } from "../../../lib/member-calendar/event-draft";

/** Types the browser can turn into an upload. Anything else is refused. */
export const ACCEPTED_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];

export class ImagePrepError extends Error {}

/** The size to draw at: the long edge at most `maxEdge`, the aspect kept. */
export function targetSize(
  width: number,
  height: number,
  maxEdge = MAX_IMAGE_EDGE,
): { width: number; height: number } {
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

const QUALITIES = [0.88, 0.8, 0.7, 0.6];

function encode(canvas: HTMLCanvasElement, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
}

export async function prepareImage(file: File): Promise<Blob> {
  if (!ACCEPTED_IMAGE_TYPES.includes(file.type)) {
    throw new ImagePrepError("Choose a PNG or JPEG image.");
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new ImagePrepError("That image couldn't be read. Try another one.");
  }
  try {
    const longEdge = Math.max(bitmap.width, bitmap.height);
    const sendable = file.type === "image/png" || file.type === "image/jpeg";
    if (sendable && longEdge <= MAX_IMAGE_EDGE && file.size <= MAX_IMAGE_BYTES) return file;

    let maxEdge = Math.min(longEdge, MAX_IMAGE_EDGE);
    for (let attempt = 0; attempt < 3; attempt++) {
      const size = targetSize(bitmap.width, bitmap.height, maxEdge);
      const canvas = document.createElement("canvas");
      canvas.width = size.width;
      canvas.height = size.height;
      const context = canvas.getContext("2d");
      if (!context) throw new ImagePrepError("That image couldn't be prepared.");
      // JPEG has no transparency: put transparent areas on white, not black.
      context.fillStyle = "#fff";
      context.fillRect(0, 0, size.width, size.height);
      context.drawImage(bitmap, 0, 0, size.width, size.height);
      for (const quality of QUALITIES) {
        const blob = await encode(canvas, quality);
        if (blob && blob.size <= MAX_IMAGE_BYTES) return blob;
      }
      maxEdge = Math.round(maxEdge * 0.75);
    }
    throw new ImagePrepError("That image is too large. Try a smaller one.");
  } finally {
    bitmap.close();
  }
}
