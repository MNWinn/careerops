import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const projectRoot = fileURLToPath(new URL("../../", import.meta.url));

export async function fixtureJson(name: string): Promise<unknown> {
  return JSON.parse(await readFile(join(projectRoot, "fixtures", name), "utf8")) as unknown;
}

export async function temporaryWorkspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "careerops-test-"));
}

export async function removeTemporaryWorkspace(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
}
