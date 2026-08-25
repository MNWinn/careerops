import assert from "node:assert/strict";
import { mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { CareerOpsError } from "../src/errors.js";
import { openWorkspace } from "../src/workspace.js";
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
