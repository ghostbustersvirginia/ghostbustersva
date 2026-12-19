/**
 * Save an edit to an event (PRD 018, R4).
 *  GET  ?eventId=&fields=title,location → occurrences in the series with their
 *       own value for each field, for the series choice (R3.7)
 *  POST multipart/form-data: `edit` (JSON, EventEditRequest) and, when
 *       `changes.image.to` is "set", an `image` file part (PNG or JPEG, 4 MB).
 */
import type { APIRoute } from "astro";
import { memberEnv } from "../../../lib/member-calendar/server/env";
import { normalizeForViewer } from "../../../lib/member-calendar/server/events-service";
import {
  EditValidationError,
  imageTypeOf,
  parseEditRequest,
} from "../../../lib/member-calendar/server/event-edit";
import {
  applyEventEdit,
  EditConflictError,
  seriesOwnValues,
  EventNotEditableError,
  EventNotFoundError,
  type ImageUpload,
} from "../../../lib/member-calendar/server/event-edit-service";
import {
  apiError,
  isAllowedOrigin,
  json,
  requireEventEditor,
  serverError,
  withCookie,
} from "../../../lib/member-calendar/server/http";
import { checkRateLimit } from "../../../lib/rate-limit";
import { MAX_IMAGE_BYTES } from "../../../lib/member-calendar/event-draft";
import type {
  EventEditConflict,
  EventEditRequest,
  EventEditResponse,
} from "../../../lib/member-calendar/types";

export const prerender = false;

/** Under Vercel's 4.5 MB request limit (R4.8). */
const MAX_BODY_BYTES = 4.5 * 1024 * 1024;

const SERIES_FIELDS = ["title", "location", "description", "image"] as const;

const TOO_LARGE = "That image is too large. Try a smaller one.";

class ImagePartError extends Error {
  constructor(
    message: string,
    public readonly status: 400 | 413,
  ) {
    super(message);
  }
}

/** The `image` part, checked by size and by its first bytes (R4.8). */
async function readImagePart(part: FormDataEntryValue | null): Promise<ImageUpload> {
  if (!part || typeof part === "string")
    throw new ImagePartError("Choose an image to upload.", 400);
  if (part.size > MAX_IMAGE_BYTES) throw new ImagePartError(TOO_LARGE, 413);
  const bytes = new Uint8Array(await part.arrayBuffer());
  const mimeType = imageTypeOf(bytes);
  if (!mimeType) throw new ImagePartError("Choose a PNG or JPEG image.", 400);
  return { bytes, mimeType };
}

export const GET: APIRoute = async ({ request }) => {
  let check;
  try {
    check = await requireEventEditor(request);
  } catch (error) {
    return serverError("event editor check", error);
  }
  if (!check.ok) return check.response;
  const url = new URL(request.url);
  const eventId = url.searchParams.get("eventId") ?? "";
  const fields = (url.searchParams.get("fields") ?? "")
    .split(",")
    .filter((f): f is (typeof SERIES_FIELDS)[number] =>
      (SERIES_FIELDS as readonly string[]).includes(f),
    );
  if (!eventId) return withCookie(apiError("invalid_request", 400), check.setCookie);
  try {
    const ownValues = await seriesOwnValues(eventId, fields);
    return withCookie(json({ ok: true, ownValues }), check.setCookie);
  } catch (error) {
    if (error instanceof EventNotFoundError) {
      return withCookie(
        apiError("not_found", 404, "This event no longer exists."),
        check.setCookie,
      );
    }
    return withCookie(serverError("series own values", error), check.setCookie);
  }
};

const CONFLICT_MESSAGE =
  "Someone else changed this event while you were editing. Your other changes are kept; check the highlighted fields and save again.";

export const POST: APIRoute = async ({ request }) => {
  if (!isAllowedOrigin(request)) return apiError("invalid_origin", 400);
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
    return apiError("image_too_large", 413, TOO_LARGE);
  }

  let check;
  try {
    check = await requireEventEditor(request);
  } catch (error) {
    return serverError("event editor check", error);
  }
  if (!check.ok) return check.response;
  const { session, setCookie } = check;
  const respond = (response: Response) => withCookie(response, setCookie);

  const { limited } = await checkRateLimit(`event-edit:${session.email}`, {
    max: 30,
    windowMinutes: 60,
  });
  if (limited) {
    return respond(
      apiError("rate_limited", 429, "That's a lot of edits at once. Try again later."),
    );
  }

  let edit: EventEditRequest;
  let image: ImageUpload | undefined;
  try {
    const form = await request.formData();
    const part = form.get("edit");
    edit = parseEditRequest(JSON.parse(typeof part === "string" ? part : ""));
    if (edit.changes.image && !memberEnv.eventImagesFolderId()) {
      return respond(apiError("invalid_edit", 400, "Image editing isn't set up."));
    }
    if (edit.changes.image?.to === "set") image = await readImagePart(form.get("image"));
    else if (form.has("image")) throw new EditValidationError("Bad request.");
  } catch (error) {
    if (error instanceof ImagePartError) {
      const code = error.status === 413 ? "image_too_large" : "invalid_edit";
      return respond(apiError(code, error.status, error.message));
    }
    const message = error instanceof EditValidationError ? error.message : "Bad request.";
    return respond(apiError("invalid_edit", 400, message));
  }
  if (edit.notify) {
    return respond(apiError("invalid_edit", 400, "Save and notify isn't available yet."));
  }

  try {
    const outcome = await applyEventEdit({
      request: edit,
      editor: { email: session.email },
      image,
    });
    const [event] = await normalizeForViewer([outcome.event], session.email);
    return respond(
      json({
        ok: true,
        event,
        replacedOverrides: outcome.replacedOverrides,
        rsvpRestore: outcome.rsvpRestore,
        imageSharing: outcome.imageSharing,
      } satisfies EventEditResponse),
    );
  } catch (error) {
    if (error instanceof EditConflictError) {
      const [event] = await normalizeForViewer([error.current], session.email);
      return respond(
        json(
          {
            ok: false,
            error: "edit_conflict",
            message: CONFLICT_MESSAGE,
            fields: error.fields,
            event,
          } satisfies EventEditConflict,
          409,
        ),
      );
    }
    if (error instanceof EventNotFoundError) {
      return respond(apiError("not_found", 404, "This event no longer exists."));
    }
    if (error instanceof EventNotEditableError) {
      return respond(apiError("forbidden", 403, error.message));
    }
    if (error instanceof EditValidationError) {
      return respond(apiError("invalid_edit", 400, error.message));
    }
    return respond(serverError("event edit", error));
  }
};
