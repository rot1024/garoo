import type { Env } from "./types";
import { sendMessage } from "./discord";
import { DropboxStore } from "./stores/dropbox";
import { D1State } from "./stores/state";
import {
  RECONCILE_TARGETS,
  formatJob,
  getJob,
  getPlan,
  startJob,
  stopJob,
  targetProblem,
  type ReconcileTarget,
} from "./reconcile-job";

const CMD = "garoo";
const HELP = [
  "garoo login <service> <code?>",
  "garoo reconcile <dropbox|notion|r2> — count items whose category differs from D1",
  "garoo reconcile <dropbox|notion|r2> run — fix what the last dry run found or the last run failed on (or scan and fix, if none)",
  "garoo reconcile <dropbox|notion|r2> run full — always scan everything",
  "garoo reconcile status | stop",
  "garoo help",
].join("\n");

/** Whether a message is a garoo command (e.g. "garoo login dropbox"). */
export function isCommand(content: string): boolean {
  return content === CMD || content.startsWith(CMD + " ");
}

/**
 * Handle a garoo command, replying in the Discord channel. Mirrors
 * garoo/command.go: `login <service> <code?>` (Dropbox OAuth) and `help`; plus
 * `reconcile` (owner only), which queues a job that cron advances.
 */
export async function processCommand(
  content: string,
  env: Env,
  replyToMessageId: string,
  authorId: string
): Promise<void> {
  const reply = (msg: string) =>
    sendMessage(
      env.DISCORD_BOT_TOKEN!,
      env.DISCORD_CHANNEL_ID!,
      msg,
      replyToMessageId
    ).catch((e) => console.error("command reply failed:", e));

  const args = content.trim().split(/\s+/).slice(1); // drop the leading "garoo"
  const sub = args[0];

  if (!sub || sub === "help") {
    await reply(HELP);
    return;
  }

  if (sub === "login") {
    const service = args[1];
    const code = args[2];

    if (service === "dropbox") {
      const dropbox = DropboxStore.fromEnv(env);
      if (!dropbox) {
        await reply("dropbox is not configured (need client id/secret/base dir)");
        return;
      }
      if (!code) {
        await reply(
          `Authorize, then send \`garoo login dropbox <code>\`:\n${dropbox.authUrl()}`
        );
        return;
      }
      try {
        await dropbox.exchangeCode(code);
        await reply("DONE");
      } catch (e) {
        await reply(`login failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      return;
    }

    await reply("not found");
    return;
  }

  if (sub === "reconcile") {
    // It moves and deletes files, so only the owner may use it.
    if (!env.DISCORD_USER_ID || authorId !== env.DISCORD_USER_ID) {
      await reply("reconcile is only for the owner (DISCORD_USER_ID)");
      return;
    }
    await reconcileCommand(args.slice(1), env, replyToMessageId, reply);
    return;
  }

  await reply(`unknown command: ${sub}`);
}

async function reconcileCommand(
  args: string[],
  env: Env,
  requestId: string,
  reply: (msg: string) => Promise<string | undefined | void>
): Promise<void> {
  const state = D1State.fromEnv(env);
  if (!state) {
    await reply("D1 is not configured");
    return;
  }
  const [what, mode, full, ...rest] = args;
  const job = await getJob(state);

  if ((what === "status" || what === "stop") && !mode) {
    if (!job) {
      await reply("no reconcile is running");
      return;
    }
    if (what === "stop") await stopJob(env, state, job);
    await reply(formatJob(job, what === "stop" ? "🛑 stopped:" : "⏳"));
    return;
  }

  const target = RECONCILE_TARGETS.find((t) => t === what) as ReconcileTarget | undefined;
  if (!target || (mode && mode !== "run") || (full && full !== "full") || rest.length > 0) {
    await reply(HELP);
    return;
  }
  if (job) {
    await reply(formatJob(job, "already running:"));
    return;
  }
  const problem = targetProblem(env, target);
  if (problem) {
    await reply(problem);
    return;
  }
  const dry = mode !== "run";
  const plan = dry || full ? null : await getPlan(state, target);
  const how = dry
    ? "dry run"
    : plan
      ? `${plan.length} remembered item(s)`
      : "full scan";
  const progressId = (await reply(`⏳ reconcile ${target} (${how}) queued`)) || undefined;
  await startJob(state, { target, dry, requestId, progressId, plan: plan ?? undefined });
}
