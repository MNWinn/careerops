import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const canonicalRoot = join(root, "skills");
const discoveryRoots = [join(root, ".claude", "skills"), join(root, ".agents", "skills")];
const manifestName = ".careerops-generated-skills.json";
const checkOnly = process.argv.includes("--check");

function canonicalSkillName(content, directoryName) {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(content)?.[1] ?? "";
  const declared = /^name:\s*([^\s#]+)\s*$/mu.exec(frontmatter)?.[1];
  if (declared !== directoryName) {
    throw new Error(`skills/${directoryName}/SKILL.md must declare frontmatter name: ${directoryName}`);
  }
  return declared;
}

async function readManifest(discoveryRoot) {
  try {
    const parsed = JSON.parse(await readFile(join(discoveryRoot, manifestName), "utf8"));
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.skills) || parsed.skills.some((name) => typeof name !== "string")) {
      return undefined;
    }
    return parsed.skills.slice().sort();
  } catch {
    return undefined;
  }
}

const entries = await readdir(canonicalRoot, { withFileTypes: true });
const names = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
const canonical = new Map();
for (const name of names) {
  const content = await readFile(join(canonicalRoot, name, "SKILL.md"), "utf8");
  canonicalSkillName(content, name);
  canonical.set(name, content);
}

let stale = false;
for (const discoveryRoot of discoveryRoots) {
  const manifestPath = join(discoveryRoot, manifestName);
  const previousNames = await readManifest(discoveryRoot);
  let generatedDirectories = [];
  try {
    generatedDirectories = (await readdir(discoveryRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    generatedDirectories = [];
  }
  const managedStaleNames = [...new Set([
    ...(previousNames ?? []).filter((name) => !canonical.has(name)),
    ...generatedDirectories.filter((name) => !canonical.has(name)),
  ])].sort();
  const manifestMatches = previousNames !== undefined && previousNames.length === names.length && previousNames.every((name, index) => name === names[index]);
  if (!manifestMatches || managedStaleNames.length > 0) stale = true;

  for (const name of managedStaleNames) {
    const destinationDirectory = join(discoveryRoot, name);
    if (!checkOnly) {
      await rm(destinationDirectory, { recursive: true, force: true });
      console.log(`removed stale generated ${destinationDirectory.slice(root.length + 1)}`);
    }
  }

  for (const [name, content] of canonical) {
    const destinationDirectory = join(discoveryRoot, name);
    const destination = join(destinationDirectory, "SKILL.md");
    let current;
    try {
      current = await readFile(destination, "utf8");
    } catch {
      current = undefined;
    }
    if (current !== content) {
      stale = true;
      if (!checkOnly) {
        await mkdir(destinationDirectory, { recursive: true });
        await writeFile(destination, content, "utf8");
        console.log(`synced ${destination.slice(root.length + 1)}`);
      }
    }
  }

  if (!checkOnly) {
    await mkdir(discoveryRoot, { recursive: true });
    await writeFile(
      manifestPath,
      `${JSON.stringify({ generatedBy: "CareerOps", skills: names }, null, 2)}\n`,
      "utf8",
    );
  }
}

if (checkOnly && stale) {
  console.error("Generated skill discovery copies are stale. Run: npm run sync:skills");
  process.exitCode = 1;
} else if (checkOnly) {
  console.log("Generated skill discovery copies are current.");
}
