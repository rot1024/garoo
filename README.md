# garoo

Tools to automatically save social networking posts by simply posting the URL of the social networking site to Discord.

1. Post a URL to Discord
2. Automatically fetches the post from the SNS
3. Automatically saves the post and its media to databases and files

Runs on [Cloudflare Workers](https://workers.cloudflare.com/). The Worker lives in [`src/`](src/) (config in [`wrangler.toml`](wrangler.toml)) and the gallery in [`web/`](web/).

## Architecture

- **Receiver**: Discord
  - A cron trigger polls the channel every minute (a single-flight lock in D1 prevents overlapping runs)
  - `POST /webhook` accepts `{ "content": "<url> <category> <tags...>" }` for manual/other integrations
- **Provider**: Twitter / X (via the official [X API](https://docs.x.com/x-api), [pay-per-use](https://docs.x.com/x-api/getting-started/pricing) — fetches text, author, photos, and the highest-bitrate mp4 for videos)
- **Stores** (a post is saved to every configured store):
  - **D1** — post metadata (`pictures` table)
  - **Dropbox** — media files (per-author / per-category folders)
  - **R2** — media files (`<base>/<provider>/<category>/<screenname>/<file>`)
  - **Notion** — Post DB / Author DB (and a secondary DB for text posts)

Media-less posts are not stored unless they use the special text category `_`.

## Endpoints

`GET /` (the health check) is always available. The other endpoints are
unauthenticated admin/maintenance actions and are **only served when `DEBUG` is
`"true"`** (otherwise they return 404 — see [Debug mode](#debug-mode)). The
production flow runs via the cron trigger, not these endpoints.

- `GET /` — health check / endpoint list
- `POST /webhook` — process a message (`{ "content": "<url> <category> <tags...>" }`) and save its posts
- `GET /rescan` — backfill: re-process posts that previously failed (bot `❌` replies). Dry-run unless `?dry=0`; resumable via the returned `nextBefore`
- `GET /import-dropbox` — backfill: import existing Dropbox media into R2. Dry-run unless `?dry=0`; resumable via the returned `nextCursor`
- `GET /reconcile?target=r2|dropbox|notion` — sync a store to the D1 categories (D1 is the source of truth). Moves/relabels any item whose category drifted from D1. Idempotent and re-runnable for any future drift; dry-run unless `?dry=0`; resumable via the returned `nextCursor`

### Debug mode

`DEBUG` (a `wrangler.toml` var or secret) gates the action endpoints above. Set
it to `"true"` to run maintenance (`/rescan`, `/import-dropbox`, `/reconcile`,
`/webhook`), then back to `"false"` to lock down. With `DEBUG` off, only `GET /`
responds.

### Categories

D1 is the source of truth for a post's category. If categories drift across
stores (a renamed/normalized category, a missed move, files left in the wrong
folder), normalize D1 first (e.g. `UPDATE pictures SET category=...`) and then
reconcile each store from Discord to bring Dropbox, R2, and Notion back in line:

```
garoo reconcile dropbox        # dry run: count what differs from D1
garoo reconcile dropbox run    # fix it (targets: dropbox | notion | r2)
garoo reconcile dropbox run full  # fix it, ignoring the dry run's findings
garoo reconcile status         # progress of the running job
garoo reconcile stop           # stop it
```

The command only queues a job; the cron then advances it a few pages per minute,
in ticks that have no new Discord messages, and replies with the totals when
done. A finished dry run remembers what it found (up to 1000 items, for 24
hours), and `run` then fixes just those after re-checking D1; without such a list
it scans everything. If some items fail, the next `run` retries just those. One job runs at a time, and only `DISCORD_USER_ID` may use it. An
uncategorized post is moved to `uncategorized/` in Dropbox/R2, and its Category
is cleared in Notion. If a Dropbox file already exists in the right folder, the
stray one is deleted (recoverable from the Dropbox trash). Tags are not synced.

`GET /reconcile` does the same one page at a time, but needs [debug mode](#debug-mode).

## Gallery

A private web gallery for browsing everything garoo has archived, served by the
**same Worker** via [Static Assets](https://developers.cloudflare.com/workers/static-assets/).
The SPA lives in [`web/`](web/) (Vite + React + Tailwind + shadcn/ui +
framer-motion); its build output (`web/dist`) is served for every path
except those the Worker handles, such as `/api/*` and `/mcp` (`run_worker_first`
in `wrangler.toml`).

- **Pinterest-style masonry** (row-major, variable heights) with animated
  filtering, image loading skeletons, and infinite scroll that pages as soon as
  the shortest column is reached. Clicking the **garoo** logo resets filters and
  scrolls to the top.
- **Filters** (state lives in the URL; collapsed behind a toggle on mobile):
  category, tag, author, and provider (searchable multi-select checklists); a
  media-type checklist (種類 = 画像 / 動画 / メディアなし, default 画像+動画);
  IME-aware free-text search; and sort by post date or registration date
  (asc/desc) plus a **seeded random shuffle** (🔀; the seed is kept in the URL so
  paging stays consistent). Media-less/text posts show as solid-colour tiles.
- **Detail view** — a modal over the still-mounted gallery (so scroll and filters
  are preserved), or a full page on a direct `/p/<provider>/<id>` link. Full-size
  media (carousel for multi-media), open-in-new-tab, the post date linking to the
  original, registration date/order, and inline **category/tag editing** (with an
  unsaved-changes confirm). ←/→ or the edge arrows page between posts.
- **Media** is streamed from the private R2 bucket through `/api/media/...`
  (Access-gated, with Range support). R2 keys aren't stored in D1 — they're
  reconstructed from each row using the shared layout in
  [`stores/r2key.ts`](src/stores/r2key.ts), the same code the R2 store
  writes with. Editing a category also moves the post's R2 objects and updates
  the failure-fallback placeholder shown for any media that 404s.

### Editing categories/tags from the gallery

D1 is the source of truth. A category change via the gallery updates D1 **and**
moves the post's R2 objects to the new category path (the gallery keeps
resolving them). Dropbox and Notion are brought in line with the existing
`garoo reconcile` command (see [Categories](#categories)).

### Auth

The gallery is protected by **Cloudflare Access (Zero Trust)**, independent of
`DEBUG` (it's a production surface, not a maintenance action). There is no
password in the app: Access handles login (e.g. a one-time PIN mailed to the
owner, or Google) in front of the Worker's hostname, and the SPA just loads.

Defence in depth: the Worker also verifies the Access JWT (`Cf-Access-Jwt-Assertion`
header / `CF_Authorization` cookie — RS256 against the team's certs, plus issuer,
audience and expiry) on every gated `/api/*` request, so a hostname that isn't
behind Access (e.g. a preview URL) still can't read the data. Requests to
`localhost` (`wrangler dev`) skip the check. If the Access session expires
mid-browse, the gallery asks you to reload, which goes back through Access.

Setup:

1. Zero Trust dashboard → **Access → Applications → Add → Self-hosted**, with the
   gallery hostname (e.g. `garoo.<subdomain>.workers.dev`) as the domain, and an
   **Allow** policy for your e-mail. (Or Workers → `garoo` → Settings → Domains &
   Routes → `workers.dev` → enable **Cloudflare Access**, then edit the
   generated application's policy.) Also cover/disable **Preview URLs**.
2. Copy the application's **Application Audience (AUD) Tag**.
3. Set the Worker secrets:

   ```sh
   npx wrangler secret put ACCESS_TEAM_DOMAIN   # e.g. myteam.cloudflareaccess.com
   npx wrangler secret put ACCESS_AUD           # the AUD tag from step 2
   ```

Note that Access covers the whole hostname, so the DEBUG-gated endpoints
(`/webhook`, `/rescan`, ...) also need an Access login (or a service token).
The cron-driven Discord polling is unaffected.

### API

All under `/api/*`, Access-gated except `/api/health` and `/api/session`.

- `GET /api/health` — health check
- `GET /api/session` — whether the request carries a valid Access JWT
- `GET /api/pictures` — list posts (keyset pagination). Params: `sort`
  (`newest|oldest|added_desc|added_asc|random`), `seed` (for `random`),
  `category` (repeatable; empty = uncategorized), `tag` (repeatable), `provider`
  (repeatable), `author` (repeatable), `mediaset` (comma list of
  `image|video|none`; absent = image+video), `q` (repeatable, AND), `since` /
  `until` (post date, `YYYY-MM-DD` UTC, inclusive), `cursor`, `limit`
- `GET /api/facets` — category / tag / provider / author counts for the filters
- `GET /api/pictures/<provider>/<id>` — a single post
- `PATCH /api/pictures/<provider>/<id>` — edit `{ category?, tags? }`
- `GET /api/media/<key>` — stream an R2 media object
- `GET /api/backfill-media` — one-off maintenance: backfill `media_url`/`count`
  for legacy rows imported without them, from the actual R2 objects (idempotent;
  resumable via `?cursor`; dry-run unless `?dry=0`)

### Registration date & legacy imports

`registered_at` records when garoo first saved a post (the D1 store upserts, so
re-processing keeps the original time and `picture_id` order). Rows imported from
the old app predate this, so the modal falls back to a **登録順 #picture_id** for
them. Those same imports also lacked `media_url`/`count`; run
`GET /api/backfill-media?dry=0` (in a loop until `nextCursor` is null) to restore
them from R2 so they display with the correct extension/count.

### Local development

```sh
# terminal 1 — Worker + API + local D1/R2 on :8787
npx wrangler dev
# terminal 2 — Vite dev server on :5173, proxying /api to :8787
cd web && npm install && npm run dev
```

Set `DROPBOX_BASE_DIR` in `.dev.vars` for local runs (the gallery needs no
auth on `localhost`).
Pushes to `main` are deployed by the Cloudflare Git integration (see
[Deployment](#deployment)). For a manual deploy, run `npm run deploy` (or `npx wrangler deploy`); the
`[build]` command in `wrangler.toml` builds `web/` first so the Static Assets are
up to date.

## MCP server

`/mcp` on the same Worker is a read-only [MCP](https://modelcontextprotocol.io/)
server (stateless Streamable HTTP), so an AI client can search the archive and
fetch its media. The code is in [`src/mcp/`](src/mcp/) and shares its queries
with the gallery API.

| Tool | What it does |
|------|--------------|
| `search_posts` | Search by text, category, tag, author, provider, media type and post date, with sorting and paging |
| `get_post` | One post by ID |
| `list_facets` | Categories, tags, authors or providers, with counts |
| `view_image` | One image, inline (up to 2 MB) |
| `get_download_urls` | URLs for a post's archived images/videos |

### Auth

Same as the gallery: Access protects the hostname and the Worker verifies the
Access JWT. MCP clients log in with OAuth, which Access handles through
[Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/).
In the Zero Trust dashboard, edit the gallery's Access application →
**Advanced settings** → turn on **Managed OAuth**, then allow the clients you use:

- Claude Code: **Allow localhost clients** (and **Allow loopback clients**)
- claude.ai: add `https://claude.ai/api/mcp/auth_callback` to **Allowed redirect URIs**

Use the gallery's existing application rather than a new one for `/mcp`: the
Worker accepts only the `ACCESS_AUD` audience.

### Connecting

```sh
claude mcp add --transport http garoo https://<gallery hostname>/mcp
```

Then run `/mcp` in Claude Code to log in. In claude.ai, add the same URL as a
custom connector.

For unattended clients, create an Access
[service token](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/),
add a **Service Auth** policy for it to the application, and send the
`CF-Access-Client-Id` and `CF-Access-Client-Secret` headers.

### Media downloads

By default `get_download_urls` returns gallery URLs, which need an Access login
(or the service token headers). To let the client download files directly (e.g.
with `curl`), create an R2 API token with **Object Read only** permission on the
`garoo` bucket and set:

```sh
npx wrangler secret put R2_ACCOUNT_ID
npx wrangler secret put R2_ACCESS_KEY_ID
npx wrangler secret put R2_SECRET_ACCESS_KEY
```

It then returns presigned R2 URLs, valid for one hour. These bypass Access:
anyone who has such a URL can download that one file until it expires.

## Commands (post in Discord)

- `garoo login dropbox` → returns the Dropbox authorize URL
- `garoo login dropbox <code>` → exchanges the code and stores the refresh token in KV
- `garoo reconcile <dropbox|notion|r2> [run [full]]` / `garoo reconcile status` / `garoo reconcile stop` → sync a store to the D1 categories (see [Categories](#categories))
- `garoo help`

## Deployment

```sh
npm install
npm run typecheck

# Create resources
npx wrangler d1 create garoo          # set the database_id in wrangler.toml
npx wrangler r2 bucket create garoo

# Configure secrets
npx wrangler secret put X_BEARER_TOKEN             # app Bearer Token from https://console.x.com
npx wrangler secret put DISCORD_BOT_TOKEN
npx wrangler secret put DISCORD_CHANNEL_ID
npx wrangler secret put DISCORD_USER_ID            # optional: @-mention on errors; required for `garoo reconcile`
npx wrangler secret put DROPBOX_CLIENT_ID
npx wrangler secret put DROPBOX_CLIENT_SECRET
npx wrangler secret put DROPBOX_BASE_DIR           # e.g. /garo
npx wrangler secret put NOTION_TOKEN
npx wrangler secret put NOTION_POST_DB
npx wrangler secret put NOTION_SECONDARY_POST_DB
npx wrangler secret put NOTION_AUTHOR_DB
npx wrangler secret put ACCESS_TEAM_DOMAIN         # Cloudflare Access gating the gallery
npx wrangler secret put ACCESS_AUD                 # (see Auth)
npx wrangler secret put R2_ACCOUNT_ID              # optional: direct media downloads
npx wrangler secret put R2_ACCESS_KEY_ID           # for the MCP server
npx wrangler secret put R2_SECRET_ACCESS_KEY       # (see MCP server)

npm run deploy                                     # builds web/ first via [build]
```

After the first setup, pushes to `main` are built and deployed by the Cloudflare
Git integration (Workers Builds). Settings of the `garoo` Worker
(**Settings > Build**):

| Setting | Value |
|---------|-------|
| Root directory | `/` (the default) |
| Build command | *(empty)* |
| Deploy command | `npx wrangler deploy` |
| Build variable | `NODE_VERSION=20` |

The defaults work: `wrangler deploy` runs the `[build]` command in
`wrangler.toml`, which builds `web/`.

The Dropbox token (refresh token) is stored in KV under `dropbox_token`; seed it with `garoo login dropbox`. The Dropbox app needs the `files.content.write` and `files.content.read` scopes.

## Notion database properties

### Post DB

| Name | Type |
| --- | --- |
| Name | Title |
| ID | Text |
| Author Name | Text |
| Author ID | Text |
| Author | Reference to Author DB |
| Description | Text |
| Category | Select |
| Tags | Multiselect |
| Provider | Select |
| URL | URL |
| Date | Date |
| Media | Files |
| Media Raw | Files |
| Index | Number |
| Count | Number |

### Author DB

| Name | Type |
| --- | --- |
| Name | Title |
| ID | Text |
| User Name | Text |
| Screenname | Text |
| Provider | Select |
| Avatar | Files |

### Secondary post DB

Used for text posts (category `_`).

| Name | Type |
| --- | --- |
| Name | Title |
| ID | Text |
| Author Name | Text |
| Author ID | Text |
| Description | Text |
| Category | Select |
| Tags | Multiselect |
| Provider | Select |
| URL | URL |
| Date | Date |

## License

[MIT License](LICENSE)
