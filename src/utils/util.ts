import { type Player, Track, Util } from "discord-player";
import { Readable } from "stream";
import { CacheTapStream } from "../Cache/CacheTapStream";
import { JSDecryptor } from "../Crypto/JSDecryptor";
import { StripeDecryptStream } from "../Crypto/StripeDecryptStream";
import type { DeezerExtractor, DeezerUserInfo } from "../DeezerExtractor";
import { getCrypto } from "./crypto";

export { getCrypto } from "./crypto";

const IV = Buffer.from(Array.from({ length: 8 }, (_, x) => x));

export function isUrl(query: string) {
  try {
    const url = new URL(query);
    return ["https:", "http:"].includes(url.protocol);
  } catch {
    return false;
  }
}

const DeezerAPIRoutes = {
  searchTrack(query: string, limit?: number) {
    const url = `https://api.deezer.com/search/track?q=${encodeURIComponent(query)}&${limit ? `limit=${limit}` : ""}`;

    return url;
  },
} as const;

export async function search(query: string, limit: number = 10) {
  const route = DeezerAPIRoutes.searchTrack(query, limit);

  const response = await fetch(route);

  if (!response.status.toString().startsWith("2"))
    throw new Error("Server responded with a non 2xx status.");

  const jsonTrack = await response.json();

  if (
    !jsonTrack.data ||
    !Array.isArray(jsonTrack.data) ||
    jsonTrack.data.length === 0
  )
    throw new Error(
      "Unable get tracks from Deezer for the query '" + query + "'"
    );

  return jsonTrack as DeezerSearchTrackResponse;
}

export type ArrayOrObject<T> = T | T[];

export interface DeezerSearchTrackResponse {
  data: {
    link: string;
    title: string;
    album: {
      cover_xl?: string;
      cover_medium?: string;
      cover_small?: string;
      cover?: string;
    };
    artist: {
      name: string;
    };
    duration: number; // in seconds
    type: "track";
  }[];
}

export function buildTrackFromSearch(
  track: DeezerSearchTrackResponse,
  player: Player,
  requestedBy?: Track["requestedBy"]
) {
  const tracks = track.data.map(
    (v) =>
      new Track(player, {
        source: "arbitrary",
        duration: Util.buildTimeCode(Util.parseMS(v.duration * 1000)),
        author: Array.isArray(v.artist)
          ? v.artist.map((a) => a.name).join(", ")
          : v.artist.name,
        url: v.link,
        title: v.title,
        thumbnail:
          v.album.cover_xl ||
          v.album.cover_medium ||
          v.album.cover ||
          v.album.cover_small ||
          "https://play-lh.googleusercontent.com/xtIOV8iPeAY4GrldTDo3CbLAEpbea2DqnfxaB4Nn2p5qz6KAiumY74qH86pgu1HA1A",
        live: false,
        requestedBy,
      })
  );

  return tracks;
}

export function extractTrackId(query: string) {
  if (!validate(query)) throw new Error("Invalid track url");
  const trackIdWithUrlParams = query.split("/").at(-1);
  if (!trackIdWithUrlParams) throw new Error("Cannot find track ID");
  return trackIdWithUrlParams.split("?")[0];
}

// used for bridging
export async function searchOneTrack(query: string) {
  const url = DeezerAPIRoutes.searchTrack(query, 1);

  const trackRes = await fetch(url);
  if (trackRes.status !== 200) throw new Error("Fetch failed");

  const trackData = (await trackRes.json()) as
    | DeezerSearchTrackResponse
    | undefined;
  return trackData;
}

function describePayload(payload: unknown) {
  try {
    const text = JSON.stringify(payload);
    return text.length > 500 ? `${text.slice(0, 500)}...` : text;
  } catch {
    return String(payload);
  }
}

interface DeezerSongData {
  TRACK_TOKEN: string;
}

async function requestSongData(ext: DeezerExtractor, trackId: string) {
  const user = ext.userInfo;
  const trackInfoRes = await ext.fetch(
    `https://www.deezer.com/ajax/gw-light.php?method=song.getListData&input=3&api_version=1.0&api_token=${encodeURIComponent(user.csrfToken)}`,
    {
      method: "POST",
      headers: {
        Cookie: `${user.cookie}; arl=${ext.options.arl}`,
        "User-Agent":
          "Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:120.0) Gecko/20100101 Firefox/120.0",
        "Content-Type": "application/json",
        DNT: "1",
      },
      body: JSON.stringify({
        sng_ids: [trackId],
      }),
    }
  );

  const payload = await trackInfoRes.json().catch(() => null);
  const song = payload?.results?.data?.[0] as DeezerSongData | undefined;

  // When the session's CSRF token expires Deezer answers with
  // `{ "error": { "VALID_TOKEN_REQUIRED": "Invalid CSRF token" }, "results": {} }`,
  // so `results.data` is undefined. Surface that instead of a TypeError.
  if (!song || typeof song.TRACK_TOKEN !== "string")
    throw new Error(
      `Unable to get track token from Deezer (session may have expired): ${describePayload(
        payload
      )}`
    );

  return { song, user };
}

async function requestMediaUrl(user: DeezerUserInfo, trackToken: string) {
  const streamInfoRes = await fetch("https://media.deezer.com/v1/get_url", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      license_token: user.licenseToken,
      media: [
        {
          type: "FULL",
          formats: [
            {
              cipher: "BF_CBC_STRIPE",
              format: "FLAC",
            },
            {
              cipher: "BF_CBC_STRIPE",
              format: "MP3_256",
            },
            {
              cipher: "BF_CBC_STRIPE",
              format: "MP3_128",
            },
            {
              cipher: "BF_CBC_STRIPE",
              format: "MP3_MISC",
            },
          ],
        },
      ],
      track_tokens: [trackToken],
    }),
  });

  const payload = await streamInfoRes.json().catch(() => null);
  const url = payload?.data?.[0]?.media?.[0]?.sources?.[0]?.url;

  if (typeof url !== "string")
    throw new Error(
      `Unable to get media url from Deezer: ${describePayload(payload)}`
    );

  return url as string;
}

export async function streamTrack(track: Track, ext: DeezerExtractor) {
  const cache = ext.options.cache;
  const trackId = extractTrackId(track.url);

  if (cache) {
    try {
      const cached = await cache.read(trackId);

      if (cached) {
        ext.context.player.debug(`DEEZER CACHE HIT ${trackId}`);
        return cached;
      }
    } catch (error) {
      ext.context.player.debug(`DEEZER CACHE READ ERROR ${String(error)}`);
    }
  }

  const decryptionKey = ext.options.decryptionKey;
  if (!decryptionKey) throw new Error("MISSING DEEZER DECRYPTION KEY"); // cant decrypt due to missing key

  const crypto = await getCrypto();

  const trackHash = crypto
    .createHash("md5")
    .update(trackId, "ascii")
    .digest("hex");
  const trackKey = Buffer.alloc(16);

  const Decryptor = ext.options.decryptor || JSDecryptor;

  for (let iter = 0; iter < 16; iter++)
    trackKey.writeInt8(
      /* tslint:disable-next-line no-bitwise */
      trackHash[iter].charCodeAt(0) ^
        /* tslint:disable-next-line no-bitwise */
        trackHash[iter + 16].charCodeAt(0) ^
        decryptionKey[iter].charCodeAt(0),
      iter
    );

  let trackMediaUrl: string | undefined;

  // The session (CSRF/license tokens) can expire. Refresh once and retry
  // instead of permanently failing every track after the token dies.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { song, user } = await requestSongData(ext, trackId);
      trackMediaUrl = await requestMediaUrl(user, song.TRACK_TOKEN);
      break;
    } catch (error) {
      if (attempt === 1) throw error;

      ext.context.player.debug(
        `DEEZER SESSION ERROR, REFRESHING USER: ${String(error)}`
      );

      try {
        await ext.refreshUser();
      } catch (refreshError) {
        ext.context.player.debug(
          `DEEZER USER REFRESH FAILED: ${String(refreshError)}`
        );
        throw error;
      }
    }
  }

  if (!trackMediaUrl)
    throw new Error("Unable to resolve Deezer media url for this track");

  ext.context.player.debug("DEEZER FOUND MEDIA URL " + trackMediaUrl);

  const trackReq = await ext.fetch(trackMediaUrl);
  // @ts-ignore
  const readable = Readable.fromWeb(trackReq.body);

  const decryptor = new Decryptor(trackKey, IV);
  const stream = new StripeDecryptStream(decryptor);

  // Piping (instead of draining in a "readable" listener) applies
  // backpressure: the body is only pulled as the player consumes it, so a
  // slow consumer won't cause the whole track to be downloaded into memory.
  readable.on("error", (error) => stream.destroy(error));
  readable.pipe(stream);

  // Release the HTTP body if the consumer aborts before the track ends.
  stream.once("close", () => {
    if (!stream.readableEnded && !readable.destroyed) readable.destroy();
  });

  if (!cache) return stream;

  try {
    const sink = await cache.write(trackId);

    sink.on("error", (error) => {
      ext.context.player.debug(`DEEZER CACHE WRITE ERROR ${String(error)}`);
    });

    const output = new CacheTapStream(sink);
    stream.on("error", (error) => output.destroy(error));

    // On abort, discard the partial cache entry and tear down the pipeline.
    output.once("close", () => {
      if (output.readableEnded) return;
      if (!stream.destroyed) stream.destroy();
      if (!readable.destroyed) readable.destroy();
    });

    stream.pipe(output);

    return output;
  } catch (error) {
    ext.context.player.debug(`DEEZER CACHE WRITE ERROR ${String(error)}`);
    return stream;
  }
}

export const deezerRegex = {
  track: /(^https:)\/\/(www\.)?deezer.com\/([a-zA-Z]+\/)?track\/[0-9]+/,
  playlistNalbums:
    /(^https:)\/\/(www\.)?deezer.com\/([a-zA-Z]+\/)?(playlist|album)\/[0-9]+(\?)?(.*)/,
  share: /(^https:)\/\/(dzr\.page\.link|link\.deezer\.com\/s)\/[A-Za-z0-9]+/,
} as const;

export function validate(query: string) {
  return (
    deezerRegex.track.test(query) ||
    deezerRegex.playlistNalbums.test(query) ||
    deezerRegex.share.test(query)
  );
}
