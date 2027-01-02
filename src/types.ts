// Types aligned with Go garoo/model.go

export type MediaType = "photo" | "video";

export interface Media {
  type: MediaType;
  url: string;
}

export interface Author {
  id: string;
  screen_name: string;
  name?: string;
  description?: string;
  avatar?: string;
  provider: string;
}

export interface Post {
  id: string;
  provider: string;
  url: string;
  timestamp: string; // ISO 8601
  content: string;
  author: Author;
  media?: Media[];
  category?: string;
  tags?: string[];
}

export interface Seed {
  url: string;
  provider: string;
  category?: string;
  tags?: string[];
}

export interface Env {
  KV: KVNamespace;
  // "true"/"1" exposes the unauthenticated HTTP action endpoints (debug/admin).
  DEBUG?: string;

  // Static Assets binding: serves the built gallery SPA (web/dist). Requests
  // under /api/* run the Worker first (run_worker_first in wrangler.toml); all
  // other paths fall through to these assets with SPA fallback.
  ASSETS?: Fetcher;

  // Cloudflare Access (Zero Trust) in front of the gallery. The Worker verifies
  // the Access JWT on /api/* against these (see gallery/auth.ts). Unrelated to
  // DEBUG — the gallery is a production surface, not a debug action.
  ACCESS_TEAM_DOMAIN?: string; // e.g. "myteam.cloudflareaccess.com"
  ACCESS_AUD?: string; // the Access application's AUD tag
  X_BEARER_TOKEN?: string; // X API app-only Bearer Token
  // Kept for the archived browser-based provider (providers/x_browser.ts),
  // which may be revived later. Not used by the active X API provider.
  BROWSER?: Fetcher;
  DISCORD_BOT_TOKEN?: string;
  DISCORD_CHANNEL_ID?: string;
  // Owner to @-mention on errors (Go: GAROO_DISCORD_USER). Optional.
  DISCORD_USER_ID?: string;

  // D1 database for post metadata (pictures table)
  DB?: D1Database;

  // R2 bucket for media files (saved alongside Dropbox)
  R2?: R2Bucket;

  // R2 S3 API credentials, used only to presign media download URLs for the MCP
  // server (see mcp/download.ts). Optional: without them the MCP server returns
  // gallery URLs, which need an Access login.
  R2_ACCOUNT_ID?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  R2_BUCKET_NAME?: string; // [vars] in wrangler.toml

  // Dropbox store (client creds as secrets; token state cached in KV)
  DROPBOX_CLIENT_ID?: string;
  DROPBOX_CLIENT_SECRET?: string;
  DROPBOX_BASE_DIR?: string;

  // Notion store
  NOTION_TOKEN?: string;
  NOTION_POST_DB?: string;
  NOTION_SECONDARY_POST_DB?: string;
  NOTION_AUTHOR_DB?: string;
}

export interface WebhookPayload {
  content: string;
}
