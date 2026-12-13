import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { basename, relative, resolve, sep } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { FullResult, Reporter, TestCase, TestResult, TestStep } from "@playwright/test/reporter";
import type { SnapshotMetadata } from "./gitlab/model.js";
import type { PassedVisualTest, VisualChange } from "./report.js";

export interface ScreenshotSet {
  expected?: string;
  actual?: string;
  diff?: string;
}

export interface ReportEntry {
  change: Omit<VisualChange, "line"> & { line?: number };
  screenshots: ScreenshotSet;
  metadata?: SnapshotMetadata;
  anchor?: string;
}

interface VisualReportFile {
  changes: Array<VisualChange & { screenshots: ScreenshotSet }>;
  nonVisualFailures: number;
  passedTests: PassedVisualTest[];
}

type DeletedChange = VisualChange & { screenshots: { expected: string } };

export default class PlaywrightVisualReporter implements Reporter {
  private readonly outputDirectory = resolve(
    process.env.VISUAL_REVIEW_OUTPUT_DIR ?? "visual-report",
  );
  private readonly deletedDirectory = process.env.VISUAL_REVIEW_DELETED_DIRECTORY;
  private readonly deletedChanges: DeletedChange[] = this.deletedDirectory
    ? JSON.parse(readFileSync(resolve(this.deletedDirectory, "changes.json"), "utf8")) : [];
  private readonly deletedSnapshotPaths = new Set(this.deletedChanges.map(({ path }) => resolve(path)));
  private readonly entries = new Map<string, ReportEntry & { change: VisualChange }>();
  private readonly passedTests = new Map<string, PassedVisualTest>();
  private readonly testsWithChanges = new Set<string>();
  private readonly writes: Promise<void>[] = [];
  private nonVisualFailures = 0;

  onError(): void {
    this.nonVisualFailures += 1;
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    if (result.status === "passed" && test.expectedStatus === "passed") {
      if (this.passedTests.size < 200 && !this.testsWithChanges.has(test.id) &&
          !test.parent.project()?.ignoreSnapshots && hasPassedSnapshot(result.steps)) {
        const title = test.titlePath().slice(2).filter(Boolean).join(" › ").slice(0, 300).trim();
        const project = getProjectName(test);
        if (title) {
          this.passedTests.set(JSON.stringify([title, project]), { title, ...(project && { project }), status: "passed" });
        }
      }
      return;
    }
    if (result.status === "skipped" ||
        (result.status === "passed" && test.expectedStatus !== "failed") ||
        (result.status === "failed" && test.expectedStatus === "failed")) {
      return;
    }
    const messages = result.errors.map((error) => stripVTControlCharacters(error.message ?? ""));
    const missingBaselines = messages.filter((message) => message.includes("A snapshot doesn't exist at"));
    const visualError = (message: string) =>
      message.includes("A snapshot doesn't exist at") || /\.(?:toHaveScreenshot|toMatchSnapshot)\(expected\) failed/.test(message);
    if (result.status !== "failed" || !messages.some(visualError)) {
      this.nonVisualFailures += 1;
      return;
    }

    const groups = new Map<string, Map<keyof ScreenshotSet, TestResult["attachments"][number]>>();
    for (const attachment of result.attachments) {
      const match = attachmentPattern.exec(attachment.name);
      if (!match || !/^image\/(?:png|webp)$/.test(attachment.contentType) || (!attachment.path && !attachment.body)) continue;
      const [, snapshotName, kind] = match;
      const group = groups.get(snapshotName) ?? new Map();
      group.set(kind.toLowerCase() as keyof ScreenshotSet, attachment);
      groups.set(snapshotName, group);
    }
    let visualChanges = 0;
    const project = getProjectName(test);
    for (const [snapshotName, group] of groups) {
      const expected = group.get("expected");
      const expectedPath = expected?.path;
      const missingBaseline = missingBaselines.length > 0 && (!expected ||
        (expectedPath && missingBaselines.some((message) => message.includes(expectedPath))));
      if (!group.has("actual") || (!expected && !missingBaseline)) continue;
      visualChanges += 1;
      if (expectedPath && this.deletedSnapshotPaths.has(resolve(expectedPath))) continue;

      const snapshotId = createHash("sha256").update(`${test.id}\0${snapshotName}`).digest("hex").slice(0, 16);
      const screenshots: ScreenshotSet = {};
      for (const [kind, attachment] of group) {
        if (missingBaseline && kind !== "actual") continue;
        const assetName = this.assetName(snapshotId, kind, attachment);
        screenshots[kind] = `assets/${assetName}`;
        this.writes.push(this.copyAttachment(attachment, assetName));
      }
      const title = [...test.titlePath(), snapshotName].filter(Boolean).join(" › ");
      this.entries.set(snapshotId, {
        change: {
          title: title.slice(0, 300),
          ...getSourceLocation(test, result),
          snapshotId,
          ...(project && { project }),
          summary: missingBaseline
            ? "This screenshot has no baseline on the pull request's base commit."
            : "Playwright screenshot comparison did not match the stored baseline.",
        },
        screenshots,
      });
    }
    if (visualChanges > 0) {
      this.testsWithChanges.add(test.id);
    }
    if (visualChanges < messages.length || messages.some((message) => !visualError(message))) {
      this.nonVisualFailures += 1;
    }
  }

  async onEnd(result: FullResult): Promise<void> {
    await mkdir(resolve(this.outputDirectory, "assets"), { recursive: true });
    await Promise.all(this.writes);
    if (result.status !== "passed" && this.nonVisualFailures === 0 && this.testsWithChanges.size === 0) {
      this.nonVisualFailures = 1;
    }
    const entries = [...this.entries.values()];
    if (this.deletedDirectory) {
      for (const { screenshots, ...change } of this.deletedChanges) {
        const file = screenshots.expected;
        await copyFile(resolve(this.deletedDirectory, file), resolve(this.outputDirectory, file));
        entries.push({ change, screenshots });
      }
    }
    const report: VisualReportFile = {
      changes: entries.map(({ change, screenshots }) => ({ ...change, screenshots })),
      nonVisualFailures: this.nonVisualFailures,
      passedTests: [...this.passedTests.values()],
    };
    await writeFile(
      process.env.VISUAL_REVIEW_REPORT_FILE ?? resolve(this.outputDirectory, "visual-report.json"),
      `${JSON.stringify(report, null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      resolve(this.outputDirectory, "index.html"),
      addReportViewer(renderHtml(entries)),
      "utf8",
    );
  }

  private assetName(snapshotId: string, name: keyof ScreenshotSet, attachment: TestResult["attachments"][number]): string {
    const source = `${snapshotId}\0${name}\0${attachment.path ?? ""}`;
    const hash = createHash("sha256").update(source).digest("hex").slice(0, 16);
    const extension = attachment.contentType === "image/webp" ? ".webp" : ".png";
    return `${hash}-${name}${extension}`;
  }

  private async copyAttachment(
    attachment: TestResult["attachments"][number],
    assetName: string,
  ): Promise<void> {
    await mkdir(resolve(this.outputDirectory, "assets"), { recursive: true });
    const target = resolve(this.outputDirectory, "assets", assetName);
    if (attachment.path) {
      await copyFile(attachment.path, target);
    } else if (attachment.body) {
      await writeFile(target, attachment.body);
    }
  }
}

function getProjectName(test: TestCase): string | undefined {
  return test.parent.project()?.name.trim().slice(0, 100).trim() || undefined;
}

function hasPassedSnapshot(steps: TestStep[]): boolean {
  for (const step of steps) {
    if (step.error || step.annotations?.some(({ type }) => type === "skip")) continue;
    if (step.category === "expect") {
      if (/^Expect "(?:soft )?toHaveScreenshot(?:\(|")/.test(step.title)) return true;
      if (/^Expect "(?:soft )?toMatchSnapshot"/.test(step.title)) {
        // This matcher also accepts text snapshots. Its passing steps only expose the expected name.
        const expected: unknown = step.params?.expected;
        const name = expected && typeof expected === "object" && "name" in expected ? expected.name : expected;
        const file: unknown = Array.isArray(name) ? name.at(-1) : name;
        if (typeof file === "string" && /\.(?:png|webp)$/i.test(file)) return true;
      }
    }
    if (hasPassedSnapshot(step.steps)) return true;
  }
  return false;
}

export function renderReportEntries(entries: ReportEntry[], lazy = false): string {
  return entries.length === 0
    ? '<p class="empty">No visual differences were reported.</p>'
    : entries.map(({ change, screenshots, metadata, anchor }) => `
      <article${anchor ? ` id="${escapeHtml(anchor)}"` : ""}>
        <h2>${escapeHtml(change.title)}</h2>
        <p>${escapeHtml(change.summary)}</p>${metadata ? `
        <p class="context">Role: ${escapeHtml(metadata.role ?? "Not specified")} · Browser: ${escapeHtml(metadata.browser ?? "Not specified")}</p>` : ""}
        <p class="location">${escapeHtml(change.path)}${change.line ? `:${change.line}` : ""}</p>
        <div class="images">
          ${renderImage("Baseline", screenshots.expected, lazy)}
          ${renderImage("Current", screenshots.actual, lazy)}
          ${renderImage("Difference", screenshots.diff, lazy)}
        </div>
      </article>`).join("\n");
}

export function renderHtml(entries: ReportEntry[], context = ""): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Visual Review report</title>
  <style>
    body{font:16px/1.5 system-ui,sans-serif;margin:2rem;color:#17202a;background:#f5f7fa}
    main{max-width:1200px;margin:auto}article{background:white;border:1px solid #dfe4ea;border-radius:8px;padding:1.25rem;margin:1rem 0}
    .location,.empty{color:#596579}.images{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:1rem}
    figure{margin:0}img{width:100%;height:auto;border:1px solid #dfe4ea}figcaption{font-weight:600;margin:.4rem 0}
  </style>
</head>
<body><main><h1>Visual Review report</h1>${context ? `<p>${escapeHtml(context)}</p>` : ""}${renderReportEntries(entries)}</main></body>
</html>\n`;
}

// Add the viewer to the delivered HTML. The stored GitHub report is also the
// comparison fingerprint, so presentation changes must leave that HTML intact.
export function addReportViewer(html: string): string {
  return html.replace("</head>", () => `<style>${reportViewerStyles}</style>\n<script>${reportViewerScript}</script>\n</head>`);
}

const reportViewerStyles = `
  body {
    margin: clamp(.75rem, 3vw, 2.5rem);
    color: #152724;
    background: #f0f5f3;
  }
  main { max-width: 1420px; }
  h1 { font-size: clamp(1.7rem, 4vw, 2.5rem); letter-spacing: -.04em; }
  article {
    border-color: #d5e0dc;
    border-radius: 14px;
    padding: clamp(.8rem, 2vw, 1.5rem);
  }
  article h2 { margin: 0; font-size: 1.15rem; overflow-wrap: anywhere; }
  article:target { outline: 2px solid #075b46; scroll-margin-top: 1rem; }
  article p { margin: .35rem 0; }
  .location { font-family: ui-monospace, monospace; font-size: .82rem; overflow-wrap: anywhere; }
  .viewer-tools {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: .45rem;
    margin: 1.15rem 0 .65rem;
  }
  .viewer-tools button {
    border: 1px solid #c9d8d1;
    border-radius: 7px;
    padding: .4rem .7rem;
    background: white;
    color: #1c342d;
    font: inherit;
    font-size: .875rem;
    cursor: pointer;
  }
  .viewer-tools button:hover { background: #e8f4ee; }
  .viewer-tools button[aria-pressed=true] { border-color: #075b46; background: #075b46; color: white; }
  .viewer-tools :focus-visible { outline: 2px solid #075b46; outline-offset: 3px; }
  .viewer-range { display: flex; align-items: center; gap: .45rem; font-size: .85rem; }
  .viewer-range[hidden] { display: none; }
  .viewer-range input { width: 7rem; accent-color: #075b46; }
  .viewer-range output { min-width: 3ch; font-variant-numeric: tabular-nums; }
  .images[data-mode] {
    position: relative;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: .6rem;
  }
  .images[data-mode] img { display: block; box-sizing: border-box; }
  .images[data-mode]:not([data-mode=difference]) .viewer-diff,
  .images[data-mode=difference] .viewer-baseline,
  .images[data-mode=difference] .viewer-current { display: none; }
  .images:is([data-mode=difference], [data-mode=swipe], [data-mode=overlay]) { grid-template-columns: minmax(0, 1fr); }
  .images:is([data-mode=swipe], [data-mode=overlay]) figure { grid-area: 1 / 1; align-self: start; }
  .images:is([data-mode=swipe], [data-mode=overlay]) figcaption { display: none; }
  .images[data-mode=swipe] { cursor: ew-resize; touch-action: pan-y; }
  .images[data-mode=swipe] .viewer-baseline {
    z-index: 1;
    clip-path: inset(0 calc(100% - var(--viewer-position, 50%)) 0 0);
  }
  .images[data-mode=swipe]::after {
    content: "";
    position: absolute;
    inset-block: 0;
    left: var(--viewer-position, 50%);
    z-index: 2;
    border-left: 2px solid #fff;
    box-shadow: 0 0 0 1px #075b46;
    pointer-events: none;
  }
  .images[data-mode=overlay] .viewer-current { z-index: 1; opacity: var(--viewer-position, 50%); }
`;

const reportViewerScript = `
  document.addEventListener("DOMContentLoaded", () => {
    for (const images of document.querySelectorAll(".images")) {
      const figures = new Map(Array.from(images.querySelectorAll("figure"),
        figure => [figure.querySelector("figcaption")?.textContent, figure]));
      const baseline = figures.get("Baseline");
      const current = figures.get("Current");
      const diff = figures.get("Difference");
      if (!baseline || !current) continue;

      baseline.classList.add("viewer-baseline");
      current.classList.add("viewer-current");
      diff?.classList.add("viewer-diff");

      const toolbar = document.createElement("div");
      toolbar.className = "viewer-tools";
      toolbar.setAttribute("role", "group");
      toolbar.setAttribute("aria-label", "Screenshot comparison mode");
      toolbar.innerHTML = '<button type="button" data-mode="side">Side by side</button>' +
        '<button type="button" data-mode="swipe">Swipe</button>' +
        '<button type="button" data-mode="overlay">Overlay</button>' +
        '<button type="button" data-mode="difference">Difference</button>' +
        '<label class="viewer-range" hidden><span></span><input type="range" min="0" max="100" value="50">' +
        '<output aria-hidden="true">50%</output></label>';
      if (!diff) toolbar.querySelector('[data-mode="difference"]').remove();
      const buttons = toolbar.querySelectorAll("button");
      const range = toolbar.querySelector("label");
      const input = range.querySelector("input");
      const output = range.querySelector("output");
      function updatePosition() {
        output.value = input.value + "%";
        images.style.setProperty("--viewer-position", output.value);
      }
      function moveDivider(event) {
        const bounds = images.getBoundingClientRect();
        input.value = String(Math.round((event.clientX - bounds.left) / bounds.width * 100));
        updatePosition();
      }
      input.addEventListener("input", updatePosition);
      images.addEventListener("pointerdown", event => {
        if (images.dataset.mode !== "swipe" || event.button !== 0 || !event.isPrimary) return;
        event.preventDefault();
        images.setPointerCapture(event.pointerId);
        moveDivider(event);
      });
      images.addEventListener("pointermove", event => {
        if (images.hasPointerCapture(event.pointerId)) moveDivider(event);
      });
      function selectMode(mode) {
        images.dataset.mode = mode;
        for (const button of buttons) {
          button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
        }
        range.hidden = mode !== "swipe" && mode !== "overlay";
        range.querySelector("span").textContent = mode === "swipe" ? "Baseline / Current" : "Current opacity";
      }
      for (const button of buttons) {
        button.addEventListener("click", () => selectMode(button.dataset.mode));
      }
      selectMode("side");
      images.before(toolbar);
    }
  });
`;

export const reportViewerScriptHash = createHash("sha256").update(reportViewerScript).digest("base64");

function renderImage(label: string, path: string | undefined, lazy: boolean): string {
  if (!path) {
    return "";
  }
  return `<figure><figcaption>${label}</figcaption><img src="${escapeHtml(path)}" alt="${label} screenshot"${lazy ? ' loading="lazy"' : ""}></figure>`;
}

const attachmentPattern = /^(?:(.*)[-_])?(expected|actual|diff)(?:\.[^.]+)?$/i;

export function getVisualAttachmentName(name: string): keyof ScreenshotSet | undefined {
  return attachmentPattern.exec(name)?.[2].toLowerCase() as keyof ScreenshotSet | undefined;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]!);
}

function getSourceLocation(
  test: TestCase,
  result: TestResult,
): Pick<VisualChange, "path" | "line"> {
  const annotations = [...result.annotations, ...test.annotations];
  const annotation = annotations.find((item) => item.type === "visual-review-location")?.description;
  const source = annotation ? parseAnnotatedLocation(annotation) : undefined;
  const file = source?.path ?? relative(process.cwd(), test.location.file).split(sep).join("/");
  return {
    path: file || basename(test.location.file),
    line: source?.line ?? test.location.line,
  };
}

function parseAnnotatedLocation(value: string): { path: string; line: number } | undefined {
  const match = value.match(/^(.+):([1-9]\d*)$/);
  if (!match || match[1].startsWith("/") || match[1].includes("\\") ||
      match[1].split("/").includes("..")) {
    return undefined;
  }
  return { path: match[1], line: Number(match[2]) };
}

