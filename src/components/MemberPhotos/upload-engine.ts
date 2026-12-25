/**
 * Browser uploads to Google Photos (PRD 021, R4). The bytes go straight to
 * Google with a short-lived token from our server; nothing here touches the
 * GBVA server except for that token.
 */

export const GOOGLE_UPLOADS_URL = "https://photoslibrary.googleapis.com/v1/uploads";

/** Uploads at once (R4.1). */
export const UPLOAD_CONCURRENCY = 3;
/** Retries after the first try, with these waits (R4.2). */
export const RETRY_DELAYS_MS = [1000, 3000];
/** Get a new token when the current one has less than this left (R4.5). */
const TOKEN_MARGIN_MS = 2 * 60_000;

export class UploadError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "UploadError";
  }
}

export interface UploadToken {
  accessToken: string;
  expiresAt: number;
}

/** Holds the token in memory and refreshes it when it's about to expire or Google refuses it. */
export class TokenKeeper {
  private current: UploadToken | null = null;
  private pending: Promise<UploadToken> | null = null;

  constructor(
    private readonly fetchToken: () => Promise<UploadToken>,
    private readonly now: () => number = Date.now,
  ) {}

  async get(force = false): Promise<string> {
    if (!force && this.current && this.current.expiresAt - TOKEN_MARGIN_MS > this.now()) {
      return this.current.accessToken;
    }
    // Parallel uploads share one refresh.
    this.pending ??= this.fetchToken().finally(() => {
      this.pending = null;
    });
    this.current = await this.pending;
    return this.current.accessToken;
  }
}

/** Sends one file to Google with progress (0–1) and returns its upload token. */
export type SendBytes = (
  file: Blob,
  mimeType: string,
  accessToken: string,
  onProgress: (fraction: number) => void,
) => Promise<string>;

/** XMLHttpRequest, because fetch can't report upload progress. */
export const sendWithXhr: SendBytes = (file, mimeType, accessToken, onProgress) =>
  new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", GOOGLE_UPLOADS_URL);
    xhr.setRequestHeader("Authorization", `Bearer ${accessToken}`);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.setRequestHeader("X-Goog-Upload-Content-Type", mimeType);
    xhr.setRequestHeader("X-Goog-Upload-Protocol", "raw");
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => {
      const token = xhr.responseText.trim();
      if (xhr.status >= 200 && xhr.status < 300 && token) resolve(token);
      else reject(new UploadError(xhr.status, `Google answered ${xhr.status}`));
    };
    xhr.onerror = () => reject(new UploadError(0, "Network error"));
    xhr.send(file);
  });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Errors worth another try: network, rate limits, Google's server errors, an expired token. */
function retryable(error: unknown): boolean {
  if (!(error instanceof UploadError)) return false;
  return error.status === 0 || error.status === 401 || error.status === 429 || error.status >= 500;
}

/**
 * Uploads one file, retrying twice with backoff (R4.2). A 401 gets a fresh
 * token before the retry (R4.5).
 */
export async function uploadWithRetry(
  file: Blob,
  mimeType: string,
  tokens: Pick<TokenKeeper, "get">,
  onProgress: (fraction: number) => void,
  send: SendBytes = sendWithXhr,
  delays: readonly number[] = RETRY_DELAYS_MS,
): Promise<string> {
  let forceToken = false;
  for (let attempt = 0; ; attempt++) {
    try {
      const accessToken = await tokens.get(forceToken);
      return await send(file, mimeType, accessToken, onProgress);
    } catch (error) {
      if (attempt >= delays.length || !retryable(error)) throw error;
      forceToken = error instanceof UploadError && error.status === 401;
      onProgress(0);
      await sleep(delays[attempt]);
    }
  }
}

/** Runs `worker` over `items`, at most `limit` at once. Never rejects; the worker reports. */
export async function runPool<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await worker(item).catch(() => {});
    }
  });
  await Promise.all(lanes);
}
