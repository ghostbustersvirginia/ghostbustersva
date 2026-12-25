/** PRD 021, R4: browser upload engine (token refresh, retries, concurrency). */
import { describe, expect, it, vi } from "vitest";
import {
  runPool,
  TokenKeeper,
  UploadError,
  uploadWithRetry,
  type SendBytes,
} from "../src/components/MemberPhotos/upload-engine";

const blob = new Blob(["x"]);
const NO_DELAYS = [0, 0];

describe("TokenKeeper", () => {
  it("reuses a token until two minutes before it expires", async () => {
    let now = 0;
    let n = 0;
    const keeper = new TokenKeeper(
      async () => ({ accessToken: `t${++n}`, expiresAt: 60 * 60_000 }),
      () => now,
    );
    expect(await keeper.get()).toBe("t1");
    now = 57 * 60_000;
    expect(await keeper.get()).toBe("t1");
    now = 58 * 60_000;
    expect(await keeper.get()).toBe("t2");
  });

  it("shares one refresh between parallel uploads, and refreshes when forced", async () => {
    const fetchToken = vi.fn(async () => ({ accessToken: "t", expiresAt: Date.now() + 3600_000 }));
    const keeper = new TokenKeeper(fetchToken);
    await Promise.all([keeper.get(), keeper.get(), keeper.get()]);
    expect(fetchToken).toHaveBeenCalledTimes(1);
    await keeper.get(true);
    expect(fetchToken).toHaveBeenCalledTimes(2);
  });
});

describe("uploadWithRetry", () => {
  function tokens() {
    const get = vi.fn(async (force?: boolean) => (force ? "fresh" : "cached"));
    return { get };
  }

  it("returns Google's upload token", async () => {
    const send: SendBytes = async (_f, mime, token) => `upload-${mime}-${token}`;
    expect(await uploadWithRetry(blob, "image/jpeg", tokens(), () => {}, send, NO_DELAYS)).toBe(
      "upload-image/jpeg-cached",
    );
  });

  it("retries network and server errors twice, then gives up", async () => {
    const send = vi.fn<SendBytes>(async () => {
      throw new UploadError(503, "busy");
    });
    await expect(
      uploadWithRetry(blob, "image/jpeg", tokens(), () => {}, send, NO_DELAYS),
    ).rejects.toThrow("busy");
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("gets a fresh token after a 401", async () => {
    const t = tokens();
    const send = vi
      .fn<SendBytes>()
      .mockRejectedValueOnce(new UploadError(401, "expired"))
      .mockImplementation(async (_f, _m, token) => `ok-${token}`);
    expect(await uploadWithRetry(blob, "image/jpeg", t, () => {}, send, NO_DELAYS)).toBe(
      "ok-fresh",
    );
    expect(t.get.mock.calls).toEqual([[false], [true]]);
  });

  it("doesn't retry errors that won't change, like 400", async () => {
    const send = vi.fn<SendBytes>(async () => {
      throw new UploadError(400, "bad");
    });
    await expect(
      uploadWithRetry(blob, "image/jpeg", tokens(), () => {}, send, NO_DELAYS),
    ).rejects.toThrow("bad");
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("runPool", () => {
  it("runs at most `limit` at once and finishes every item, even after failures", async () => {
    let running = 0;
    let peak = 0;
    const done: number[] = [];
    await runPool([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      if (n === 2) throw new Error("one failed");
      done.push(n);
    });
    expect(peak).toBe(3);
    expect(done.sort()).toEqual([1, 3, 4, 5, 6, 7]);
  });

  it("handles an empty list", async () => {
    await expect(runPool([], 3, async () => {})).resolves.toBeUndefined();
  });
});
