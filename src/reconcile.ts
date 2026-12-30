import type { Env } from "./types";
import { DropboxStore } from "./stores/dropbox";
import { D1Store } from "./stores/d1";
import { NotionStore } from "./stores/notion";
import { normBase } from "./stores/r2key";
import {
  applyDrift,
  type Drift,
  type Outcome,
  type ReconcileOptions,
  type ReconcilePage,
} from "./reconcile-apply";

const PROVIDER = "twitter";
const DEFAULT_CATEGORY = "uncategorized";
const FILENAME_RE = /^(.+)_(\d{15,})(?:_\d+)?\.[A-Za-z0-9]+$/;

/** Canonical folder/category for a D1 category value (empty → uncategorized). */
export function canonical(d1cat: string): string {
  return d1cat.length > 0 ? d1cat : DEFAULT_CATEGORY;
}

/** Retry a Dropbox write on 429 (too_many_write_operations) with backoff. */
async function retry429<T>(fn: () => Promise<T>, tries = 3): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (i < tries - 1 && (msg.includes("(429)") || msg.includes("too_many_write"))) {
        await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
        continue;
      }
      throw e;
    }
  }
}

/**
 * General, D1-driven reconcile: scan a store and bring any item whose category
 * doesn't match D1 (the source of truth) into line. Idempotent and re-runnable
 * for any future drift — not tied to a specific rename list.
 *   ?target=r2        — move R2 objects to their D1 category prefix
 *   ?target=dropbox   — move Dropbox files to their D1 category folder
 *   ?target=notion    — update Notion Category select to match D1
 * Paginate via the returned nextCursor; dry-run unless ?dry=0.
 */
export async function handleReconcile(url: URL, env: Env): Promise<Response> {
  const target = url.searchParams.get("target");
  const dry = url.searchParams.get("dry") !== "0" && url.searchParams.get("dry") !== "false";
  const cursor = url.searchParams.get("cursor") ?? undefined;

  const d1 = D1Store.fromEnv(env);
  if (!d1) return Response.json({ error: "D1 required" }, { status: 400 });

  if (target === "r2") {
    if (!env.R2) return Response.json({ error: "R2 not configured" }, { status: 400 });
    const limit = Math.min(Number(url.searchParams.get("limit") ?? "15") || 15, 50);
    return Response.json({ status: "ok", dry, ...(await reconcileR2(env, d1, cursor, limit, { dry })) });
  }

  if (target === "dropbox") {
    const dropbox = DropboxStore.fromEnv(env);
    if (!dropbox) return Response.json({ error: "Dropbox not configured" }, { status: 400 });
    const limit = Math.min(Number(url.searchParams.get("limit") ?? "30") || 30, 100);
    return Response.json({ status: "ok", dry, ...(await reconcileDropbox(dropbox, d1, cursor, limit, { dry })) });
  }

  if (target === "notion") {
    const notion = NotionStore.fromEnv(env);
    if (!notion) return Response.json({ error: "Notion not configured" }, { status: 400 });
    return Response.json({ status: "ok", dry, ...(await notion.reconcileCategories(d1, cursor, { dry })) });
  }

  return Response.json({ error: "target must be r2 | dropbox | notion" }, { status: 400 });
}

function r2Prefix(env: Env): string {
  const base = normBase(env.DROPBOX_BASE_DIR);
  return `${base ? `${base}/` : ""}${PROVIDER}/`;
}

/**
 * Move one R2 object to its category folder. get→put streams count against the
 * connection limit, so buffer the object (arrayBuffer closes the get stream).
 */
export async function fixR2(env: Env, d: Drift): Promise<Outcome> {
  const prefix = r2Prefix(env);
  const o = await env.R2!.get(d.key);
  if (!o) return "gone"; // already moved by a prior run
  const data = await o.arrayBuffer();
  const newKey = `${prefix}${d.to}/${d.key.slice(prefix.length + d.from.length + 1)}`;
  await env.R2!.put(newKey, data, { httpMetadata: o.httpMetadata });
  await env.R2!.delete(d.key);
  return "moved";
}

export async function reconcileR2(
  env: Env,
  d1: D1Store,
  cursor: string | undefined,
  limit: number,
  opts: ReconcileOptions
): Promise<ReconcilePage> {
  const prefix = r2Prefix(env);
  const listing = await env.R2!.list({ prefix, cursor, limit });

  const items = listing.objects
    .map((o) => {
      const after = o.key.slice(prefix.length); // <cat>/<...>/<file>
      const cat = after.slice(0, after.indexOf("/"));
      const m = FILENAME_RE.exec(after.slice(after.lastIndexOf("/") + 1));
      return m ? { key: o.key, cat, id: m[2] } : null;
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  const cats = await d1.getCategories([...new Set(items.map((x) => x.id))], PROVIDER);
  let ok = 0;
  let missing = 0;
  const drifted: Drift[] = [];
  for (const it of items) {
    const d1cat = cats.get(it.id);
    if (d1cat === undefined) missing++;
    else if (it.cat === canonical(d1cat)) ok++;
    else drifted.push({ key: it.key, id: it.id, from: it.cat, to: canonical(d1cat) });
  }

  const applied = await applyDrift(drifted, opts, 4, (d) => fixR2(env, d));

  return {
    scanned: listing.objects.length,
    ok,
    missing,
    ...applied,
    hasMore: listing.truncated,
    nextCursor: listing.truncated ? listing.cursor : undefined,
  };
}

function dropboxRoot(dropbox: DropboxStore): string {
  return `${dropbox.baseDirPath()}/${PROVIDER}/`;
}

// Parallel writes to one Dropbox account hit "too_many_write_operations" (429),
// so write one at a time.
export const DROPBOX_WRITE_CONCURRENCY = 1;

/** Move one Dropbox file to its category folder. */
export async function fixDropbox(dropbox: DropboxStore, d: Drift): Promise<Outcome> {
  const filename = d.key.slice(d.key.lastIndexOf("/") + 1);
  try {
    await retry429(() =>
      dropbox.moveFile(d.key, `${dropboxRoot(dropbox)}${d.to}/${filename}`)
    );
    return "moved";
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes("from_lookup/not_found")) return "gone"; // already moved
    // "to/conflict" → the file already exists in the right folder → this one is
    // a redundant duplicate; remove it (recoverable from Dropbox trash).
    if (!msg.includes("to/conflict")) throw e;
    await retry429(() => dropbox.deleteFile(d.key));
    return "deleted";
  }
}

export async function reconcileDropbox(
  dropbox: DropboxStore,
  d1: D1Store,
  cursor: string | undefined,
  limit: number,
  opts: ReconcileOptions
): Promise<ReconcilePage> {
  const root = dropboxRoot(dropbox);
  const { files, cursor: nextCursor, hasMore } = await dropbox.listFolder(cursor, limit);

  const items = files
    .map((path) => {
      const filename = path.slice(path.lastIndexOf("/") + 1);
      const m = FILENAME_RE.exec(filename);
      if (!m) return null;
      // <base>/twitter/<cat>/<...>/<file>; "" when it isn't in a category folder
      const rest = path.startsWith(root.toLowerCase()) ? path.slice(root.length) : "";
      return { path, id: m[2], cat: rest.includes("/") ? rest.split("/")[0] : "" };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  const cats = await d1.getCategories([...new Set(items.map((x) => x.id))], PROVIDER);
  let ok = 0;
  let missing = 0;
  const drifted: Drift[] = [];
  for (const it of items) {
    const d1cat = cats.get(it.id);
    if (d1cat === undefined) {
      missing++;
      continue;
    }
    const to = canonical(d1cat);
    // Dropbox paths are case-insensitive (listFolder returns path_lower).
    if (it.cat === to.toLowerCase()) {
      ok++;
      continue;
    }
    drifted.push({ key: it.path, id: it.id, from: it.cat, to });
  }

  const applied = await applyDrift(drifted, opts, DROPBOX_WRITE_CONCURRENCY, (d) => fixDropbox(dropbox, d));

  return { scanned: files.length, ok, missing, ...applied, hasMore, nextCursor };
}
