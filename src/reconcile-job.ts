import type { Env } from "./types";
import { editMessage, sendMessage } from "./discord";
import { D1Store } from "./stores/d1";
import { D1State } from "./stores/state";
import { DropboxStore } from "./stores/dropbox";
import { NotionStore } from "./stores/notion";
import { notionCategory } from "./post";
import {
  DROPBOX_WRITE_CONCURRENCY,
  canonical,
  fixDropbox,
  fixR2,
  reconcileDropbox,
  reconcileR2,
} from "./reconcile";
import { applyDrift, type Drift, type ReconcilePage } from "./reconcile-apply";

// Category reconcile as a background job: started from Discord ("garoo
// reconcile ..."), then advanced a few pages per cron tick. A full scan is far
// more than one invocation's subrequest budget (50 on the free plan), so the
// position lives in D1 and every page is checkpointed. A finished dry run leaves
// the list of what it found (the "plan"), so the following `run` fixes just those
// items instead of scanning everything again. A run that had failures leaves the
// failed items the same way, so the next `run` retries only those.

export const RECONCILE_TARGETS = ["dropbox", "notion", "r2"] as const;
export type ReconcileTarget = (typeof RECONCILE_TARGETS)[number];

const STATE_JOB = "reconcile_job";
const STATE_LOCK = "reconcile_lock";
const statePlan = (t: ReconcileTarget) => `reconcile_plan:${t}`;
const LOCK_TTL = 300;

// Per-tick budget. Worst case is Dropbox: 5 lists + 6 × (move + delete, each
// tried 3 times) = 41 external calls, plus the poll and the progress edit.
const LIMITS: Record<ReconcileTarget, { pages: number; pageSize: number; writes: number }> = {
  dropbox: { pages: 5, pageSize: 200, writes: 6 },
  notion: { pages: 4, pageSize: 100, writes: 20 },
  r2: { pages: 2, pageSize: 300, writes: 20 },
};

// Give up after this many ticks in a row that failed (or died) without progress.
const MAX_ATTEMPTS = 5;

// Restart the Notion query from the last created_time after this many pages, so
// one query never has to page through the whole (10k+ rows) database.
const NOTION_WINDOW_PAGES = 50;

// A plan is only kept up to this many items (it is one D1 value), and only
// trusted for this long; otherwise `run` does a full scan.
const MAX_PLAN_ITEMS = 1000;
const PLAN_MAX_AGE_MS = 24 * 60 * 60 * 1000;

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
  found?: Drift[]; // dry run: what was found so far (dropped if too many)
  unfixed?: Drift[]; // run: what failed (dropped if too many)
  plan?: Drift[]; // run: fix exactly these instead of scanning
  planPos?: number;
}

interface Plan {
  at: number;
  items: Drift[];
}

/** What the last dry run found (or the last run failed to fix), if still usable. */
export async function getPlan(state: D1State, target: ReconcileTarget): Promise<Drift[] | null> {
  const raw = await state.get(statePlan(target));
  if (!raw) return null;
  const plan = JSON.parse(raw) as Plan;
  return Date.now() - plan.at <= PLAN_MAX_AGE_MS ? plan.items : null;
}

export async function getJob(state: D1State): Promise<ReconcileJob | null> {
  const raw = await state.get(STATE_JOB);
  return raw ? (JSON.parse(raw) as ReconcileJob) : null;
}

export async function startJob(
  state: D1State,
  init: Pick<ReconcileJob, "target" | "dry" | "requestId" | "progressId" | "plan">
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
    found: init.dry ? [] : undefined,
    unfixed: init.dry ? undefined : [],
    planPos: init.plan ? 0 : undefined,
  };
  // A new dry run replaces the old findings, even if it never finishes.
  if (init.dry) await state.delete(statePlan(init.target));
  await state.put(STATE_JOB, JSON.stringify(job));
}

export async function stopJob(env: Env, state: D1State, job: ReconcileJob): Promise<void> {
  await state.delete(STATE_JOB);
  await editProgress(env, job, "🛑 stopped:");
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
    `${head} reconcile ${job.target}${job.dry ? " (dry run)" : job.plan ? " (remembered items)" : ""}`,
    `${job.plan ? "checked" : "scanned"} ~${job.scanned}, ${job.dry ? "to fix" : "fixed"} ${job.moved}` +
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
      const page = job.plan
        ? await runPlanPage(env, d1, job, writes)
        : await runPage(env, d1, job, limits.pageSize, writes);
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
  } else {
    await editProgress(env, job, "⏳");
  }
}

async function editProgress(env: Env, job: ReconcileJob, head: string): Promise<void> {
  if (!job.progressId) return;
  await editMessage(
    env.DISCORD_BOT_TOKEN!,
    env.DISCORD_CHANNEL_ID!,
    job.progressId,
    formatJob(job, head)
  ).catch((e) => console.error("reconcile progress failed:", e));
}

/**
 * Fix the next few items of the plan. D1 is asked again for the category, which
 * may have changed since the dry run.
 */
async function runPlanPage(
  env: Env,
  d1: D1Store,
  job: ReconcileJob,
  maxWrites: number
): Promise<ReconcilePage> {
  const pos = job.planPos ?? 0;
  const items = job.plan!.slice(pos, pos + maxWrites);
  const cats = await d1.getCategories([...new Set(items.map((d) => d.id))], "twitter");
  let ok = 0;
  let missing = 0;
  const drifted: Drift[] = [];
  for (const d of items) {
    const cat = cats.get(d.id);
    if (cat === undefined) {
      missing++;
      continue;
    }
    const to = job.target === "notion" ? notionCategory(cat) : canonical(cat);
    // Notion has no category in the key, so its page is set even if D1 is back
    // to what the dry run saw.
    if (job.target !== "notion" && to.toLowerCase() === d.from.toLowerCase()) ok++;
    else drifted.push({ ...d, to });
  }
  const applied = await applyDrift(
    drifted,
    { dry: false },
    job.target === "dropbox" ? DROPBOX_WRITE_CONCURRENCY : job.target === "notion" ? 1 : 4,
    (d) => {
      switch (job.target) {
        case "dropbox":
          return fixDropbox(DropboxStore.fromEnv(env)!, d);
        case "notion":
          return NotionStore.fromEnv(env)!.fixCategory(d);
        case "r2":
          return fixR2(env, d);
      }
    }
  );
  return {
    scanned: items.length,
    ok,
    missing,
    ...applied,
    hasMore: pos + items.length < job.plan!.length,
  };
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
  if (job.plan) job.planPos = (job.planPos ?? 0) + page.scanned;
  if (job.found && page.drifted) {
    job.found.push(...page.drifted);
    if (job.found.length > MAX_PLAN_ITEMS) job.found = undefined;
  }
  if (job.unfixed) {
    job.unfixed.push(...page.failedList.map((f) => f.item));
    if (job.unfixed.length > MAX_PLAN_ITEMS) job.unfixed = undefined;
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
  const done = !head.startsWith("❌");
  const remember = job.dry ? job.found : job.failed > 0 ? job.unfixed : undefined;
  if (done && remember) {
    // Notion windows overlap by a page or so, hence the dedupe by key.
    const items = [...new Map(remember.map((d) => [d.key, d])).values()];
    const plan: Plan = { at: Date.now(), items };
    await state.put(statePlan(job.target), JSON.stringify(plan));
  } else if (done && !job.dry && job.failed === 0) {
    await state.delete(statePlan(job.target)); // all fixed; nothing left to reuse
  }
  await state.delete(STATE_JOB);
  console.log(
    "reconcile finished:",
    JSON.stringify({ ...job, cursor: undefined, found: undefined, unfixed: undefined, plan: undefined })
  );
  await editProgress(env, job, head);
  let text = formatJob(job, head);
  if (done && !job.dry && job.failed > 0 && remember) {
    text += `\nTo retry the failed: \`garoo reconcile ${job.target} run\``;
  }
  if (done && job.dry && job.moved > 0) {
    text += `\nTo fix: \`garoo reconcile ${job.target} run\``;
    if (!job.found) text += " (too many to remember, so it scans everything again)";
  }
  await sendMessage(
    env.DISCORD_BOT_TOKEN!,
    env.DISCORD_CHANNEL_ID!,
    text,
    job.requestId
  ).catch((e) => console.error("reconcile report failed:", e));
}
