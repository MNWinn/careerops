import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { CareerOpsError } from "../src/errors.js";
import { assertExternalSubmissionFile, openWorkspace } from "../src/workspace.js";
import { removeTemporaryWorkspace, temporaryWorkspace } from "./helpers.js";

test("workspace rejects a pre-existing packet symlink that points into the checkout", async () => {
  const parent = await temporaryWorkspace();
  const checkout = join(parent, "checkout");
  const workspace = join(parent, "external-workspace");
  try {
    await Promise.all([mkdir(checkout), mkdir(workspace)]);
    await symlink(checkout, join(workspace, "packets"), "dir");

    await assert.rejects(
      () => openWorkspace(workspace, checkout),
      (error: unknown) => error instanceof CareerOpsError && error.code === "EXTERNAL_WORKSPACE_REQUIRED",
    );
  } finally {
    await removeTemporaryWorkspace(parent);
  }
});

test("private Greenhouse data and attachments reject Git work-tree paths without echoing them", async () => {
  const parent = await temporaryWorkspace();
  const repository = join(parent, "private-repository");
  const dataPath = join(repository, "private.candidate@example.test.json");
  try {
    await mkdir(join(repository, ".git"), { recursive: true });
    await writeFile(dataPath, "{}", "utf8");
    await assert.rejects(
      () => assertExternalSubmissionFile(dataPath, "--data"),
      (error: unknown) => {
        assert.ok(error instanceof CareerOpsError);
        assert.equal(error.code, "EXTERNAL_DATA_PATH_REQUIRED");
        assert.doesNotMatch(`${error.message}${JSON.stringify(error.details)}`, /private\.candidate@example\.test/u);
        return true;
      },
    );
  } finally {
    await removeTemporaryWorkspace(parent);
  }
});

test("private Greenhouse input rejects a direct symlink even when its target is external", async () => {
  const parent = await temporaryWorkspace();
  const target = join(parent, "external-data.json");
  const link = join(parent, "external-data-link.json");
  try {
    await writeFile(target, "{}", "utf8");
    await symlink(target, link);
    await assert.rejects(
      () => assertExternalSubmissionFile(link, "--data"),
      (error: unknown) => error instanceof CareerOpsError && error.code === "EXTERNAL_DATA_PATH_REQUIRED",
    );
  } finally {
    await removeTemporaryWorkspace(parent);
  }
});

test("workspace rejects a nested Git child and a dangling database symlink", async () => {
  const parent = await temporaryWorkspace();
  const checkout = join(parent, "checkout");
  const nestedGitWorkspace = join(parent, "nested-git-workspace");
  const danglingDatabaseWorkspace = join(parent, "dangling-database-workspace");
  try {
    await Promise.all([
      mkdir(checkout),
      mkdir(join(nestedGitWorkspace, "packets", ".git"), { recursive: true }),
      mkdir(danglingDatabaseWorkspace),
    ]);
    await symlink(join(checkout, "missing.sqlite"), join(danglingDatabaseWorkspace, "careerops.sqlite"));

    await assert.rejects(
      () => openWorkspace(nestedGitWorkspace, checkout),
      (error: unknown) => error instanceof CareerOpsError && error.code === "EXTERNAL_WORKSPACE_REQUIRED",
    );
    await assert.rejects(
      () => openWorkspace(danglingDatabaseWorkspace, checkout),
      (error: unknown) => error instanceof CareerOpsError && error.code === "WORKSPACE_ERROR",
    );
  } finally {
    await removeTemporaryWorkspace(parent);
  }
});
