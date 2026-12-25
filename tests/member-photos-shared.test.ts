/** PRD 021: shared photo rules (R1.3, R3.2, R3.3, R3.5, R3.6). */
import { describe, expect, it } from "vitest";
import {
  cleanCaption,
  cleanNote,
  PHOTO_ACCEPT,
  photoDateLabel,
  photoDescription,
  photoMimeType,
  photosOpen,
  skipReason,
} from "../src/lib/member-calendar/photos";

describe("photoMimeType", () => {
  it("accepts photo types by MIME type", () => {
    expect(photoMimeType({ name: "a.jpg", type: "image/jpeg" })).toBe("image/jpeg");
    expect(photoMimeType({ name: "a", type: "IMAGE/PNG" })).toBe("image/png");
  });

  it("falls back to the extension when the browser gives no type (HEIC)", () => {
    expect(photoMimeType({ name: "IMG_0001.HEIC", type: "" })).toBe("image/heic");
    expect(photoMimeType({ name: "x.heif", type: "application/octet-stream" })).toBe("image/heif");
  });

  it("refuses video, documents and unknown images", () => {
    expect(photoMimeType({ name: "clip.mov", type: "video/quicktime" })).toBeNull();
    expect(photoMimeType({ name: "doc.pdf", type: "application/pdf" })).toBeNull();
    expect(photoMimeType({ name: "x.jpg", type: "application/pdf" })).toBeNull();
    expect(photoMimeType({ name: "scan.tiff", type: "image/tiff" })).toBeNull();
  });

  it("lists types and extensions for the file input", () => {
    expect(PHOTO_ACCEPT).toContain("image/heic");
    expect(PHOTO_ACCEPT).toContain(".heic");
  });
});

describe("skipReason", () => {
  it("gives a reason for unsupported, oversized and empty files", () => {
    expect(skipReason({ name: "a.mov", type: "video/quicktime", size: 10 })).toMatch(/type/);
    expect(skipReason({ name: "a.jpg", type: "image/jpeg", size: 60 * 1024 * 1024 })).toMatch(
      /50 MB/,
    );
    expect(skipReason({ name: "a.jpg", type: "image/jpeg", size: 0 })).toMatch(/empty/);
    expect(skipReason({ name: "a.jpg", type: "image/jpeg", size: 50 * 1024 * 1024 })).toBeNull();
  });
});

describe("photosOpen", () => {
  const now = new Date("2026-12-26T02:00:00Z"); // 21:00 on the 25th in Richmond

  it("opens timed events at the start and never closes", () => {
    expect(photosOpen("2026-12-25T21:00:00-05:00", now)).toBe(true);
    expect(photosOpen("2026-12-25T21:30:00-05:00", now)).toBe(false);
    expect(photosOpen("2018-01-01T10:00:00-05:00", now)).toBe(true);
  });

  it("opens all-day events on their first Richmond day", () => {
    expect(photosOpen("2026-12-25", now)).toBe(true);
    expect(photosOpen("2026-12-26", now)).toBe(false);
  });

  it("is closed without a usable start", () => {
    expect(photosOpen(null, now)).toBe(false);
    expect(photosOpen("", now)).toBe(false);
    expect(photosOpen("soon", now)).toBe(false);
  });
});

describe("photoDescription", () => {
  it("names the event, the date in Richmond, the member and the note", () => {
    expect(
      photoDescription({
        title: "Holiday Parade",
        // 01:00 UTC on the 26th is the evening of the 25th in Richmond.
        start: "2026-12-26T01:00:00Z",
        memberName: "Pat Member",
        note: "  Ecto-1 at the front  ",
      }),
    ).toBe("Holiday Parade — Dec 25, 2026\nUploaded by Pat Member\nEcto-1 at the front");
  });

  it("dates all-day events without shifting the day", () => {
    expect(photoDateLabel("2026-07-04")).toBe("Jul 4, 2026");
  });

  it("leaves out an empty note and fills in missing names", () => {
    expect(photoDescription({ title: " ", start: "2026-07-04", memberName: "", note: "  " })).toBe(
      "GBVA event — Jul 4, 2026\nUploaded by a member",
    );
  });

  it("stays within Google's 1,000 characters", () => {
    const description = photoDescription({
      title: "T".repeat(800),
      start: "2026-07-04",
      memberName: "Pat",
      note: "n".repeat(500),
    });
    expect(description.length).toBe(1000);
  });
});

describe("photo captions (R3.7)", () => {
  it("puts the photo's caption before the batch note", () => {
    expect(
      photoDescription({
        title: "Holiday Parade",
        start: "2026-12-20",
        memberName: "Pat",
        caption: " Ecto-1 leading ",
        note: "Downtown Richmond",
      }),
    ).toBe("Holiday Parade — Dec 20, 2026\nUploaded by Pat\nEcto-1 leading\nDowntown Richmond");
  });

  it("works with a caption and no note, and cuts captions to 300", () => {
    expect(
      photoDescription({
        title: "T",
        start: "2026-12-20",
        memberName: "Pat",
        caption: "Just this",
      }),
    ).toBe("T — Dec 20, 2026\nUploaded by Pat\nJust this");
    expect(cleanCaption("c".repeat(400))).toHaveLength(300);
    expect(cleanCaption(null)).toBe("");
  });

  it("keeps the longest caption and note within 1,000 characters", () => {
    const description = photoDescription({
      title: "Holiday Parade",
      start: "2026-12-20",
      memberName: "Pat Member",
      caption: "c".repeat(300),
      note: "n".repeat(500),
    });
    expect(description.length).toBeLessThanOrEqual(1000);
    expect(description.endsWith("n".repeat(500))).toBe(true);
  });
});

describe("cleanNote", () => {
  it("trims, normalizes line breaks and cuts to 500 characters", () => {
    expect(cleanNote(" a\r\nb\rc ")).toBe("a\nb\nc");
    expect(cleanNote("x".repeat(600))).toHaveLength(500);
    expect(cleanNote(42)).toBe("");
  });
});
