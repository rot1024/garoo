import type { Env } from "./types";
import { editMessage, sendMessage } from "./discord";
import { D1Store } from "./stores/d1";
import { D1State } from "./stores/state";
import { DropboxStore } from "./stores/dropbox";
import { NotionStore } from "./stores/notion";
import { reconcileDropbox, reconcileR2 } from "./reconcile";
import type { ReconcilePage } from "./reconcile-apply";

// Category reconcile as a background job: started from Discord ("garoo
// reconcile ..."), then advanced a few pages per cron tick. A full scan is far
// more than one invocation's subrequest budget (50 on the free plan), so the
// position lives in D1 and every page is checkpointed.

export const RECONCILE_TARGETS = ["dropbox", "notion", "r2"] as const;
export type ReconcileTarget = (typeof RECONCILE_TARGETS)[number];

const STATE_JOB = "reconcile_job";
const STATE_LOCK = "reconcile_lock";
const LOCK_TTL = 300;

// Per-tick budget. Worst case is Dropbox: 5 lists + 8 × (move + delete, each
// tried twice) = 37 external calls, plus the poll and the progress edit.
const LIMITS: Record<ReconcileTarget, { pages: number; pageSize: number; writes: number }> = {
  dropbox: { pages: 5, pageSize: 200, writes: 8 },
  notion: { pages: 4, pageSize: 100, writes: 20 },
  r2: { pages: 2, pageSize: 300, writes: 20 },
};

// Give up after this many ticks in a row that failed (or died) without progress.
const MAX_ATTEMPTS = 5;

// Restart the Notion query from the last created_time after this many pages, so
// one query never has to page through the whole (10k+ rows) database.
const NOTION_WINDOW_PAGES = 50;

const MAX_ERRORS_KEPT = 3;
const MAX_CHANGES_SHOWN = 15;

export interface ReconcileJob {
  target: ReconcileTarget;
  dry: boolean;
  startedAt: number;
  requestId: string; // Discord message that asked for it
  progressId?: string; // our progress reply, edited every tick
  cursor?: string;
  since?: string; // Notion only: start of the current created_time window
  windowPages: number;
  pageFailed: string[]; // keys that failed on the current page
  attempts: number;
  scanned: number;
  missing: number;
  moved: number;
  deleted: number;
  failed: number;
  changes: Record<string, number>;
  errors: string[];
}

export async function getJob(state: D1State): Promise<ReconcileJob | null> {
  const raw = await state.get(STATE_JOB);
  return raw ? (JSON.parse(raw) as ReconcileJob) : null;
}

export async function startJob(
  state: D1State,
  init: Pick<ReconcileJob, "target" | "dry" | "requestId" | "progressId">
): Promise<void> {
  const job: ReconcileJob = {
    ...init,
    startedAt: Date.now(),
    windowPages: 0,
    pageFailed: [],
    attempts: 0,
    scanned: 0,
    missing: 0,
    moved: 0,
    deleted: 0,
    failed: 0,
    changes: {},
    errors: [],
  };
  await state.put(STATE_JOB, JSON.stringify(job));
}

export async function stopJob(state: D1State): Promise<void> {
  await state.delete(STATE_JOB);
}

/** Null if the target can be reconciled, else why not. */
export function targetProblem(env: Env, target: ReconcileTarget): string | null {
  const ready =
    target === "dropbox"
      ? DropboxStore.fromEnv(env)
      : target === "notion"
        ? NotionStore.fromEnv(env)
        : env.R2;
  return ready ? null : `${target} is not configured`;
}

export function formatJob(job: ReconcileJob, head: string): string {
  const lines = [
    `${head} reconcile ${job.target}${job.dry ? " (dry run)" : ""}`,
    `scanned ~${job.scanned}, ${job.dry ? "to fix" : "fixed"} ${job.moved}` +
      (job.deleted ? `, duplicates deleted ${job.deleted}` : "") +
      `, failed ${job.failed}, not in D1 ${job.missing}`,
  ];
  const changes = Object.entries(job.changes).sort((a, b) => b[1] - a[1]);
  for (const [k, n] of changes.slice(0, MAX_CHANGES_SHOWN)) lines.push(`- \`${k}\`: ${n}`);
  if (changes.length > MAX_CHANGES_SHOWN) {
    lines.push(`- …and ${changes.length - MAX_CHANGES_SHOWN} more kinds`);
  }
  for (const e of job.errors) lines.push(`⚠️ ${e}`);
  return lines.join("\n").slice(0, 1900); // Discord caps a message at 2000
}

/** Advance the running job, if any. Called from cron when the poll was idle. */
export async function tickReconcile(env: Env): Promise<void> {
  const state = D1State.fromEnv(env);
  const d1 = D1Store.fromEnv(env);
  if (!state || !d1) return;
  if (!(await state.get(STATE_JOB))) return;
  if (!(await state.acquireLock(STATE_LOCK, LOCK_TTL))) return;
  try {
    await runTick(env, state, d1);
  } finally {
    await state.delete(STATE_LOCK);
  }
}

async function runTick(env: Env, state: D1State, d1: D1Store): Promise<void> {
  let raw = await state.get(STATE_JOB);
  if (!raw) return;
  const job = JSON.parse(raw) as ReconcileJob;

  // Checkpoint with compare-and-swap: false means the job was stopped (or
  // replaced) meanwhile, so this tick must not write it back.
  const save = async (): Promise<boolean> => {
    const next = JSON.stringify(job);
    if (!(await state.replace(STATE_JOB, raw!, next))) return false;
    raw = next;
    return true;
  };

  if (job.attempts >= MAX_ATTEMPTS) {
    await finish(env, state, job, "❌ gave up:");
    return;
  }
  // Counted before the work, so a tick killed by a platform limit counts too.
  job.attempts++;
  if (!(await save())) return;

  const limits = LIMITS[job.target];
  let writes = limits.writes;
  let done = false;
  try {
    for (let i = 0; i < limits.pages && writes > 0 && !done; i++) {
      const page = await runPage(env, d1, job, limits.pageSize, writes);
      if (!job.dry) writes -= page.moved + page.deleted + page.failed;
      done = applyPage(job, page);
      job.attempts = 0;
      if (!(await save())) return;
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error("reconcile tick failed:", msg);
    addError(job, msg);
    if (!(await save())) return;
  }

  if (done) {
    await finish(env, state, job, job.failed > 0 ? "⚠️ done with failures:" : "✅ done:");
  } else if (job.progressId) {
    await editMessage(
      env.DISCORD_BOT_TOKEN!,
      env.DISCORD_CHANNEL_ID!,
      job.progressId,
      formatJob(job, "⏳")
    ).catch((e) => console.error("reconcile progress failed:", e));
  }
}

function runPage(
  env: Env,
  d1: D1Store,
  job: ReconcileJob,
  pageSize: number,
  maxWrites: number
): Promise<ReconcilePage & { lastCreated?: string }> {
  const opts = { dry: job.dry, maxWrites, skip: job.pageFailed };
  switch (job.target) {
    case "dropbox":
      return reconcileDropbox(DropboxStore.fromEnv(env)!, d1, job.cursor, pageSize, opts);
    case "notion":
      return NotionStore.fromEnv(env)!.reconcileCategories(d1, job.cursor, {
        ...opts,
        since: job.since,
        pageSize,
      });
    case "r2":
      return reconcileR2(env, d1, job.cursor, pageSize, opts);
  }
}

/** Fold a page's result into the job and move its position. True = finished. */
export function applyPage(
  job: ReconcileJob,
  page: ReconcilePage & { lastCreated?: string }
): boolean {
  job.moved += page.moved;
  job.deleted += page.deleted;
  job.failed += page.failed;
  for (const [k, n] of Object.entries(page.changes)) {
    job.changes[k] = (job.changes[k] ?? 0) + n;
  }
  for (const f of page.failedList) addError(job, `${f.key}: ${f.error}`);

  if (page.remaining > 0) {
    // Out of write budget: do this same page again next time. What was fixed no
    // longer drifts; what failed is skipped so it can't block the rest.
    job.pageFailed.push(...page.failedList.map((f) => f.key));
    return false;
  }

  job.pageFailed = [];
  job.scanned += page.scanned;
  job.missing += page.missing;
  if (!page.hasMore) return true;
  job.cursor = page.nextCursor;
  job.windowPages++;
  if (
    job.target === "notion" &&
    job.windowPages >= NOTION_WINDOW_PAGES &&
    page.lastCreated &&
    page.lastCreated !== job.since
  ) {
    job.since = page.lastCreated;
    job.cursor = undefined;
    job.windowPages = 0;
  }
  return false;
}

function addError(job: ReconcileJob, msg: string): void {
  if (job.errors.length < MAX_ERRORS_KEPT) job.errors.push(msg.slice(0, 200));
}

/** Drop the job, then report the outcome as a reply to the request. */
async function finish(env: Env, state: D1State, job: ReconcileJob, head: string): Promise<void> {
  await state.delete(STATE_JOB);
  console.log("reconcile finished:", JSON.stringify({ ...job, cursor: undefined }));
  let text = formatJob(job, head);
  if (job.dry && job.moved > 0 && head.startsWith("✅")) {
    text += `\nTo fix: \`garoo reconcile ${job.target} run\``;
  }
  await sendMessage(
    env.DISCORD_BOT_TOKEN!,
    env.DISCORD_CHANNEL_ID!,
    text,
    job.requestId
  ).catch((e) => console.error("reconcile report failed:", e));
}
