import { createTempDir } from "./helpers/temp-dir.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { batch, pluginRoot } from "../src/index.js";

const execFileAsync = promisify(execFile);
const cliPath = path.resolve("src/cli.js");

async function createCorpus(t) {
  const rootDir = await createTempDir(t, "plugin-inspector-batch-");
  return rootDir;
}

async function createPlugin(rootDir, relativePath, id) {
  const pluginRoot = path.join(rootDir, relativePath);
  await mkdir(pluginRoot, { recursive: true });
  await writeFile(path.join(pluginRoot, "package.json"), JSON.stringify({ name: id, version: "1.0.0" }));
  await writeFile(path.join(pluginRoot, "openclaw.plugin.json"), JSON.stringify({ id }));
}

test("batch discovers plugins declared only in BOM-prefixed package metadata", async (t) => {
  const rootDir = await createCorpus(t);
  await writeFile(path.join(rootDir, "package.json"), '\uFEFF{"name":"fixture","openclaw":{}}');
  const { report } = await batch.run({ rootDir, openclawPath: false });
  assert.equal(report.summary.pluginCount, 1);
});

test("batch rejects non-finite concurrency before writing a misleading empty report", async (t) => {
  const rootDir = await createCorpus(t);
  await createPlugin(rootDir, "plugin", "example");
  for (const concurrency of [NaN, Infinity, -Infinity, "invalid"]) {
    await assert.rejects(batch.run({ rootDir, concurrency, openclawPath: false }), /concurrency.*finite number/);
  }
  await assert.rejects(readFile(path.join(rootDir, "reports", "plugin-inspector-batch-report.json")), { code: "ENOENT" });
});

test("batch CLI rejects invalid and missing concurrency instead of passing --check", async (t) => {
  const rootDir = await createCorpus(t);
  await createPlugin(rootDir, "plugin", "example");
  for (const values of [["invalid"], ["Infinity"], []]) {
    await assert.rejects(
      execFileAsync(process.execPath, [cliPath, "batch", rootDir, "--no-openclaw", "--check", "--concurrency", ...values]),
      (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, /concurrency.*finite number/);
        return true;
      },
    );
  }
  await assert.rejects(readFile(path.join(rootDir, "reports", "plugin-inspector-batch-report.json")), { code: "ENOENT" });
});

test("batch retains independent reports for paths that flatten to the same name", async (t) => {
  const rootDir = await createCorpus(t);
  const plugins = [["a/b", "nested"], ["a-b", "flat"], ["a b", "spaced"]];
  for (const [relativePath, id] of plugins) await createPlugin(rootDir, relativePath, id);
  const { stdout } = await execFileAsync(process.execPath, [
    cliPath, "batch", rootDir, "--no-openclaw", "--keep-plugin-reports", "--concurrency", "3", "--json",
  ]);
  const aggregate = JSON.parse(stdout);
  assert.equal(aggregate.summary.pluginCount, plugins.length);
  const retainedFiles = await readdir(path.join(rootDir, "reports", "plugins"), { recursive: true });
  assert.equal(retainedFiles.filter((file) => path.basename(file) === "plugin-inspector-report.json").length, plugins.length);
  for (const [relativePath, id] of plugins) {
    const reportDir = path.join(rootDir, "reports", "plugins", relativePath);
    const report = JSON.parse(await readFile(path.join(reportDir, "plugin-inspector-report.json"), "utf8"));
    assert.equal(report.fixtures[0].id, id);
    assert.match(await readFile(path.join(reportDir, "plugin-inspector-report.md"), "utf8"), new RegExp(id));
    assert.ok((await readFile(path.join(reportDir, "plugin-inspector-issues.md"), "utf8")).length > 0);
  }
});

test("batch retains reports when the corpus root itself is a plugin", async (t) => {
  const rootDir = await createCorpus(t);
  await createPlugin(rootDir, ".", "root-plugin");
  const { report } = await batch.run({ rootDir, keepPluginReports: true, openclawPath: false });
  assert.equal(report.summary.pluginCount, 1);
  const retained = JSON.parse(await readFile(path.join(rootDir, "reports", "plugins", "plugin-inspector-report.json"), "utf8"));
  assert.equal(retained.fixtures[0].id, "root-plugin");
});

test("built entrypoints are looked up in the plugin, not in the current directory", async (t) => {
  const rootDir = await createCorpus(t);
  const elsewhere = await createCorpus(t);
  for (const id of ["shipped", "missing"]) {
    await createPlugin(rootDir, id, id);
    await writeFile(path.join(rootDir, id, "package.json"), JSON.stringify({
      name: id, version: "1.0.0", openclaw: { extensions: ["./src/entry.ts"], setupEntry: "./src/setup.ts" },
    }));
  }
  await mkdir(path.join(rootDir, "shipped/dist"));
  await mkdir(path.join(elsewhere, "dist"));
  for (const dir of [path.join(rootDir, "shipped"), elsewhere]) {
    await writeFile(path.join(dir, "dist/entry.js"), "export default {};");
    await writeFile(path.join(dir, "dist/setup.js"), "export default {};");
  }
  const expected = {
    shipped: [],
    missing: [[
      `extension:./src/entry.ts -> ${path.join("src", "entry.ts")}`,
      `setupEntry:./src/setup.ts -> ${path.join("src", "setup.ts")}`,
    ]],
  };
  const missingEntrypoints = async (dir) => {
    const report = JSON.parse(await readFile(path.join(dir, "plugin-inspector-report.json"), "utf8"));
    return report.warnings.filter(({ code }) => code === "package-entrypoint-missing").map(({ evidence }) => evidence);
  };
  const out = path.join(elsewhere, "reports");
  await execFileAsync(process.execPath, [
    cliPath, "batch", rootDir, "--no-openclaw", "--keep-plugin-reports", "--out", out,
  ], { cwd: elsewhere });
  for (const [id, evidence] of Object.entries(expected)) {
    const pluginRoot = path.join(rootDir, id);
    const inspect = [cliPath, "inspect", "--no-openclaw", "--plugin-root", pluginRoot, "--out"];
    await execFileAsync(process.execPath, [...inspect, path.join(out, `outside-${id}`)], { cwd: elsewhere });
    await execFileAsync(process.execPath, [...inspect, path.join(out, `inside-${id}`)], { cwd: pluginRoot });
    for (const dir of [`plugins/${id}`, `outside-${id}`, `inside-${id}`]) {
      assert.deepEqual(await missingEntrypoints(path.join(out, dir)), evidence, dir);
    }
  }
});

test("batch forwards phase observers without changing concurrent reports or failures", { timeout: 15000 }, async (t) => {
  const rootDir = await createCorpus(t);
  for (const id of ["alpha", "beta"]) {
    await createPlugin(rootDir, id, id);
    await writeFile(path.join(rootDir, id, "package.json"), JSON.stringify({
      name: id, version: "1.0.0", type: "module", main: "index.js",
    }));
    await writeFile(path.join(rootDir, id, "index.js"), 'throw new Error("must not execute plugin"); export default {};\n');
  }
  await createPlugin(rootDir, "malformed", "malformed");
  await writeFile(path.join(rootDir, "malformed", "plugin-inspector.config.json"), "{");
  const options = { rootDir, concurrency: 4, openclawPath: false, capture: false, allowExecution: false, generatedAt: "fixture" };
  const baseline = (await batch.run(options)).report;
  for (const concurrency of [1, 4]) {
    const events = [];
    const observed = await batch.run({ ...options, concurrency, onInspectionProgress(event) { events.push(event); } });
    assert.deepEqual(observed.report, baseline);
    assert.equal(observed.report.plugins.find(({ relativePath }) => relativePath === "malformed").status, "error");
    assert.equal(events.filter(({ phase, event }) => phase === "fixture" && event === "start").length, 2);
    assert.equal(events.filter(({ phase, event }) => phase === "fixture" && event === "end").length, 2);
    assert.equal(events.filter(({ phase, event }) => phase === "sdk" && event === "end").length, 2);
    for (const event of events) {
      assert.equal(Object.isFrozen(event), true);
      assert.equal(Number.isFinite(event.elapsedMs), true);
      assert.ok(event.elapsedMs >= 0);
    }
  }
  for (const onInspectionProgress of [
    () => { throw new Error("observer failure"); },
    () => Promise.reject(new Error("async observer failure")),
    () => new Promise(() => {}),
  ]) {
    assert.deepEqual((await batch.run({ ...options, onInspectionProgress })).report, baseline);
  }
});

test("batch honors SDK artifact input and preserves unresolved runtime entrypoints", async (t) => {
  const rootDir = await createCorpus(t);
  for (const id of ["packed", "missing-runtime"]) {
    const root = path.join(rootDir, id);
    await createPlugin(rootDir, id, id);
    await mkdir(path.join(root, "dist"));
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      name: id, version: "1.0.0", type: "module",
      openclaw: { extensions: ["./src/index.ts"], runtimeExtensions: [id === "packed" ? "./dist/index.js" : "./dist/missing.js"] },
    }));
    await writeFile(path.join(root, "dist/index.js"), "export default function register(api) { api.registerTool({}); }");
    if (id === "missing-runtime") {
      await mkdir(path.join(root, "src"));
      await writeFile(path.join(root, "src/index.ts"), "export default function register(api) { api.registerCommand({}); }");
    }
  }
  const common = { openclawPath: false, capture: false, allowExecution: false };
  const expected = {};
  for (const id of ["packed", "missing-runtime"]) {
    const result = await pluginRoot.runCheck({
      ...common, pluginRoot: path.join(rootDir, id), sdkUsageInputKind: "artifact",
      outDir: path.join(rootDir, "reports", "standalone", id),
    });
    expected[id] = JSON.parse(await readFile(result.paths.jsonPath, "utf8")).sdkUsage;
  }
  assert.equal(expected.packed.inputKind, "artifact");
  assert.equal(expected.packed.status, "complete");
  assert.equal(expected.packed.entries.find(({ key }) => key === "api-member:api.registerTool").evidence[0].path, "dist/index.js");
  assert.equal(expected["missing-runtime"].status, "partial");
  assert.ok(expected["missing-runtime"].unknowns.some(({ reason }) => reason.includes("./dist/missing.js")));
  assert.ok(!expected["missing-runtime"].entries.some(({ key }) => key === "api-member:api.registerCommand"));
  for (const concurrency of [1, 4]) {
    const outDir = path.join(rootDir, "reports", `artifact-${concurrency}`);
    await batch.run({ ...common, rootDir, outDir, concurrency, keepPluginReports: true, sdkUsageInputKind: "artifact" });
    for (const id of ["packed", "missing-runtime"]) {
      const report = JSON.parse(await readFile(path.join(outDir, "plugins", id, "plugin-inspector-report.json"), "utf8"));
      assert.deepEqual(report.sdkUsage, expected[id]);
    }
  }
  for (const sdkUsageInputKind of [undefined, "source"]) {
    const outDir = path.join(rootDir, "reports", `source-${sdkUsageInputKind ?? "default"}`);
    await batch.run({ ...common, rootDir, outDir, keepPluginReports: true, sdkUsageInputKind });
    const report = JSON.parse(await readFile(path.join(outDir, "plugins", "packed", "plugin-inspector-report.json"), "utf8"));
    assert.equal(report.sdkUsage.inputKind, "source");
    assert.equal(report.sdkUsage.status, "partial");
    assert.ok(report.sdkUsage.unknowns.some(({ reason }) => reason.includes("./src/index.ts")));
    assert.ok(!report.sdkUsage.entries.some(({ key }) => key === "api-member:api.registerTool"));
  }
});

async function createCapturePlugin(rootDir, id, config) {
  await createPlugin(rootDir, id, id);
  const root = path.join(rootDir, id);
  await writeFile(path.join(root, "package.json"), JSON.stringify({
    name: id, version: "1.0.0", type: "module", main: "index.js", openclaw: { extensions: ["./index.js"] },
  }));
  if (config) await writeFile(path.join(root, "plugin-inspector.config.json"), JSON.stringify(config));
  await writeFile(path.join(root, "index.js"), [
    'import { appendFileSync } from "node:fs";',
    'appendFileSync(new URL("./imported-by.log", import.meta.url), `${process.argv[1]}\\n`);',
    'export default function register(api) { api.registerTool({ name: "probe_tool", inputSchema: { type: "object" }, run() { return {}; } }); }',
  ].join("\n"));
  return root;
}

test("batch CLI runs real-SDK runtime capture in the same owned child as check", { timeout: 30000 }, async (t) => {
  const rootDir = await createCorpus(t);
  const root = await createCapturePlugin(rootDir, "probe", { capture: { runtime: true, mockSdk: false } });
  const env = { ...process.env, PLUGIN_INSPECTOR_EXECUTE_ISOLATED: "1" };
  const logPath = path.join(root, "imported-by.log");
  await execFileAsync(process.execPath, [cliPath, "check", "--no-openclaw"], { cwd: root, env });
  const checkImporter = (await readFile(logPath, "utf8")).trim();
  assert.notEqual(checkImporter, cliPath);
  await writeFile(logPath, "");
  await execFileAsync(process.execPath, [cliPath, "batch", rootDir, "--no-openclaw"], { env });
  assert.equal((await readFile(logPath, "utf8")).trim(), checkImporter);
});

test("batch forwards capture cancellation and budgets to each plugin", { timeout: 30000 }, async (t) => {
  const rootDir = await createCorpus(t);
  await createCapturePlugin(rootDir, "probe");
  const options = { rootDir, openclawPath: false, capture: true, allowExecution: true, mockSdk: true };
  assert.equal((await batch.run(options)).report.plugins[0].status, "pass");
  for (const limit of [{ signal: AbortSignal.abort() }, { timeoutMs: 1 }]) {
    assert.equal((await batch.run({ ...options, ...limit })).report.plugins[0].status, "error", JSON.stringify(Object.keys(limit)));
  }
});
