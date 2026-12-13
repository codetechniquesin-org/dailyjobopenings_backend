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

async function postToTelegram(job, displayName) {
  if (!telegramEnabled()) return { channel: "telegram", skipped: "not configured" };

  try {
    const { data } = await axios.post(
      `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`,
      {
        chat_id: process.env.TELEGRAM_CHANNEL_ID,
        text: buildJobPost(job, displayName, "telegram"),
        parse_mode: "HTML",
        link_preview_options: { is_disabled: false },
      },
      { timeout: 15000 }
    );
    return { channel: "telegram", ok: true, messageId: data.result?.message_id };
  } catch (err) {
    // never log the URL: it contains the bot token
    const reason = err.response?.data?.description || err.message;
    console.error("Telegram post failed:", reason);
    return { channel: "telegram", ok: false, error: reason };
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
        ? `${r.channel}: posted ✅`
        : r.skipped
        ? `${r.channel}: skipped (${r.skipped})`
        : `${r.channel}: FAILED (${r.error})`
    )
    .join("\n");

module.exports = { announceJob, postToTelegram, describeResults, telegramEnabled };
