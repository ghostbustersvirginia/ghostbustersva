/**
 * Add a new event to GBVA Events (PRD 019, R3).
 *  POST multipart/form-data: `event` (JSON, EventCreateRequest) and, when
 *       `image` is true, an `image` file part (PNG or JPEG, 4 MB).
 */
import type { APIRoute } from "astro";
import { memberEnv } from "../../../lib/member-calendar/server/env";
import { normalizeForViewer } from "../../../lib/member-calendar/server/events-service";
import {
  createCalendarEvent,
  EventIdTakenError,
  PartialCreateError,
} from "../../../lib/member-calendar/server/event-create-service";
import {
  EditValidationError,
  parseCreateRequest,
} from "../../../lib/member-calendar/server/event-edit";
import type { ImageUpload } from "../../../lib/member-calendar/server/event-edit-service";
import {
  apiError,
  isAllowedOrigin,
  json,
  requireEventEditor,
  serverError,
  withCookie,
} from "../../../lib/member-calendar/server/http";
import {
  ImagePartError,
  MAX_BODY_BYTES,
  readImagePart,
  TOO_LARGE,
} from "../../../lib/member-calendar/server/image-part";
import { checkRateLimit } from "../../../lib/rate-limit";
import type { EventCreateRequest, EventCreateResponse } from "../../../lib/member-calendar/types";

export const prerender = false;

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

  const { limited } = await checkRateLimit(`event-create:${session.email}`, {
    max: 20,
    windowMinutes: 60,
  });
  if (limited) {
    return respond(
      apiError("rate_limited", 429, "That's a lot of new events at once. Try again later."),
    );
  }

  let create: EventCreateRequest;
  let image: ImageUpload | undefined;
  try {
    const form = await request.formData();
    const part = form.get("event");
    create = parseCreateRequest(JSON.parse(typeof part === "string" ? part : ""));
    if (create.image && !memberEnv.eventImagesFolderId()) {
      return respond(apiError("invalid_event", 400, "Adding images isn't set up."));
    }
    if (create.image) image = await readImagePart(form.get("image"));
    else if (form.has("image")) throw new EditValidationError("Bad request.");
  } catch (error) {
    if (error instanceof ImagePartError) {
      const code = error.status === 413 ? "image_too_large" : "invalid_event";
      return respond(apiError(code, error.status, error.message));
    }
    const message = error instanceof EditValidationError ? error.message : "Bad request.";
    return respond(apiError("invalid_event", 400, message));
  }

  try {
    const outcome = await createCalendarEvent({
      request: create,
      creator: { email: session.email },
      image,
    });
    const days = await normalizeForViewer(outcome.days, session.email);
    return respond(
      json({
        ok: true,
        event: days[0],
        days,
        imageSharing: outcome.imageSharing,
        publicCopy: outcome.publicCopy,
      } satisfies EventCreateResponse),
    );
  } catch (error) {
    if (error instanceof EventIdTakenError) {
      return respond(
        apiError(
          "event_id_taken",
          409,
          "This event couldn't be added. Close this form and start a new one.",
        ),
      );
    }
    if (error instanceof EditValidationError) {
      return respond(apiError("invalid_event", 400, error.message));
    }
    if (error instanceof PartialCreateError) {
      console.error(`[member-calendar] event create stopped part way:`, error.cause);
      return respond(
        apiError(
          "partly_created",
          502,
          `Only ${error.added} of ${error.total} days were added. Click Create event again to add the rest.`,
        ),
      );
    }
    return respond(serverError("event create", error));
  }
};
