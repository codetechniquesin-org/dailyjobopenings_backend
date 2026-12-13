// Remote MCP server (Streamable HTTP, stateless) so Claude / ChatGPT can post jobs.
//
// Connector URL:  https://<your-backend>/mcp/<MCP_SECRET>
// (Clients that support headers may instead use /mcp with "Authorization: Bearer <MCP_SECRET>")

const crypto = require("crypto");
const express = require("express");
const slugify = require("slugify");
const { z } = require("zod");
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");

const Job = require("../models/job");
const Admin = require("../models/admin");
const { findOrCreateCompany } = require("../services/companyService");
const { checkDuplicateJob } = require("../services/duplicateCheckService");
const { sendJobAlerts } = require("../controllers/jobController");
const { buildWhatsAppMessage, jobUrl } = require("./jobPostFormatter");
const { announceJob, describeResults } = require("../services/channelService");

/* ---------------- auth ---------------- */

function isAuthorized(req) {
  const secret = process.env.MCP_SECRET;
  if (!secret || secret.length < 24) return false; // MCP disabled unless a strong secret is set

  const header = req.headers.authorization || "";
  const provided =
    req.params.key || (header.startsWith("Bearer ") ? header.slice(7).trim() : "");

  const a = Buffer.from(provided);
  const b = Buffer.from(secret);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ---------------- helpers ---------------- */

let cachedAdminId;
async function getPostingAdminId() {
  if (cachedAdminId) return cachedAdminId;
  const query = process.env.MCP_ADMIN_EMAIL
    ? { email: process.env.MCP_ADMIN_EMAIL.toLowerCase().trim() }
    : { role: "super_admin" };
  const admin = await Admin.findOne(query).select("_id").sort({ createdAt: 1 }).lean();
  if (!admin) throw new Error("No admin found to attribute MCP-posted jobs to (set MCP_ADMIN_EMAIL).");
  cachedAdminId = admin._id;
  return cachedAdminId;
}

const text = (t) => ({ content: [{ type: "text", text: t }] });
const errorText = (t) => ({ content: [{ type: "text", text: t }], isError: true });

/* ---------------- tool schemas ---------------- */

const strList = (desc) => z.array(z.string()).optional().describe(desc);

const jobInput = {
  // required
  companyName: z.string().min(1).describe("Hiring company name, properly capitalised, e.g. 'Infosys'"),
  jobTitle: z.string().min(1).describe("Job title, e.g. 'Software Engineer Trainee'"),
  location: z.string().min(1).describe("Display location, e.g. 'Bangalore, Hyderabad' or 'Remote'"),
  jobDescription: z.string().min(1).describe("Full job description, cleaned up (plain text or simple markdown)"),

  // company
  companyWebsite: z.string().optional(),
  companyCareersLink: z.string().optional(),
  companyLogo: z.string().optional().describe("Logo image URL, only if known"),
  aboutCompany: z.string().optional(),
  perks: strList("Perks / benefits"),

  // role
  jobRole: z.string().optional().describe("Short role, e.g. 'Backend Developer'"),
  jobFunction: z.string().optional(),
  jobCategory: z.enum(["IT", "NON_IT", "BANKING"]).optional(),
  workMode: z.enum(["ONSITE", "REMOTE", "HYBRID"]).optional(),
  employmentType: z
    .enum(["FULL_TIME", "PART_TIME", "CONTRACT", "INTERNSHIP", "APPRENTICESHIP", "TEMPORARY", "FREELANCE"])
    .optional(),
  hiringType: z.enum(["DIRECT", "OFF_CAMPUS", "ON_CAMPUS"]).optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  country: z.string().optional(),

  // experience & salary
  experienceLevel: z.string().optional().describe("Display text, e.g. 'Freshers' or '2-5 years'"),
  experienceMin: z.number().optional().describe("Years"),
  experienceMax: z.number().optional().describe("Years"),
  salary: z.string().optional().describe("Display text, e.g. '4.5 - 6 LPA'"),
  salaryMin: z.number().optional(),
  salaryMax: z.number().optional(),
  salaryUnit: z.string().optional().describe("LPA, Monthly or Hourly"),
  salaryDisclosed: z.boolean().optional(),

  // eligibility
  eligibleDegrees: strList("e.g. ['B.E', 'B.Tech', 'MCA']"),
  eligibleBatches: z.array(z.number().int()).optional().describe("Passing-out years, e.g. [2024, 2025]"),
  eligibleBranches: strList("e.g. ['CSE', 'IT', 'ECE']"),
  openings: z.number().int().optional(),

  // content
  jobSummary: z.string().optional().describe("2-3 sentence summary"),
  responsibilities: strList("Bullet points"),
  qualifications: strList("Bullet points"),
  skills: strList("Key skills"),
  tags: strList("Search tags"),
  highlights: strList("Key highlights"),
  selectionProcess: strList("Ordered rounds, e.g. ['Online test', 'Technical interview', 'HR']"),
  applicationSteps: strList("How to apply, step by step"),
  importantInstructions: strList(),
  careerGrowth: z.string().optional(),

  // links & dates
  jobLink: z.string().describe("Official apply link from the JD. Ask the user if the JD has none."),
  expiryDate: z.string().optional().describe("Last date to apply, ISO format YYYY-MM-DD"),

  // posting options
  badge: z.enum(["FEATURED", "HOT", "NEW", "REMOTE", "URGENT"]).optional(),
  status: z.enum(["ACTIVE", "DRAFT"]).optional().describe("Default ACTIVE (live). DRAFT keeps it hidden."),
  force: z
    .boolean()
    .optional()
    .describe("Post even if a similar job was posted in the last 15 days. Only set after the user confirms."),
  shareToChannels: z
    .boolean()
    .optional()
    .describe("Auto-post to the Telegram channel. Default true; set false only if the user asks not to."),
};

/* ---------------- server factory ---------------- */

function buildServer() {
  const server = new McpServer(
    { name: "dailyjobopenings", version: "1.0.0" },
    {
      instructions:
        "Tools for posting jobs to Daily Job Openings (dailyjobopenings.online). When the user pastes a job " +
        "description, extract every field you can into post_job (never invent salary, dates or links), then " +
        "show the user the returned WhatsApp message verbatim in a code block so it is easy to copy.",
    }
  );

  server.registerTool(
    "post_job",
    {
      title: "Post a job",
      description:
        "Publish a job to dailyjobopenings.online from a job description. Extract fields from the JD; only " +
        "companyName, jobTitle, location, jobDescription and jobLink are required. Automatically checks for " +
        "duplicates first, then auto-posts ACTIVE jobs to the Telegram channel. Returns the live job URL, " +
        "channel results and a ready-to-copy WhatsApp message.",
      inputSchema: jobInput,
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ force, shareToChannels = true, ...data }) => {
      try {
        if (!force) {
          const dupes = await checkDuplicateJob(data);
          if (dupes.length) {
            const lines = dupes.map(
              (d) => `- [${d.confidence}] ${d.jobTitle} @ ${d.location} (${jobUrl(d.slug)})`
            );
            return text(
              "NOT POSTED: similar jobs from this company were posted in the last 15 days:\n" +
                lines.join("\n") +
                "\n\nAsk the user whether to post anyway; if yes, call post_job again with force: true."
            );
          }
        }

        const adminId = await getPostingAdminId();
        const company = await findOrCreateCompany(data, adminId);

        // same slug rule as controllers/jobController.js createJob
        const slug = slugify(
          `${company.companyName}-${data.jobTitle}-${data.location}-${data.jobRole || ""}-${data.experienceLevel || ""}-${data.eligibleBatches || ""}`,
          { lower: true, strict: true }
        );
        if (await Job.exists({ slug })) {
          return errorText(`A job with the same details already exists: ${jobUrl(slug)}`);
        }

        const job = await new Job({
          ...data,
          expiryDate: data.expiryDate ? new Date(data.expiryDate) : undefined,
          company: company._id,
          companyName: company.companyName,
          companyLogo: company.companyLogo || data.companyLogo,
          slug,
          createdBy: adminId,
          postedDate: new Date(),
        }).save();

        // sendJobAlerts is wrapped in asyncHandler, which returns undefined (not a promise),
        // so wrap it to get a promise; alert failures must never fail the post.
        Promise.resolve()
          .then(() => sendJobAlerts(job))
          .catch((e) => console.error("MCP job alert error:", e.message));

        const channels = shareToChannels
          ? describeResults(await announceJob(job, data.companyName))
          : "channels: skipped (shareToChannels: false)";

        return text(
          `✅ Job posted (${job.status}): ${jobUrl(job.slug)}\nJob ID: ${job._id}\n\n` +
            `Channel posting:\n${channels}\n\n` +
            "WhatsApp message (show this to the user in a code block):\n\n" +
            buildWhatsAppMessage(job, data.companyName)
        );
      } catch (err) {
        console.error("MCP post_job error:", err);
        return errorText(`Failed to post job: ${err.message}`);
      }
    }
  );

  server.registerTool(
    "check_duplicate_job",
    {
      title: "Check for duplicate job",
      description: "Check whether a similar job (same company, similar title) was posted in the last 15 days.",
      inputSchema: {
        companyName: z.string(),
        jobTitle: z.string(),
        location: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const dupes = await checkDuplicateJob(args);
      if (!dupes.length) return text("No similar jobs found in the last 15 days.");
      return text(
        dupes.map((d) => `- [${d.confidence}] ${d.jobTitle} @ ${d.location} (${jobUrl(d.slug)})`).join("\n")
      );
    }
  );

  server.registerTool(
    "get_whatsapp_message",
    {
      title: "Get WhatsApp message for a job",
      description: "Build the copyable WhatsApp post for an already-posted job, by slug or job URL.",
      inputSchema: { slugOrUrl: z.string().describe("Job slug or full job URL") },
      annotations: { readOnlyHint: true },
    },
    async ({ slugOrUrl }) => {
      const slug = slugOrUrl.trim().replace(/\/+$/, "").split("/").pop();
      const job = await Job.findOne({ slug }).lean();
      if (!job) return errorText(`No job found with slug "${slug}".`);
      return text(buildWhatsAppMessage(job));
    }
  );

  server.registerTool(
    "share_job_to_channels",
    {
      title: "Share a job to channels",
      description:
        "Post an already-published job to the Telegram channel, by slug or job URL. Use to retry a failed " +
        "channel post or to share a job that was not auto-shared. Do not call for a job that was just shared.",
      inputSchema: { slugOrUrl: z.string().describe("Job slug or full job URL") },
      annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ slugOrUrl }) => {
      const slug = slugOrUrl.trim().replace(/\/+$/, "").split("/").pop();
      const job = await Job.findOne({ slug }).lean();
      if (!job) return errorText(`No job found with slug "${slug}".`);
      return text(describeResults(await announceJob(job)));
    }
  );

  server.registerTool(
    "list_recent_jobs",
    {
      title: "List recent jobs",
      description: "List the most recently posted jobs.",
      inputSchema: { limit: z.number().int().min(1).max(50).optional().describe("Default 10") },
      annotations: { readOnlyHint: true },
    },
    async ({ limit = 10 }) => {
      const jobs = await Job.find()
        .sort({ createdAt: -1 })
        .limit(limit)
        .select("jobTitle companyName location status slug createdAt")
        .lean();
      if (!jobs.length) return text("No jobs found.");
      return text(
        jobs
          .map(
            (j) =>
              `- ${j.jobTitle} | ${j.companyName} | ${j.location} | ${j.status} | ` +
              `${j.createdAt.toISOString().slice(0, 10)} | ${jobUrl(j.slug)}`
          )
          .join("\n")
      );
    }
  );

  return server;
}

/* ---------------- express router ---------------- */

const router = express.Router();
router.use(express.json({ limit: "1mb" })); // JDs can be long; global parser caps at 10kb

async function handleMcp(req, res) {
  if (!isAuthorized(req)) {
    return res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null });
  }

  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined }); // stateless
  res.on("close", () => {
    transport.close();
    server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("MCP request error:", err);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    }
  }
}

const methodNotAllowed = (req, res) =>
  res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });

for (const path of ["/", "/:key"]) {
  router.post(path, handleMcp);
  router.get(path, methodNotAllowed);
  router.delete(path, methodNotAllowed);
}

module.exports = router;
