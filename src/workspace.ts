import { existsSync } from "node:fs";
import { access, chmod, mkdir, realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { basename, dirname, join, resolve } from "node:path";

import { CareerOpsError } from "./errors.js";
import { pathIsWithin } from "./utils.js";

export interface Workspace {
  root: string;
  databasePath: string;
  packetsPath: string;
  archivesPath: string;
}

/** Find the package/repository root in source, package, and test-build layouts. */
export function careerOpsRoot(): string {
  let candidate = dirname(fileURLToPath(import.meta.url));
  while (true) {
    if (existsSync(join(candidate, "package.json"))) {
      return candidate;
    }
    const parent = dirname(candidate);
    if (parent === candidate) {
      return resolve(dirname(fileURLToPath(import.meta.url)), "..");
    }
    candidate = parent;
  }
}

async function nearestExistingAncestor(path: string): Promise<string> {
  let candidate = resolve(path);
  while (true) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      const parent = dirname(candidate);
      if (parent === candidate) {
        return candidate;
      }
      candidate = parent;
    }
  }
}

async function containingGitWorkTree(path: string): Promise<string | undefined> {
  const nearest = await nearestExistingAncestor(path);
  let candidate = await realpath(nearest).catch(() => nearest);
  while (true) {
    try {
      await access(join(candidate, ".git"));
      return candidate;
    } catch {
      const parent = dirname(candidate);
      if (parent === candidate) return undefined;
      candidate = parent;
    }
  }
}

async function isBundledSyntheticFixture(path: string, label: "--profile" | "--jobs"): Promise<boolean> {
  const allowedNames = label === "--profile" ? new Set(["profile.synthetic.json"]) : new Set(["jobs.synthetic.json"]);
  const fixtureRoot = resolve(careerOpsRoot(), "fixtures");
  const lexicalPath = resolve(path);
  if (!allowedNames.has(basename(lexicalPath)) || !pathIsWithin(fixtureRoot, lexicalPath)) return false;
  const [actualFixtureRoot, actualPath] = await Promise.all([
    realpath(fixtureRoot).catch(() => fixtureRoot),
    realpath(lexicalPath).catch(() => lexicalPath),
  ]);
  return pathIsWithin(actualFixtureRoot, actualPath);
}

/** Reject workspace roots inside any Git work tree, not only this checkout. */
async function assertOutsideAnyGitWorkTree(path: string, label: string): Promise<void> {
  const workTree = await containingGitWorkTree(path);
  if (workTree !== undefined) {
    throw new CareerOpsError(
      "EXTERNAL_WORKSPACE_REQUIRED",
      `${label} must be outside any Git work tree so job-seeker data cannot be versioned accidentally.`,
      { target: resolve(path), workTree },
    );
  }
}

/**
 * Operational profile/job files must not live in a repository. The bundled
 * fixtures directory is the sole explicit synthetic-data exception.
 */
export async function assertExternalDataFile(path: string, label: "--profile" | "--jobs"): Promise<string> {
  if (path.trim().length === 0) {
    throw new CareerOpsError("EXTERNAL_DATA_PATH_REQUIRED", `${label} requires a file path.`);
  }
  const resolvedPath = resolve(path);
  if (await isBundledSyntheticFixture(resolvedPath, label)) {
    return resolvedPath;
  }
  const workTree = await containingGitWorkTree(resolvedPath);
  if (workTree !== undefined) {
    throw new CareerOpsError(
      "EXTERNAL_DATA_PATH_REQUIRED",
      `${label} must be outside a Git work tree. Only the bundled synthetic fixtures/ directory is allowed inside this checkout.`,
      { target: resolvedPath, workTree },
    );
  }
  return resolvedPath;
}

function assertWithinWorkspace(workspaceRoot: string, targetPath: string, label: string): void {
  if (!pathIsWithin(workspaceRoot, targetPath)) {
    throw new CareerOpsError(
      "WORKSPACE_ERROR",
      `${label} resolves outside the selected workspace; remove the redirect and try again.`,
      { workspace: workspaceRoot, target: targetPath },
    );
  }
}

async function assertOutsideRepository(targetPath: string, repositoryRoot: string, label = "--workspace"): Promise<void> {
  const lexicalRoot = resolve(repositoryRoot);
  const lexicalTarget = resolve(targetPath);
  if (pathIsWithin(lexicalRoot, lexicalTarget)) {
    throw new CareerOpsError(
      "EXTERNAL_WORKSPACE_REQUIRED",
      `${label} must be outside the CareerOps checkout so personal data cannot be written into it.`,
      { target: lexicalTarget, repositoryRoot: lexicalRoot },
    );
  }

  const [realRoot, ancestor] = await Promise.all([
    realpath(lexicalRoot).catch(() => lexicalRoot),
    nearestExistingAncestor(lexicalTarget),
  ]);
  const realAncestor = await realpath(ancestor).catch(() => ancestor);
  if (pathIsWithin(realRoot, realAncestor)) {
    throw new CareerOpsError(
      "EXTERNAL_WORKSPACE_REQUIRED",
      `${label} resolves inside the CareerOps checkout through a filesystem link; choose an external directory.`,
      { target: lexicalTarget, repositoryRoot: realRoot },
    );
  }
}

/**
 * Create only an explicitly requested external workspace. The check occurs before
 * and after mkdir to defend against both lexical and symlinked checkout paths.
 */
export async function openWorkspace(workspaceArgument: string, repositoryRoot = careerOpsRoot()): Promise<Workspace> {
  if (workspaceArgument.trim().length === 0) {
    throw new CareerOpsError("EXTERNAL_WORKSPACE_REQUIRED", "Operational commands require --workspace <external-path>.");
  }

  const root = resolve(workspaceArgument);
  await assertOutsideRepository(root, repositoryRoot);
  await assertOutsideAnyGitWorkTree(root, "--workspace");

  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const actualRoot = await realpath(root);
    await assertOutsideAnyGitWorkTree(actualRoot, "--workspace");
    const actualRepository = await realpath(repositoryRoot).catch(() => resolve(repositoryRoot));
    if (pathIsWithin(actualRepository, actualRoot)) {
      throw new CareerOpsError(
        "EXTERNAL_WORKSPACE_REQUIRED",
        "--workspace resolved inside the CareerOps checkout; choose an external directory.",
        { workspace: actualRoot, repositoryRoot: actualRepository },
      );
    }
    await chmod(actualRoot, 0o700).catch(() => undefined);
    const packetsCandidate = resolve(actualRoot, "packets");
    const archivesRoot = resolve(actualRoot, "archives");
    const archivesCandidate = resolve(archivesRoot, "jobs");
    const databaseCandidate = resolve(actualRoot, "careerops.sqlite");

    // Check each pre-existing child before mkdir/write. This prevents a workspace
    // subdirectory or database symlink from redirecting personal data into the checkout.
    await assertOutsideRepository(packetsCandidate, actualRepository, "workspace packets directory");
    await mkdir(packetsCandidate, { recursive: true, mode: 0o700 });
    await assertOutsideRepository(archivesRoot, actualRepository, "workspace archives directory");
    await mkdir(archivesRoot, { recursive: true, mode: 0o700 });
    await assertOutsideRepository(archivesCandidate, actualRepository, "workspace job archive directory");
    await mkdir(archivesCandidate, { recursive: true, mode: 0o700 });
    await assertOutsideRepository(databaseCandidate, actualRepository, "workspace SQLite ledger");

    const [packetsPath, archivesPath] = await Promise.all([realpath(packetsCandidate), realpath(archivesCandidate)]);
    assertWithinWorkspace(actualRoot, packetsPath, "workspace packets directory");
    assertWithinWorkspace(actualRoot, archivesPath, "workspace job archive directory");
    const existingDatabasePath = await realpath(databaseCandidate).catch(() => undefined);
    if (existingDatabasePath !== undefined) {
      assertWithinWorkspace(actualRoot, existingDatabasePath, "workspace SQLite ledger");
    }

    return {
      root: actualRoot,
      databasePath: databaseCandidate,
      packetsPath,
      archivesPath,
    };
  } catch (cause) {
    if (cause instanceof CareerOpsError) {
      throw cause;
    }
    throw new CareerOpsError("WORKSPACE_ERROR", "Could not create or access the requested external workspace.", {
      workspace: root,
      cause: cause instanceof Error ? cause.message : "unknown workspace error",
    });
  }
}
