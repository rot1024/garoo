/** One item whose category in a store doesn't match D1. */
export interface Drift {
  key: string; // R2 key / Dropbox path / Notion page id
  id: string; // post id
  from: string; // category in the store ("" = none)
  to: string; // category it should have ("" = none)
}

export type Outcome = "moved" | "deleted" | "gone";

export interface ReconcileOptions {
  dry: boolean;
  /** Max items to fix in this call; the rest is reported as `remaining`. */
  maxWrites?: number;
  /** Keys not to try again (they already failed on this page). */
  skip?: string[];
}

export interface ApplyResult {
  moved: number; // fixed (or, when dry, would be fixed)
  deleted: number; // redundant duplicates removed
  failed: number;
  failedList: Array<{ key: string; error: string; item: Drift }>;
  changes: Record<string, number>; // "from → to" → count
  remaining: number; // drifted items left over because of maxWrites
  drifted?: Drift[]; // dry only: what was found
}

export interface ReconcilePage extends ApplyResult {
  scanned: number;
  ok: number;
  missing: number; // not in D1
  hasMore: boolean;
  nextCursor?: string;
}

/** Fix drifted items with limited concurrency (or just count them when dry). */
export async function applyDrift(
  drifted: Drift[],
  opts: ReconcileOptions,
  concurrency: number,
  fix: (d: Drift) => Promise<Outcome>
): Promise<ApplyResult> {
  const res: ApplyResult = {
    moved: 0,
    deleted: 0,
    failed: 0,
    failedList: [],
    changes: {},
    remaining: 0,
  };
  const count = (d: Drift) => {
    const k = `${d.from || "(none)"} → ${d.to || "(none)"}`;
    res.changes[k] = (res.changes[k] ?? 0) + 1;
  };

  if (opts.dry) {
    drifted.forEach(count);
    res.moved = drifted.length;
    res.drifted = drifted;
    return res;
  }

  const skip = new Set(opts.skip ?? []);
  const todo = drifted.filter((d) => !skip.has(d.key));
  const batch = todo.slice(0, opts.maxWrites ?? todo.length);
  res.remaining = todo.length - batch.length;

  for (let i = 0; i < batch.length; i += concurrency) {
    await Promise.all(
      batch.slice(i, i + concurrency).map(async (d) => {
        try {
          const outcome = await fix(d);
          if (outcome === "gone") return;
          res[outcome]++;
          count(d);
        } catch (e) {
          const error = e instanceof Error ? e.message : String(e);
          console.error(`reconcile failed for ${d.key}: ${error}`);
          res.failed++;
          res.failedList.push({ key: d.key, error, item: d });
        }
      })
    );
  }
  return res;
}
