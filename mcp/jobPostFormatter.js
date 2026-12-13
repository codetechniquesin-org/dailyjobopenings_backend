// Builds shareable job posts for WhatsApp (*bold*) and Telegram (HTML).

const SITE_URL = (process.env.SITE_URL || "https://dailyjobopenings.online").replace(/\/+$/, "");

const titleCase = (s = "") =>
  s.replace(/\w\S*/g, (w) => w.charAt(0).toUpperCase() + w.slice(1));

const pretty = (v = "") => titleCase(String(v).replace(/_/g, " ").toLowerCase());

const jobUrl = (slug) => `${SITE_URL}/jobs/${slug}`;

function formatExperience(job) {
  if (job.experienceLevel) return job.experienceLevel;
  const { experienceMin: min, experienceMax: max } = job;
  if (min == null && max == null) return null;
  if (min === 0 && (max == null || max === 0)) return "Freshers";
  if (min != null && max != null) return `${min} - ${max} years`;
  return min != null ? `${min}+ years` : `Up to ${max} years`;
}

function formatSalary(job) {
  if (job.salary) return job.salary;
  const { salaryMin: min, salaryMax: max, salaryUnit: unit } = job;
  if (min == null && max == null) return null;
  const range = min != null && max != null ? `${min} - ${max}` : `${min ?? max}`;
  return unit ? `${range} ${unit}` : range;
}

// Some stored arrays hold one newline/comma-separated string; flatten to a single line.
const list = (arr) => {
  if (!Array.isArray(arr)) return null;
  const items = arr
    .flatMap((v) => String(v).split(/[\n,]+/))
    .map((v) => v.trim())
    .filter(Boolean);
  return items.length ? items.join(", ") : null;
};

const escapeHtml = (v) =>
  String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Builds the job post text.
 * @param {object} job            saved Job document (or plain object)
 * @param {string} [displayName]  company name as typed (Company model stores it lowercased)
 * @param {"whatsapp"|"telegram"} [style]  whatsapp = *bold* markup, telegram = HTML parse_mode
 */
function buildJobPost(job, displayName, style = "whatsapp") {
  const company = displayName || titleCase(job.companyName || "");
  const tg = style === "telegram";
  const bold = (t) => (tg ? `<b>${escapeHtml(t)}</b>` : `*${t}*`);
  const plain = (t) => (tg ? escapeHtml(t) : String(t));

  const rows = [
    ["💼 Role", job.jobTitle],
    ["🏢 Company", company],
    ["📍 Location", job.location],
    ["🧑‍💻 Work Mode", job.workMode && pretty(job.workMode)],
    ["📄 Job Type", job.employmentType && pretty(job.employmentType)],
    ["🎓 Qualification", list(job.eligibleDegrees)],
    ["🗓️ Batch", list(job.eligibleBatches)],
    ["⏳ Experience", formatExperience(job)],
    ["💰 Salary", formatSalary(job)],
    ["🛠️ Skills", list((job.skills || []).slice(0, 8))],
    ["⏰ Last Date", job.expiryDate && new Date(job.expiryDate).toDateString()],
  ].filter(([, v]) => v);

  return [
    `🚀 ${bold(`${company} is Hiring!`)}`,
    "",
    ...rows.map(([k, v]) => `${bold(`${k}:`)} ${plain(v)}`),
    "",
    `👉 ${bold("Apply Here:")} ${plain(jobUrl(job.slug))}`,
    "",
    "📢 Share with your friends who are looking for jobs!",
  ].join("\n");
}

const buildWhatsAppMessage = (job, displayName) => buildJobPost(job, displayName, "whatsapp");

module.exports = { buildJobPost, buildWhatsAppMessage, jobUrl, titleCase };
