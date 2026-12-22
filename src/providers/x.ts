import type { Post, Author, Media } from "../types";

const API_BASE = "https://api.x.com/2";

// X is midway through renaming "tweet" to "post": the OpenAPI spec says
// note_post, the data dictionary says note_tweet. Accept either in responses.
interface PostResponse {
  data?: PostData;
  includes?: { users?: UserData[]; media?: MediaItem[] };
  errors?: ApiProblem[];
  title?: string;
  detail?: string;
}

interface ApiProblem {
  title?: string;
  detail?: string;
  message?: string;
}

interface PostData {
  id: string;
  text?: string;
  note_post?: { text?: string }; // full text of posts over 280 characters
  note_tweet?: { text?: string };
  created_at?: string; // ISO 8601
  author_id?: string;
  attachments?: { media_keys?: string[] };
}

interface UserData {
  id: string;
  username?: string;
  name?: string;
  description?: string;
  profile_image_url?: string;
}

interface MediaItem {
  media_key?: string;
  type?: string; // "photo" | "video" | "animated_gif"
  url?: string; // photos only
  variants?: Variant[]; // videos and GIFs only
}

interface Variant {
  bit_rate?: number;
  content_type?: string;
  url?: string;
}

/**
 * Parse a Twitter/X post URL
 */
export function parsePostUrl(
  postUrl: string
): { id: string; screenname: string } | null {
  try {
    const url = new URL(postUrl);
    if (url.host !== "twitter.com" && url.host !== "x.com") {
      return null;
    }

    const parts = url.pathname.split("/");
    if (parts.length < 4 || parts[2] !== "status") {
      return null;
    }

    return { id: parts[3], screenname: parts[1] };
  } catch {
    return null;
  }
}

/**
 * Fetch a post from the official X API v2 (app-only Bearer Token).
 *
 * Billed per returned object, including expansions: the post, its author, and
 * each media item. Only expand what we store.
 */
export async function getPost(
  bearerToken: string,
  postUrl: string
): Promise<Post> {
  if (!bearerToken) {
    throw new Error("X_BEARER_TOKEN is not configured");
  }

  const parsed = parsePostUrl(postUrl);
  if (!parsed) {
    throw new Error("Invalid X post URL");
  }

  const params = new URLSearchParams({
    "post.fields": "attachments,created_at,note_post,text",
    expansions: "author_id,attachments.media_keys",
    "user.fields": "description,name,profile_image_url,username",
    "media.fields": "type,url,variants",
  });
  const res = await fetch(
    `${API_BASE}/tweets/${encodeURIComponent(parsed.id)}?${params}`,
    { headers: { Authorization: `Bearer ${bearerToken}` } }
  );

  const body = (await res.json().catch(() => ({}))) as PostResponse;
  if (!res.ok) {
    throw new Error(errorMessage(res.status, body));
  }

  // Deleted or protected posts can come back as 200 with only `errors`.
  const post = body.data;
  if (!post) {
    const reason = problemText(body);
    throw new Error(`Post not found${reason ? `: ${reason}` : ""}`);
  }

  const a = body.includes?.users?.find((u) => u.id === post.author_id);
  const screenname = a?.username ?? parsed.screenname;
  const author: Author = {
    id: a?.id ?? post.author_id ?? "",
    screen_name: screenname,
    name: a?.name ?? "",
    description: a?.description ?? "",
    avatar: a?.profile_image_url ?? "",
    provider: "twitter",
  };

  const media = extractMedia(
    post.attachments?.media_keys,
    body.includes?.media
  );

  return {
    id: post.id,
    provider: "twitter",
    url: `https://x.com/${screenname}/status/${post.id}`,
    timestamp: parseTimestamp(post.created_at),
    content: (post.note_post ?? post.note_tweet)?.text ?? post.text ?? "",
    author,
    media: media.length > 0 ? media : undefined,
  };
}

function problemText(body: PostResponse): string {
  const e = body.errors?.[0];
  return (
    body.detail || e?.detail || e?.message || body.title || e?.title || ""
  );
}

function errorMessage(status: number, body: PostResponse): string {
  const hint =
    status === 401
      ? "check X_BEARER_TOKEN"
      : status === 402
        ? "out of X API credits, top up at https://console.x.com"
        : status === 429
          ? "rate or usage limit reached"
          : "";
  const details = [problemText(body), hint].filter(Boolean).join("; ");
  return `X API request failed: ${status}${details ? ` (${details})` : ""}`;
}

/**
 * Convert X API media into standard Media objects, in the post's own order
 * (includes.media is a lookup table, joined by media_key).
 * Photos use the large variant; videos/GIFs use the highest-bitrate mp4.
 */
function extractMedia(keys?: string[], items?: MediaItem[]): Media[] {
  const media: Media[] = [];
  for (const key of keys ?? []) {
    const item = items?.find((m) => m.media_key === key);
    if (item?.type === "photo") {
      if (item.url) {
        media.push({ type: "photo", url: toLargePhoto(item.url) });
      }
    } else if (item?.type === "video" || item?.type === "animated_gif") {
      const url = bestMp4(item.variants);
      if (url) {
        media.push({ type: "video", url });
      }
    }
  }
  return media;
}

/**
 * Pick the highest-bitrate mp4 variant from a video's variants.
 */
function bestMp4(variants?: Variant[]): string | undefined {
  if (!variants) return undefined;
  let best: Variant | undefined;
  for (const v of variants) {
    if (v.content_type !== "video/mp4" || !v.url) continue;
    if (!best || (v.bit_rate ?? 0) > (best.bit_rate ?? 0)) {
      best = v;
    }
  }
  return best?.url;
}

/**
 * Add name=large to a pbs.twimg.com photo URL to get the full-size image.
 */
function toLargePhoto(url: string): string {
  try {
    const u = new URL(url);
    u.searchParams.set("name", "large");
    return u.toString();
  } catch {
    return url;
  }
}

/**
 * Normalize the X API created_at to ISO 8601.
 */
function parseTimestamp(createdAt?: string): string {
  if (!createdAt) return "";
  const d = new Date(createdAt);
  return isNaN(d.getTime()) ? "" : d.toISOString();
}
