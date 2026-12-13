// Auto-announces newly posted jobs to social channels.
//
// Telegram setup (env vars):
//   TELEGRAM_BOT_TOKEN   token from @BotFather
//   TELEGRAM_CHANNEL_ID  "@yourchannel" (public) or "-100..." numeric id (private)
// The bot must be an admin of the channel with "Post messages" permission.
// If either variable is missing, Telegram posting is skipped.

const axios = require("axios");
const { buildJobPost } = require("../mcp/jobPostFormatter");

const telegramEnabled = () =>
  Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHANNEL_ID);

const MAX_ATTEMPTS = 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Network errors can have an empty message (e.g. Node's AggregateError), so fall back to the code.
const errorReason = (err) =>
  err.response?.data?.description ||
  err.message ||
  err.code ||
  err.errors?.map((e) => e.code || e.message).join(", ") ||
  "unknown network error";

// Retry only when the message was most likely NOT delivered: connection failures, 429, 5xx.
// A response timeout (ECONNABORTED) is not retried: Telegram may have posted it already,
// and retrying would duplicate the post in the channel.
function retryDelayMs(err, attempt) {
  const status = err.response?.status;
  if (status === 429) return ((err.response.data?.parameters?.retry_after || 3) + 1) * 1000;
  if (status >= 500) return 2000 * attempt;
  if (!err.response && err.code !== "ECONNABORTED") return 2000 * attempt;
  return null; // 400/401/403 etc. are config problems, retrying won't help
}

async function postToTelegram(job, displayName) {
  if (!telegramEnabled()) return { channel: "telegram", skipped: "not configured" };

  const payload = {
    chat_id: process.env.TELEGRAM_CHANNEL_ID,
    text: buildJobPost(job, displayName, "telegram"),
    parse_mode: "HTML",
    link_preview_options: { is_disabled: false },
  };

  for (let attempt = 1; ; attempt++) {
    try {
      const { data } = await axios.post(
        `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`,
        payload,
        { timeout: 15000 }
      );
      return { channel: "telegram", ok: true, messageId: data.result?.message_id, attempts: attempt };
    } catch (err) {
      // never log err.config / the URL: it contains the bot token
      const reason = errorReason(err);
      const delay = attempt < MAX_ATTEMPTS ? retryDelayMs(err, attempt) : null;
      console.error(`Telegram post attempt ${attempt}/${MAX_ATTEMPTS} failed: ${reason}`);
      if (delay == null) {
        return { channel: "telegram", ok: false, error: `${reason} (after ${attempt} attempt${attempt > 1 ? "s" : ""})` };
      }
      await sleep(delay);
    }
  }
}

/** Posts a job to every configured channel. Never throws. Only ACTIVE jobs are announced. */
async function announceJob(job, displayName) {
  if (job.status && job.status !== "ACTIVE") return [{ channel: "all", skipped: `job is ${job.status}` }];
  return Promise.all([postToTelegram(job, displayName)]);
}

const describeResults = (results) =>
  results
    .map((r) =>
      r.ok
        ? `${r.channel}: posted ✅${r.attempts > 1 ? ` (after ${r.attempts} attempts)` : ""}`
        : r.skipped
        ? `${r.channel}: skipped (${r.skipped})`
        : `${r.channel}: FAILED (${r.error})`
    )
    .join("\n");

module.exports = { announceJob, postToTelegram, describeResults, telegramEnabled };
