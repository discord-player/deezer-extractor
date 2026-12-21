import {
  Playlist as DeezerPlaylist,
  Track as DeezerTrack,
  getData,
} from "@mithron/deezer-music-metadata";
import {
  BaseExtractor,
  Util as DPUtil,
  ExtractorInfo,
  ExtractorSearchContext,
  ExtractorStreamable,
  Playlist,
  SearchQueryType,
  Track,
} from "discord-player";
import { setTimeout } from "node:timers/promises";
import type { IAudioCache } from "./Cache";
import { BaseDecryptor } from "./Crypto/BaseDecryptor";
import {
  buildTrackFromSearch,
  deezerRegex,
  getCrypto,
  isUrl,
  search,
  searchOneTrack,
  streamTrack,
  validate,
} from "./utils/util";

/**
 * -------------------------------NOTICE-------------------------------------
 * STREAMING CODE IS MAINLY TAKEN FROM https://github.com/PerformanC/NodeLink
 * WHICH HAS THE "BSD 2-Clause "Simplified" License"
 *
 * PLEASE SHOW THE ORIGINAL AUTHOR SUPPORT BY STARING HIS GITHUB REPO
 * --------------------------------------------------------------------------
 */

export type DeezerExtractorOptions = {
  decryptionKey?: string; // needed for decrypting deezer songs
  createStream?: (
    track: Track,
    ext: DeezerExtractor
  ) => Promise<ExtractorStreamable>;
  searchLimit?: number;
  reloadUserInterval?: number;
  priority?: number;
  arl: string;
  decryptor?: typeof BaseDecryptor;
  /** Opt-in cache for decrypted audio. */
  cache?: IAudioCache;
};

export type DeezerUserInfo = {
  cookie: string;
  licenseToken: string;
  csrfToken: string;
  mediaUrl: string;
};

export const Warnings = {
  MissingDecryption:
    "Decryption Key missing! This is needed for extracting streams.",
} as const;
export type Warnings = (typeof Warnings)[keyof typeof Warnings];

function parseCookie(obj: Record<string, string>) {
  let str = "";
  for (const key of Object.keys(obj)) {
    str += ` ${key}=${obj[key]};`;
  }

  return str.trim();
}

/**
 * Turns a `set-cookie` response into a valid `Cookie` header value.
 * The raw header also contains attributes (`Domain`, `Path`, `Expires`, ...)
 * which are not valid cookies and should not be echoed back to Deezer.
 */
function readCookies(res: Response) {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  const raw =
    typeof headers.getSetCookie === "function"
      ? headers.getSetCookie()
      : (headers.get("set-cookie") || "").split(/,(?=\s*[^;,=\s]+=)/);

  return raw
    .map((cookie) => cookie.split(";")[0].trim())
    .filter(Boolean)
    .join("; ");
}

async function fetchDeezerUser(ext: DeezerExtractor): Promise<DeezerUserInfo> {
  // extract deezer username
  // dynamically load crypto because some might not want streaming
  const crypto = await getCrypto();
  const randomToken = crypto.randomBytes(16).toString("hex");
  const deezerUsrDataUrl = `https://www.deezer.com/ajax/gw-light.php?method=deezer.getUserData&input=3&api_version=1.0&api_token=${randomToken}`;

  const usrDataRes = await ext.fetch(deezerUsrDataUrl);
  const usrData = await usrDataRes.json();

  const results = usrData?.results;
  const licenseToken = results?.USER?.OPTIONS?.license_token;
  if (typeof licenseToken !== "string")
    throw new Error("Unable to get licenseToken");

  const csrfToken = results?.checkForm;
  if (typeof csrfToken !== "string")
    throw new Error(
      "Unable to get csrf token which is required for decryption"
    );

  // USER_ID 0 means Deezer gave us an anonymous session (invalid/expired arl).
  // That session can still return tokens, but they can't stream full tracks.
  const userId = Number(results?.USER?.USER_ID);
  if (!Number.isFinite(userId) || userId <= 0)
    throw new Error(
      "Deezer session is not authenticated. Check that your arl is still valid."
    );

  return {
    cookie: readCookies(usrDataRes),
    licenseToken,
    csrfToken,
    mediaUrl: results.URL_MEDIA || "https://media.deezer.com",
  };
}

export class DeezerExtractor extends BaseExtractor<DeezerExtractorOptions> {
  static readonly identifier: string =
    "com.retrouser955.discord-player.deezr-ext";
  userInfo!: DeezerUserInfo;
  /* tslint:disable-next-line */
  __interval?: ReturnType<typeof setInterval>;
  /* tslint:disable-next-line */
  __refreshPromise?: Promise<DeezerUserInfo>;

  async fetch(
    input: Parameters<typeof fetch>[0],
    options?: Parameters<typeof fetch>[1]
  ) {
    if (!options) options = {};
    options.headers = {
      Cookie: parseCookie({ arl: this.options.arl }),
      "User-Agent":
        "Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:120.0) Gecko/20100101 Firefox/120.0",
      DNT: "1",
      Origin: "https://www.deezer.com",
      Connection: "keep-alive",
      Referer: "https://www.deezer.com/login",
      ...options?.headers,
    };
    return fetch(input, options);
  }

  /**
   * Fetches and stores a new Deezer session. Concurrent callers share the
   * same in-flight request so a burst of expired tokens only refreshes once.
   */
  async refreshUser(): Promise<DeezerUserInfo> {
    if (!this.__refreshPromise) {
      this.__refreshPromise = fetchDeezerUser(this)
        .then((info) => {
          this.userInfo = info;
          return info;
        })
        .finally(() => {
          this.__refreshPromise = undefined;
        });
    }

    return this.__refreshPromise;
  }

  async activate(): Promise<void> {
    this.protocols = ["deezer"];
    if (!this.options.decryptionKey)
      process.emitWarning(Warnings.MissingDecryption);
    else {
      await this.refreshUser();

      this.context.player.debug(
        "USER INFO EXT: " + JSON.stringify(this.userInfo)
      );
    }

    if (this.options.priority) {
      this.priority = this.options.priority;
    }

    this.__interval = setInterval(async () => {
      try {
        await this.refreshUser();
      } catch {
        this.context.player.debug(
          "[DEEZER_EXTRACTOR_ERR]: Unable to fetch user information from Deezer. Retrying in 3 seconds ..."
        );
        await setTimeout(3000 /* 3 seconds */);
        try {
          await this.refreshUser();
        } catch (err) {
          this.context.player.debug(
            "[DEEZER_EXTRACTOR_ERR]: Retry failed. Using old user ..."
          );
        }
      }
    }, this.options.reloadUserInterval || 4.32e7 /* 12 hours */).unref();
  }

  async deactivate() {
    if (this.__interval) clearInterval(this.__interval);
    this.protocols = [];
    await this.options.cache?.close?.();
  }

  async validate(
    query: string,
    type: SearchQueryType & "deezer"
  ): Promise<boolean> {
    return validate(query) || type === "deezer" || !isUrl(query);
  }

  buildPlaylistData(
    data: DeezerPlaylist,
    handleContext: ExtractorSearchContext
  ) {
    const raw: string[] = data.url.split("/");
    const identifier: string = raw[raw.length - 1].split("?")[0];

    return new Playlist(this.context.player, {
      title: data.name,
      thumbnail: data.thumbnail[0].url,
      author: {
        name: data.artist.name,
        url: data.artist.url,
      },
      type: data.type,
      tracks: data.tracks.map((v) => this.buildTrack(v, handleContext)),
      description: "",
      source: "arbitrary",
      id: identifier,
      url: data.url,
    });
  }

  async handle(
    query: string,
    context: ExtractorSearchContext
  ): Promise<ExtractorInfo> {
    if (!isUrl(query)) {
      const rawSearch = await search(query);
      const tracks = buildTrackFromSearch(
        rawSearch,
        this.context.player,
        context.requestedBy
      );
      return this.createResponse(null, tracks);
    }

    if (deezerRegex.share.test(query)) {
      const redirect = await this.fetch(query);
      query = redirect.url; // follow the redirect of deezer page links
    }
    const metadata = await getData(query);

    if (metadata?.type === "song")
      return this.createResponse(null, [this.buildTrack(metadata, context)]);
    if (metadata?.type === "playlist" || metadata?.type === "album") {
      const playlist = this.buildPlaylistData(metadata, context);

      return this.createResponse(playlist, playlist.tracks);
    }

    throw new Error("Unable to get data from Deezer");
  }

  buildTrack(track: DeezerTrack, { requestedBy }: ExtractorSearchContext) {
    return new Track(this.context.player, {
      title: track.name,
      author: track.author.map((v) => v.name).join(", "),
      url: track.url,
      source: "arbitrary",
      thumbnail: track.thumbnail[0].url,
      duration: DPUtil.buildTimeCode(DPUtil.parseMS(track.duration * 1000)),
      requestedBy,
    });
  }

  async bridge(track: Track): Promise<ExtractorStreamable | null> {
    const deezerTrack = await searchOneTrack(
      `${track.author} ${track.source === "youtube" ? track.cleanTitle : track.title}`
    );

    if (!deezerTrack) return null;
    const dpTrack = buildTrackFromSearch(
      deezerTrack,
      this.context.player,
      track.requestedBy
    );

    const stream = this.stream(dpTrack[0]);

    return stream;
  }

  stream(info: Track): Promise<ExtractorStreamable> {
    return streamTrack(info, this);
  }
}
