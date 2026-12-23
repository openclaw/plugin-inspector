#!/usr/bin/env node
import { readJsonFile, writeJsonFileAtomic } from "./json-file.js";
import path from "node:path";
import { helpRequested } from "./cli-options.js";

if (helpRequested(process.argv.slice(2))) {
  console.log("Usage: node prune-workspace-dev-deps-cli.js");
} else {
  const packageJsonPath = path.resolve(process.cwd(), "package.json");
  const packageJson = await readJsonFile(packageJsonPath);
  let changed = false;

  for (const [name, specifier] of Object.entries(packageJson.devDependencies ?? {})) {
    if (typeof specifier === "string" && specifier.startsWith("workspace:")) {
      delete packageJson.devDependencies[name];
      changed = true;
    }
  }

  if (packageJson.devDependencies && Object.keys(packageJson.devDependencies).length === 0) {
    delete packageJson.devDependencies;
    changed = true;
  }

  if (changed) {
    await writeJsonFileAtomic(packageJsonPath, packageJson);
  }
}
