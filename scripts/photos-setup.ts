/**
 * PRD 021, R5: authorizes the Google Photos uploads once, as calendar-automation@.
 *
 * Run:  npm run setup:photos [-- --create-album "GBVA Event Photos"]
 *
 * Needs GOOGLE_PHOTOS_CLIENT_ID and GOOGLE_PHOTOS_CLIENT_SECRET (a Desktop OAuth
 * client, consent screen Internal). Prints the refresh token for
 * GOOGLE_PHOTOS_REFRESH_TOKEN and, with --create-album, the new album's ID for
 * GOOGLE_PHOTOS_ALBUM_ID. With GOOGLE_PHOTOS_REFRESH_TOKEN already set, it skips
 * the sign-in and only creates the album.
 */
import {
  authorizeOnLoopback,
  createAlbum,
  photosAccessToken,
  photosClientFromEnv,
} from "./lib/photos-oauth";

function fail(message: string): never {
  console.error(`\n✖ ${message}\n`);
  process.exit(1);
}

const args = process.argv.slice(2);
const albumFlag = args.indexOf("--create-album");
const albumTitle = albumFlag >= 0 ? args[albumFlag + 1]?.trim() : undefined;
if (albumFlag >= 0 && !albumTitle)
  fail('--create-album needs a title: --create-album "GBVA Event Photos"');

const client = photosClientFromEnv();
if (!client) fail("Set GOOGLE_PHOTOS_CLIENT_ID and GOOGLE_PHOTOS_CLIENT_SECRET in .env.local.");
const account =
  process.env.GOOGLE_DELEGATED_USER?.trim() || "calendar-automation@ghostbustersva.com";

async function run() {
  let refreshToken = process.env.GOOGLE_PHOTOS_REFRESH_TOKEN?.trim();
  if (!refreshToken) {
    refreshToken = await authorizeOnLoopback(client!, account);
    console.log("✔ Authorized. Add this to .env.local and Vercel (keep it secret):\n");
    console.log(`GOOGLE_PHOTOS_REFRESH_TOKEN=${refreshToken}\n`);
  } else {
    console.log("Using GOOGLE_PHOTOS_REFRESH_TOKEN from the environment.");
  }

  if (albumTitle) {
    const { token } = await photosAccessToken(client!, refreshToken);
    const id = await createAlbum(token, albumTitle);
    console.log(`✔ Created the album "${albumTitle}":\n\nGOOGLE_PHOTOS_ALBUM_ID=${id}\n`);
  }
}

run().catch((error) => fail(error instanceof Error ? error.message : String(error)));
