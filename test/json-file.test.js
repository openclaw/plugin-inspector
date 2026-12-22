import { createTempDir } from "./helpers/temp-dir.js";
import assert from "node:assert/strict";
import { mkdir, open, readFile, readdir, symlink, writeFile, chmod, lstat } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { readJsonFile, writeJsonFileAtomic } from "../src/json-file.js";

test("readJsonFile names the file in parse errors and keeps the SyntaxError", async (t) => {
  const rootDir = await createTempDir(t, "plugin-inspector-json-file-");
  const jsonPath = path.join(rootDir, "package.json");
  await writeFile(jsonPath, '{"name":"fixture",}', "utf8");

  for (const input of [jsonPath, pathToFileURL(jsonPath)]) {
    await assert.rejects(readJsonFile(input), (error) => {
      assert.ok(error instanceof SyntaxError);
      assert.ok(error.cause instanceof SyntaxError);
      assert.ok(error.message.endsWith(`package.json: ${error.cause.message}`), error.message);
      return true;
    });
  }
  await assert.rejects(readJsonFile(Buffer.from(jsonPath)), (error) => {
    assert.ok(error instanceof SyntaxError);
    assert.equal(error.cause, undefined);
    return true;
  });
});

test("readJsonFile accepts one leading UTF-8 BOM and still rejects two", async (t) => {
  const rootDir = await createTempDir(t, "plugin-inspector-json-file-bom-");
  const jsonPath = path.join(rootDir, "openclaw.plugin.json");

  await writeFile(jsonPath, '\uFEFF{"id":"bom"}', "utf8");
  assert.deepEqual(await readJsonFile(jsonPath), { id: "bom" });

  await writeFile(jsonPath, '\uFEFF\uFEFF{"id":"bom"}', "utf8");
  await assert.rejects(readJsonFile(jsonPath), (error) => {
    assert.ok(error instanceof SyntaxError);
    assert.ok(error.message.endsWith(`openclaw.plugin.json: ${error.cause.message}`), error.message);
    return true;
  });
});

test("writeJsonFileAtomic writes formatted JSON with trailing newline", async (t) => {
  const rootDir = await createTempDir(t, "plugin-inspector-json-file-");
  const jsonPath = path.join(rootDir, "package.json");

  await writeJsonFileAtomic(jsonPath, { name: "fixture" });

  assert.equal(await readFile(jsonPath, "utf8"), `${JSON.stringify({ name: "fixture" }, null, 2)}\n`);
});

test("writeJsonFileAtomic preserves an existing file mode", async (t) => {
  const rootDir = await createTempDir(t, "plugin-inspector-json-file-");
  const jsonPath = path.join(rootDir, "package.json");
  await writeFile(jsonPath, "{}\n", "utf8");
  await chmod(jsonPath, 0o600);

  await writeJsonFileAtomic(jsonPath, { name: "fixture" });

  assert.equal((await lstat(jsonPath)).mode & 0o777, 0o600);
});

test("writeJsonFileAtomic preserves package.json symlinks and updates their targets", async (t) => {
  const rootDir = await createTempDir(t, "plugin-inspector-json-file-");
  const targetPath = path.join(rootDir, "target-package.json");
  const linkPath = path.join(rootDir, "package.json");
  await writeFile(targetPath, "{}\n", "utf8");
  await symlink("target-package.json", linkPath);

  await writeJsonFileAtomic(linkPath, { name: "fixture" });

  assert.equal((await lstat(linkPath)).isSymbolicLink(), true);
  assert.equal(await readFile(targetPath, "utf8"), `${JSON.stringify({ name: "fixture" }, null, 2)}\n`);
});

test("writeJsonFileAtomic removes the temp file when staging fails", async (t) => {
  const rootDir = await createTempDir(t, "plugin-inspector-json-file-");
  const jsonPath = path.join(rootDir, "package.json");
  await writeFile(jsonPath, "{}\n", "utf8");

  const handle = await open(jsonPath, "r");
  const fileHandlePrototype = Object.getPrototypeOf(handle);
  await handle.close();
  const originalSync = fileHandlePrototype.sync;
  fileHandlePrototype.sync = async () => {
    throw new Error("forced sync failure");
  };

  try {
    await assert.rejects(writeJsonFileAtomic(jsonPath, { name: "fixture" }), /forced sync failure/);
  } finally {
    fileHandlePrototype.sync = originalSync;
  }

  const files = await readdir(rootDir);
  assert.deepEqual(files, ["package.json"]);
  assert.equal(await readFile(jsonPath, "utf8"), "{}\n");
});

test("writeJsonFileAtomic removes the temp file when the rename fails", async (t) => {
  const rootDir = await createTempDir(t, "plugin-inspector-json-file-");
  const jsonPath = path.join(rootDir, "package.json");
  await mkdir(jsonPath);

  await assert.rejects(writeJsonFileAtomic(jsonPath, { name: "fixture" }), { code: "EISDIR" });

  assert.deepEqual(await readdir(rootDir), ["package.json"]);
});

test("writeJsonFileAtomic resolves a dangling manifest symlink to its target", async (t) => {
  const rootDir = await createTempDir(t, "plugin-inspector-json-file-");
  const linkPath = path.join(rootDir, "package.json");
  const targetPath = path.join(rootDir, "target-package.json");
  await symlink("target-package.json", linkPath);

  await writeJsonFileAtomic(linkPath, { name: "fixture" });

  assert.equal((await lstat(linkPath)).isSymbolicLink(), true);
  assert.equal(await readFile(targetPath, "utf8"), `${JSON.stringify({ name: "fixture" }, null, 2)}\n`);
});

test("writeJsonFileAtomic rejects a manifest symlink cycle", async (t) => {
  const rootDir = await createTempDir(t, "plugin-inspector-json-file-");
  const firstPath = path.join(rootDir, "a.json");
  const secondPath = path.join(rootDir, "b.json");
  await symlink("b.json", firstPath);
  await symlink("a.json", secondPath);

  await assert.rejects(writeJsonFileAtomic(firstPath, { name: "fixture" }), { code: "ELOOP" });
});
