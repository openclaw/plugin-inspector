#!/usr/bin/env node
import path from "node:path";
import { pathToFileURL } from "node:url";
import { helpRequested } from "./cli-options.js";
import { readJsonFile, writeJsonFileAtomic } from "./json-file.js";

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (helpRequested(process.argv.slice(2))) {
    console.log("Usage: node link-openclaw-workspace-cli.js file:<path>");
  } else {
    await linkOpenClawWorkspace(path.resolve(process.cwd(), "package.json"), process.argv[2]);
  }
}

export async function linkOpenClawWorkspace(packageJsonPath, specifier) {
  if (typeof specifier !== "string" || !specifier.startsWith("file:")) {
    throw new TypeError("link-openclaw-workspace requires a file: dependency specifier");
  }

  const packageJson = await readJsonFile(packageJsonPath);
  let linked = false;
  for (const section of ["dependencies", "optionalDependencies"]) {
    if (Object.hasOwn(packageJson[section] ?? {}, "openclaw")) {
      packageJson[section].openclaw = specifier;
      linked = true;
    }
  }

  if (!linked) {
    packageJson.dependencies ??= {};
    packageJson.dependencies.openclaw = specifier;
  }

  await writeJsonFileAtomic(packageJsonPath, packageJson);
}
