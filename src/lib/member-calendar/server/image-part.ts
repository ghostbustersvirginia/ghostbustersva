/**
 * The `image` part of an event save (PRD 018, R4.8) or create (PRD 019, R3.1):
 * at most 4 MB, and a PNG or JPEG by its first bytes, whatever the browser said.
 */
import { MAX_IMAGE_BYTES } from "../event-draft";
import { imageTypeOf } from "./event-edit";
import type { ImageUpload } from "./event-edit-service";

/** Under Vercel's 4.5 MB request limit. */
export const MAX_BODY_BYTES = 4.5 * 1024 * 1024;

export const TOO_LARGE = "That image is too large. Try a smaller one.";

export class ImagePartError extends Error {
  constructor(
    message: string,
    public readonly status: 400 | 413,
  ) {
    super(message);
  }
}

export async function readImagePart(part: FormDataEntryValue | null): Promise<ImageUpload> {
  if (!part || typeof part === "string") {
    throw new ImagePartError("Choose an image to upload.", 400);
  }
  if (part.size > MAX_IMAGE_BYTES) throw new ImagePartError(TOO_LARGE, 413);
  const bytes = new Uint8Array(await part.arrayBuffer());
  const mimeType = imageTypeOf(bytes);
  if (!mimeType) throw new ImagePartError("Choose a PNG or JPEG image.", 400);
  return { bytes, mimeType };
}
