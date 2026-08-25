import { constants, existsSync } from "node:fs";
import { access, chmod, lstat, mkdir, open, realpath, type FileHandle } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { basename, dirname, join, resolve } from "node:path";

import { CareerOpsError } from "./errors.js";
import { pathIsWithin } from "./utils.js";

export interface Workspace {
  root: string;
  databasePath: string;
  packetsPath: string;
  archivesPath: string;
  submissionsPath: string;
  submissionFormsPath: string;
  submissionManifestsPath: string;
  submissionConsentsPath: string;
}

export type ExternalDataLabel = "--profile" | "--jobs" | "--data" | "--resume" | "--cover-letter";

/** A descriptor pinned to a regular external private input at open time. */
export interface OpenedExternalSubmissionFile {
  path: string;
  handle: FileHandle;
  size: number;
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
      if (parent === candidate) return candidate;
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

async function assertNotGitWorkTreeRoot(path: string, label: string): Promise<void> {
  try {
    await access(join(path, ".git"));
  } catch {
    return;
  }
  throw new CareerOpsError(
    "EXTERNAL_WORKSPACE_REQUIRED",
    `${label} cannot be a Git work tree or contain a Git work-tree marker.`,
    { target: resolve(path) },
  );
}

async function assertNotSymlink(path: string, label: string): Promise<void> {
  try {
    const details = await lstat(path);
    if (details.isSymbolicLink()) {
      throw new CareerOpsError("WORKSPACE_ERROR", `${label} must not be a symbolic link.`, { target: resolve(path) });
    }
  } catch (cause) {
    if (cause instanceof CareerOpsError) throw cause;
    // A missing path is expected before CareerOps creates an owned directory/file.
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

/**
 * Operational profile/job files must not live in a repository. The bundled
 * fixtures directory is the sole explicit synthetic-data exception.
 */
export async function assertExternalDataFile(path: string, label: "--profile" | "--jobs"): Promise<string> {
  if (path.trim().length === 0) {
    throw new CareerOpsError("EXTERNAL_DATA_PATH_REQUIRED", `${label} requires a file path.`);
  }
  const resolvedPath = resolve(path);
  if (await isBundledSyntheticFixture(resolvedPath, label)) return resolvedPath;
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

function sameFileIdentity(left: { dev: number; ino: number }, right: { dev: number; ino: number }): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

async function preflightExternalSubmissionFile(
  path: string,
  label: Exclude<ExternalDataLabel, "--profile" | "--jobs">,
): Promise<{ path: string; dev: number; ino: number }> {
  if (path.trim().length === 0) {
    throw new CareerOpsError("EXTERNAL_DATA_PATH_REQUIRED", `${label} requires a file path outside Git.`);
  }
  const resolvedPath = resolve(path);
  const workTree = await containingGitWorkTree(resolvedPath);
  if (workTree !== undefined) {
    throw new CareerOpsError(
      "EXTERNAL_DATA_PATH_REQUIRED",
      `${label} must be outside every Git work tree so private application data cannot be versioned.`,
    );
  }
  try {
    const details = await lstat(resolvedPath);
    if (!details.isFile() || details.isSymbolicLink()) {
      throw new CareerOpsError("EXTERNAL_DATA_PATH_REQUIRED", `${label} must be a regular, non-symlinked file outside Git.`);
    }
    const actualPath = await realpath(resolvedPath);
    const actualDetails = await lstat(actualPath);
    if (!actualDetails.isFile() || actualDetails.isSymbolicLink() || !sameFileIdentity(details, actualDetails)) {
      throw new CareerOpsError("EXTERNAL_DATA_PATH_REQUIRED", `${label} changed while it was being opened.`);
    }
    if (await containingGitWorkTree(actualPath) !== undefined) {
      throw new CareerOpsError(
        "EXTERNAL_DATA_PATH_REQUIRED",
        `${label} must be outside every Git work tree so private application data cannot be versioned.`,
      );
    }
    return { path: actualPath, dev: actualDetails.dev, ino: actualDetails.ino };
  } catch (cause) {
    if (cause instanceof CareerOpsError) throw cause;
    // Do not serialize a private candidate path or OS error into CLI/JSON output.
    throw new CareerOpsError("INPUT_FILE_UNREADABLE", `Could not read the external ${label} file.`);
  }
}

/**
 * Validate a private input at one stable open instant. Callers that need its
 * bytes must retain the descriptor from openExternalSubmissionFile() instead
 * of reading the returned path later.
 */
export async function assertExternalSubmissionFile(path: string, label: Exclude<ExternalDataLabel, "--profile" | "--jobs">): Promise<string> {
  const opened = await openExternalSubmissionFile(path, label);
  try {
    return opened.path;
  } finally {
    await opened.handle.close().catch(() => undefined);
  }
}

/**
 * Open a regular, non-symlinked external submission input and pin its identity
 * before returning it. The caller owns and must close the descriptor.
 */
export async function openExternalSubmissionFile(
  path: string,
  label: Exclude<ExternalDataLabel, "--profile" | "--jobs">,
): Promise<OpenedExternalSubmissionFile> {
  const preflight = await preflightExternalSubmissionFile(path, label);
  const safePath = preflight.path;
  let handle: FileHandle | undefined;
  try {
    const flags = process.platform === "win32"
      ? constants.O_RDONLY
      : constants.O_RDONLY | constants.O_NOFOLLOW;
    handle = await open(safePath, flags);
    const opened = await handle.stat();
    const current = await lstat(safePath);
    if (!opened.isFile() || !current.isFile() || current.isSymbolicLink() || !sameFileIdentity(preflight, opened) || !sameFileIdentity(opened, current)) {
      throw new CareerOpsError("EXTERNAL_DATA_PATH_REQUIRED", `${label} changed while it was being opened.`);
    }
    const actualPath = await realpath(safePath);
    if (await containingGitWorkTree(actualPath) !== undefined) {
      throw new CareerOpsError(
        "EXTERNAL_DATA_PATH_REQUIRED",
        `${label} must be outside every Git work tree so private application data cannot be versioned.`,
      );
    }
    const finalDetails = await lstat(safePath);
    if (!finalDetails.isFile() || finalDetails.isSymbolicLink() || !sameFileIdentity(opened, finalDetails)) {
      throw new CareerOpsError("EXTERNAL_DATA_PATH_REQUIRED", `${label} changed while it was being opened.`);
    }
    return { path: safePath, handle, size: opened.size };
  } catch (cause) {
    await handle?.close().catch(() => undefined);
    if (cause instanceof CareerOpsError) throw cause;
    throw new CareerOpsError("INPUT_FILE_UNREADABLE", `Could not read the external ${label} file.`);
  }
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

async function createWorkspaceDirectory(
  root: string,
  relativePath: string,
  repositoryRoot: string,
  label: string,
): Promise<string> {
  const candidate = resolve(root, relativePath);
  await assertOutsideRepository(candidate, repositoryRoot, label);
  await assertOutsideAnyGitWorkTree(candidate, label);
  await assertNotSymlink(candidate, label);
  await assertNotGitWorkTreeRoot(candidate, label);
  await mkdir(candidate, { recursive: true, mode: 0o700 });
  const actual = await realpath(candidate);
  assertWithinWorkspace(root, actual, label);
  await assertOutsideAnyGitWorkTree(actual, label);
  await assertNotGitWorkTreeRoot(actual, label);
  await chmod(actual, 0o700).catch(() => undefined);
  return actual;
}

async function assertOwnedWorkspaceDirectory(
  root: string,
  suppliedPath: string,
  relativePath: string,
  repositoryRoot: string,
  label: string,
): Promise<void> {
  const expected = resolve(root, relativePath);
  if (resolve(suppliedPath) !== expected) {
    throw new CareerOpsError("WORKSPACE_ERROR", `${label} does not match the selected workspace.`);
  }
  await assertOutsideRepository(expected, repositoryRoot, label);
  await assertOutsideAnyGitWorkTree(expected, label);
  await assertNotSymlink(expected, label);
  await assertNotGitWorkTreeRoot(expected, label);
  try {
    const details = await lstat(expected);
    if (!details.isDirectory() || (process.platform !== "win32" && (details.mode & 0o077) !== 0)) {
      throw new CareerOpsError("WORKSPACE_ERROR", `${label} must be a private real workspace directory.`);
    }
  } catch (cause) {
    if (cause instanceof CareerOpsError) throw cause;
    throw new CareerOpsError("WORKSPACE_ERROR", `${label} is missing or unreadable.`);
  }
  const actual = await realpath(expected).catch(() => undefined);
  if (actual === undefined) {
    throw new CareerOpsError("WORKSPACE_ERROR", `${label} is missing or unreadable.`);
  }
  assertWithinWorkspace(root, actual, label);
  await assertOutsideAnyGitWorkTree(actual, label);
  await assertNotGitWorkTreeRoot(actual, label);
}

/**
 * Re-check the owned private-submission paths at use time. This keeps exported
 * library calls from redirecting artifacts through a caller-constructed or
 * post-open symlinked workspace object.
 */
export async function assertSubmissionWorkspace(workspace: Workspace, repositoryRoot = careerOpsRoot()): Promise<void> {
  const root = resolve(workspace.root);
  await assertOutsideRepository(root, repositoryRoot);
  await assertOutsideAnyGitWorkTree(root, "--workspace");
  await assertNotSymlink(root, "--workspace");
  const actualRoot = await realpath(root).catch(() => undefined);
  if (actualRoot === undefined) {
    throw new CareerOpsError("WORKSPACE_ERROR", "The selected workspace is missing or unreadable.");
  }
  await assertOutsideAnyGitWorkTree(actualRoot, "--workspace");
  await assertNotGitWorkTreeRoot(actualRoot, "--workspace");

  const expectedDatabase = resolve(actualRoot, "careerops.sqlite");
  if (resolve(workspace.databasePath) !== expectedDatabase) {
    throw new CareerOpsError("WORKSPACE_ERROR", "The SQLite ledger path does not match the selected workspace.");
  }
  await assertOutsideRepository(expectedDatabase, repositoryRoot, "workspace SQLite ledger");
  await assertOutsideAnyGitWorkTree(expectedDatabase, "workspace SQLite ledger");
  await assertNotSymlink(expectedDatabase, "workspace SQLite ledger");
  const actualDatabase = await realpath(expectedDatabase).catch(() => undefined);
  if (actualDatabase !== undefined) {
    assertWithinWorkspace(actualRoot, actualDatabase, "workspace SQLite ledger");
  }

  await assertOwnedWorkspaceDirectory(actualRoot, workspace.submissionsPath, "submissions", repositoryRoot, "workspace submissions directory");
  await assertOwnedWorkspaceDirectory(actualRoot, workspace.submissionFormsPath, "submissions/forms", repositoryRoot, "workspace submission forms directory");
  await assertOwnedWorkspaceDirectory(actualRoot, workspace.submissionManifestsPath, "submissions/manifests", repositoryRoot, "workspace submission manifests directory");
  await assertOwnedWorkspaceDirectory(actualRoot, workspace.submissionConsentsPath, "submissions/consents", repositoryRoot, "workspace submission consents directory");
}

/**
 * Create only an explicitly requested external workspace. The check occurs before
 * and after mkdir to defend against lexical, symlinked, and nested-Git paths.
 */
export async function openWorkspace(workspaceArgument: string, repositoryRoot = careerOpsRoot()): Promise<Workspace> {
  if (workspaceArgument.trim().length === 0) {
    throw new CareerOpsError("EXTERNAL_WORKSPACE_REQUIRED", "Operational commands require --workspace <external-path>.");
  }

  const root = resolve(workspaceArgument);
  await assertOutsideRepository(root, repositoryRoot);
  await assertOutsideAnyGitWorkTree(root, "--workspace");
  await assertNotSymlink(root, "--workspace");

  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const actualRoot = await realpath(root);
    await assertOutsideAnyGitWorkTree(actualRoot, "--workspace");
    await assertNotGitWorkTreeRoot(actualRoot, "--workspace");
    const actualRepository = await realpath(repositoryRoot).catch(() => resolve(repositoryRoot));
    if (pathIsWithin(actualRepository, actualRoot)) {
      throw new CareerOpsError(
        "EXTERNAL_WORKSPACE_REQUIRED",
        "--workspace resolved inside the CareerOps checkout; choose an external directory.",
        { workspace: actualRoot, repositoryRoot: actualRepository },
      );
    }
    await chmod(actualRoot, 0o700).catch(() => undefined);

    const packetsPath = await createWorkspaceDirectory(actualRoot, "packets", actualRepository, "workspace packets directory");
    await createWorkspaceDirectory(actualRoot, "archives", actualRepository, "workspace archives directory");
    const archivesPath = await createWorkspaceDirectory(actualRoot, "archives/jobs", actualRepository, "workspace job archive directory");
    const submissionsPath = await createWorkspaceDirectory(actualRoot, "submissions", actualRepository, "workspace submissions directory");
    const submissionFormsPath = await createWorkspaceDirectory(actualRoot, "submissions/forms", actualRepository, "workspace submission forms directory");
    const submissionManifestsPath = await createWorkspaceDirectory(actualRoot, "submissions/manifests", actualRepository, "workspace submission manifests directory");
    const submissionConsentsPath = await createWorkspaceDirectory(actualRoot, "submissions/consents", actualRepository, "workspace submission consents directory");
    const databaseCandidate = resolve(actualRoot, "careerops.sqlite");
    await assertOutsideRepository(databaseCandidate, actualRepository, "workspace SQLite ledger");
    await assertOutsideAnyGitWorkTree(databaseCandidate, "workspace SQLite ledger");
    await assertNotSymlink(databaseCandidate, "workspace SQLite ledger");
    const existingDatabasePath = await realpath(databaseCandidate).catch(() => undefined);
    if (existingDatabasePath !== undefined) {
      assertWithinWorkspace(actualRoot, existingDatabasePath, "workspace SQLite ledger");
    }

    return {
      root: actualRoot,
      databasePath: databaseCandidate,
      packetsPath,
      archivesPath,
      submissionsPath,
      submissionFormsPath,
      submissionManifestsPath,
      submissionConsentsPath,
    };
  } catch (cause) {
    if (cause instanceof CareerOpsError) throw cause;
    throw new CareerOpsError("WORKSPACE_ERROR", "Could not create or access the requested external workspace.", {
      workspace: root,
      cause: cause instanceof Error ? cause.message : "unknown workspace error",
    });
  }
}
