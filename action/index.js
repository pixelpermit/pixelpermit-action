import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { findDeletedSnapshots, readBaseSnapshot, restoreBaseSnapshots } from "./snapshot-base.js";

async function main() {
  const adminApiKey = process.env["INPUT_ADMIN-API-KEY"] || process.env.PIXELPERMIT_ADMIN_API_KEY;
  delete process.env["INPUT_ADMIN-API-KEY"];
  delete process.env.PIXELPERMIT_ADMIN_API_KEY;
  if (adminApiKey) {
    console.log(`::add-mask::${adminApiKey.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`);
  }
  const redact = (value) => adminApiKey ? value.replaceAll(adminApiKey, "***") : value;

  const eventPath = process.env.GITHUB_EVENT_PATH;
  const workspace = process.env.GITHUB_WORKSPACE;
  if (!eventPath || !workspace) {
    throw new Error("GITHUB_EVENT_PATH and GITHUB_WORKSPACE are required");
  }

  const reportPath = path.resolve(workspace, process.env["INPUT_REPORT-PATH"] || "visual-report/visual-report.json");
  const relativeReportPath = path.relative(workspace, reportPath);
  if (relativeReportPath.startsWith("..") || path.isAbsolute(relativeReportPath)) {
    throw new Error("report-path must stay inside GITHUB_WORKSPACE");
  }
  const event = JSON.parse(fs.readFileSync(eventPath, "utf8"));
  const pullRequest = event.pull_request;
  if (!pullRequest || !event.repository?.owner?.login || !event.repository?.name) {
    throw new Error("This action must run for a pull_request event");
  }

  if (pullRequest.head.repo?.id !== pullRequest.base.repo?.id) {
    throw new Error("Visual Review requires a same-repository pull request");
  }
  const apiUrl = process.env["INPUT_API-URL"];
  if (!apiUrl) {
    throw new Error("Set the action's api-url to the PixelPermit Node service's HTTPS origin. " +
      "If the workflow uses vars.PIXELPERMIT_SERVICE_URL, configure that repository variable in GitHub Actions settings.");
  }
  const endpoint = new URL(apiUrl);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password ||
      endpoint.pathname !== "/" || endpoint.search || endpoint.hash) {
    throw new Error("api-url must be an HTTPS origin");
  }
  const baseUrl = endpoint.origin;

  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: workspace, encoding: "utf8" }).trim();
  if (sha !== process.env.GITHUB_SHA) {
    throw new Error("Checkout must match the GitHub pull request merge commit");
  }
  restoreBaseSnapshots(workspace, process.env["INPUT_BASELINE-SHA"] || pullRequest.base.sha);
  process.env.VISUAL_REVIEW_OUTPUT_DIR = path.dirname(reportPath);
  process.env.VISUAL_REVIEW_REPORT_FILE = reportPath;
  fs.rmSync(reportPath, { force: true });
  const reporterPath = fileURLToPath(new URL("../src/playwright-reporter.ts", import.meta.url));
  const deleted = findDeletedSnapshots(workspace, pullRequest.base.sha, pullRequest.head.sha);
  const deletedDirectory = deleted.length ? fs.mkdtempSync(path.join(tmpdir(), "pixelpermit-deleted-")) : undefined;
  let testExitCode;
  try {
    if (deletedDirectory) {
      stageDeletedSnapshots(workspace, pullRequest.base.sha, deleted, deletedDirectory);
    }
    testExitCode = await runPlaywright(workspace, reporterPath, process.env["INPUT_PLAYWRIGHT-CONFIG"], deletedDirectory);
  } finally {
    if (deletedDirectory) fs.rmSync(deletedDirectory, { recursive: true, force: true });
  }
  console.log(`Playwright exited with code ${testExitCode}`);

  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  if (!Array.isArray(report.changes)) {
    throw new Error("The report JSON must contain a changes array");
  }

  const token = await actionsToken(`${baseUrl}/ci/github`);
  const headers = new Headers({ authorization: `Bearer ${token}`, "content-type": "application/json" });
  if (adminApiKey) {
    try {
      headers.set("x-pixelpermit-admin-key", adminApiKey);
    } catch {
      throw new Error("The PixelPermit admin API key is not a valid HTTP header value");
    }
  }
  const response = await fetch(`${baseUrl}/api/reports`, {
    method: "POST",
    redirect: "error",
    headers,
    body: JSON.stringify({
      owner: event.repository.owner.login,
      repo: event.repository.name,
      pullNumber: pullRequest.number,
      headSha: pullRequest.head.sha,
      baseSha: pullRequest.base.sha,
      reportUrl: process.env.GITHUB_SERVER_URL + "/" +
        event.repository.full_name + "/actions/runs/" + process.env.GITHUB_RUN_ID,
      changes: report.changes.map((change) => ({
        ...change,
        screenshots: Object.fromEntries(Object.entries(change.screenshots ?? {}).map(([kind, file]) => {
          if (!/^assets\/[a-f0-9]{16}-(expected|actual|diff)\.(png|webp)$/.test(file)) {
            throw new Error("Invalid screenshot path in the visual report");
          }
          const type = path.extname(file).slice(1);
          const data = fs.readFileSync(path.join(path.dirname(reportPath), file)).toString("base64");
          return [kind, { type, data }];
        })),
      })),
      nonVisualFailures: report.nonVisualFailures || (testExitCode !== 0 && !report.changes.length ? 1 : 0),
      passedTests: report.passedTests,
    }),
  });

  if (!response.ok) {
    const detail = redact(await response.text());
    throw new Error(`Visual Review rejected the report (${response.status}): ${detail}`);
  }

  const result = await response.json();
  if (!["success", "waiting", "failure"].includes(result.status)) {
    throw new Error("PixelPermit did not return a valid review status");
  }
  if (result.status === "failure") {
    process.exitCode = 1;
  } else if (result.status === "waiting") {
    const message = `${report.changes.length} screenshot change(s) await review. Resolve the PixelPermit conversations in the pull request.`;
    console.log(`::warning::${message}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      const reportId = typeof result.reportUrl === "string" && result.reportUrl.split("/").at(-1);
      const expectedUrl = `${baseUrl}/github/review/${reportId}`;
      const reportLink = reportId && /^[a-f0-9]{64}$/.test(reportId) && result.reportUrl === expectedUrl
        ? `\n\n[Open the screenshot comparison](${expectedUrl})` : "";
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## PixelPermit · Review required\n\n${message}${reportLink}\n`);
    }
  }
  console.log(`Visual Review accepted report: ${redact(JSON.stringify(result))}`);
}

function stageDeletedSnapshots(workspace, baseSha, files, directory) {
  fs.mkdirSync(path.join(directory, "assets"));
  const changes = files.map((file) => {
    const baseline = readBaseSnapshot(workspace, baseSha, file);
    if (!baseline) throw new Error(`Deleted snapshot is missing from the base commit: ${file}`);
    const snapshotId = createHash("sha256").update(file).digest("hex").slice(0, 16);
    const expected = `assets/${snapshotId}-expected${path.extname(file).toLowerCase()}`;
    fs.writeFileSync(path.join(directory, expected), baseline);
    return {
      title: path.posix.basename(file).slice(-300),
      path: file,
      line: 1,
      snapshotId,
      summary: "This baseline screenshot was deleted on the pull request.",
      screenshots: { expected },
    };
  });
  fs.writeFileSync(path.join(directory, "changes.json"), JSON.stringify(changes));
}

function runPlaywright(workspace, reporterPath, config, deletedDirectory) {
  const require = createRequire(path.join(workspace, "package.json"));
  const cli = require.resolve("@playwright/test/cli");
  const env = { ...process.env };
  delete env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  delete env.ACTIONS_ID_TOKEN_REQUEST_URL;
  if (deletedDirectory) {
    env.VISUAL_REVIEW_DELETED_DIRECTORY = deletedDirectory;
  } else {
    delete env.VISUAL_REVIEW_DELETED_DIRECTORY;
  }
  // In default mode Playwright captures missing baselines and reports them as soft errors.
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [cli, "test", ...(config ? ["--config", config] : []),
        "--update-snapshots=default", "--forbid-only", "--reporter", `list,${reporterPath}`],
      {
        cwd: workspace,
        env,
        stdio: "inherit",
      },
    );
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? 1));
  });
}

async function actionsToken(audience) {
  const url = new URL(requiredInput("ACTIONS_ID_TOKEN_REQUEST_URL"));
  url.searchParams.set("audience", audience);
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${requiredInput("ACTIONS_ID_TOKEN_REQUEST_TOKEN")}` },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`GitHub Actions refused the ID token request (${response.status})`);
  }
  return (await response.json()).value;
}

function requiredInput(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required action input: ${name}`);
  }
  return value;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
