import { AwsClient } from "aws4fetch";
import type { Env } from "../types";

// Download links for archived media. An MCP tool result can't carry a video (or
// a large image), so the client gets a URL to fetch instead.
//
// With R2 S3 credentials configured, that is a presigned R2 URL: it works with a
// plain `curl` for DOWNLOAD_TTL_SECONDS, without an Access login. Signing is
// local (no subrequest). Without them, it is the gallery's own media URL, which
// only works in a browser logged in to Access (or with a service token).

export const DOWNLOAD_TTL_SECONDS = 60 * 60;

export function canPresign(env: Env): boolean {
  return !!(
    env.R2_ACCOUNT_ID &&
    env.R2_ACCESS_KEY_ID &&
    env.R2_SECRET_ACCESS_KEY &&
    env.R2_BUCKET_NAME
  );
}

function encodeKey(key: string): string {
  return key.split("/").map(encodeURIComponent).join("/");
}

/** URL to download the R2 object `key` from. `origin` is the Worker's own. */
export async function downloadUrl(env: Env, origin: string, key: string): Promise<string> {
  if (!canPresign(env)) return `${origin}/api/media/${encodeKey(key)}`;

  const client = new AwsClient({
    accessKeyId: env.R2_ACCESS_KEY_ID!.trim(),
    secretAccessKey: env.R2_SECRET_ACCESS_KEY!.trim(),
    service: "s3",
    region: "auto",
  });
  const url = new URL(
    `https://${env.R2_ACCOUNT_ID!.trim()}.r2.cloudflarestorage.com/${env.R2_BUCKET_NAME}/${encodeKey(key)}`
  );
  url.searchParams.set("X-Amz-Expires", String(DOWNLOAD_TTL_SECONDS));
  const signed = await client.sign(url.toString(), {
    method: "GET",
    aws: { signQuery: true },
  });
  return signed.url;
}
