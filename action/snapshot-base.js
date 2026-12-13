import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const snapshotPattern = /-snapshots\/.*\.(png|webp)$/i;

function ensureCommit(workspace, sha, label) {
  if (!/^[0-9a-f]{40}$/i.test(sha)) {
    throw new Error(`Pull request event did not contain a valid ${label} commit SHA`);
  }

  try {
    execFileSync("git", ["cat-file", "-e", `${sha}^{commit}`], {
      cwd: workspace,
      stdio: "ignore",
    });
  } catch {
    execFileSync("git", ["fetch", "--no-tags", "--depth=1", "origin", sha], {
      cwd: workspace,
      stdio: "inherit",
    });
  }
}

export function findDeletedSnapshots(workspace, baseSha, headSha) {
  ensureCommit(workspace, baseSha, "base");
  const deletedPaths = (commit) => execFileSync("git", [
    "diff", "--find-renames", "--diff-filter=D", "--name-only", "-z", baseSha, commit, "--",
  ], { cwd: workspace, maxBuffer: 20 * 1024 * 1024 })
    .toString("utf8").split("\0").filter((file) => snapshotPattern.test(file));

  // The merge tree retains snapshots added to the base after the PR branch diverged.
  // Renames can move a file outside its snapshot directory, so inspect the entire tree.
  const mergeDeletions = deletedPaths("HEAD");
  if (mergeDeletions.length === 0) return [];
  ensureCommit(workspace, headSha, "head");
  const headDeletions = new Set(deletedPaths(headSha));
  return mergeDeletions.filter((file) => headDeletions.has(file));
}

export function readBaseSnapshot(workspace, baseSha, file) {
  const baseEntry = execFileSync("git", ["--literal-pathspecs", "ls-tree", "-z", baseSha, "--", file], {
    cwd: workspace,
    maxBuffer: 1024 * 1024,
  });
  if (baseEntry.length === 0) return undefined;
  if (!/^100(?:644|755) blob /.test(baseEntry.toString("utf8"))) {
    throw new Error(`Snapshot baseline is not a regular Git file: ${file}`);
  }
  return execFileSync("git", ["show", `${baseSha}:${file}`], {
    cwd: workspace,
    maxBuffer: 50 * 1024 * 1024,
  });
}

export function restoreBaseSnapshots(workspace, baseSha) {
  workspace = path.resolve(workspace);
  ensureCommit(workspace, baseSha, "base");

  const changedFiles = execFileSync("git", [
    "diff", "--no-renames", "--name-only", "-z", baseSha, "HEAD", "--", ":(icase,glob)**/*-snapshots/**",
  ], {
    cwd: workspace,
    maxBuffer: 20 * 1024 * 1024,
  }).toString("utf8").split("\0").filter((file) => snapshotPattern.test(file));

  for (const file of changedFiles) {
    const target = path.resolve(workspace, ...file.split("/"));
    const relativeTarget = path.relative(workspace, target);
    if (relativeTarget.split(path.sep)[0] === ".." || path.isAbsolute(relativeTarget)) {
      throw new Error(`Snapshot path is outside GITHUB_WORKSPACE: ${file}`);
    }

    for (let entry = target; entry !== workspace; entry = path.dirname(entry)) {
      if (fs.lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error(`Snapshot path contains a symbolic link: ${file}`);
      }
    }

    const baseline = readBaseSnapshot(workspace, baseSha, file);
    if (!baseline) {
      fs.rmSync(target, { force: true });
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, baseline);
  }
}
