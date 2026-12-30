import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { createTempDir } from "./helpers/temp-dir.js";
import { loadInspectorConfig } from "../src/config.js";

const cli = path.resolve("src/cli.js");

async function samplePlugin(t, id, packageJson = {}) {
  const root = await createTempDir(t, "plugin-id-");
  await writeFile(path.join(root, "openclaw.plugin.json"), JSON.stringify({ id, name: "Sample" }));
  await writeFile(path.join(root, "index.js"), 'export default { id: "sample", register(api) { api.registerTool({ name: "sample" }); } };');
  await writeFile(path.join(root, "package.json"), JSON.stringify({
    name: "@scope/openclaw-sample", version: "0.1.0", type: "module",
    openclaw: { extensions: ["./index.js"], compat: { pluginApi: ">=2026.10.0" } },
    ...packageJson,
  }));
  return root;
}

for (const [id, fixtureId] of [
  ["@scope/sample", "scope-sample"],
  ["model_router", "model-router"],
  ["sample.tool", "sample-tool"],
  ["com.example.sample-plugin", "com-example-sample-plugin"],
  ["SampleTool", "sampletool"],
  ["sample--tool", "sample--tool"],
  ["@中文/天气", "sample"],
  ["!!!", "sample"],
]) {
  test(`checks a plugin whose OpenClaw id is ${id}`, async (t) => {
    const root = await samplePlugin(t, id);
    const report = JSON.parse(execFileSync(process.execPath, [cli, "check", "--no-openclaw", "--json"], { cwd: root, encoding: "utf8" }));
    assert.equal(report.status, "pass");
    assert.deepEqual(report.fixtures.map((fixture) => fixture.id), [fixtureId]);
    assert.deepEqual(report.fixtures[0].pluginManifests.map((manifest) => manifest.id), [id]);

    execFileSync(process.execPath, [cli, "init"], { cwd: root });
    const config = JSON.parse(await readFile(path.join(root, "plugin-inspector.config.json"), "utf8"));
    assert.equal(config.plugin.id, fixtureId);
    assert.match(execFileSync(process.execPath, [cli, "config"], { cwd: root, encoding: "utf8" }), new RegExp(`^Plugin: ${fixtureId}$`, "m"));
  });
}

test("accepts an OpenClaw plugin id in plugin.id configuration", async (t) => {
  const root = await samplePlugin(t, "sample", { pluginInspector: { version: 1, plugin: { id: "@scope/configured" } } });
  assert.match(execFileSync(process.execPath, [cli, "config"], { cwd: root, encoding: "utf8" }), /^Plugin: scope-configured$/m);
});

for (const id of ["", "@scope", "scope/sample", "@scope/", "@scope/..", "..", "a\\b"]) {
  test(`still rejects the plugin id ${JSON.stringify(id)}`, async (t) => {
    const root = await samplePlugin(t, id);
    const result = spawnSync(process.execPath, [cli, "check", "--no-openclaw"], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(`invalid fixture id: ${id}`));
  });
}

test("uses the default fixture id when neither the plugin id nor the package has a name to convert", async (t) => {
  const root = await samplePlugin(t, "天气", { name: "@scope/openclaw-" });
  assert.match(execFileSync(process.execPath, [cli, "config"], { cwd: root, encoding: "utf8" }), /^Plugin: plugin$/m);
});

test("still requires path-safe ids for configured fixtures", async (t) => {
  const root = await createTempDir(t, "plugin-id-");
  const configPath = path.join(root, "fixtures.json");
  await writeFile(configPath, JSON.stringify({
    version: 1,
    submoduleRoot: "plugins",
    fixtures: [{ id: "@scope/sample", path: "plugins/sample", repo: "local", priority: "high", seams: ["plugin-runtime"] }],
  }));
  await assert.rejects(loadInspectorConfig(configPath), /invalid fixture id: @scope\/sample/);
});
