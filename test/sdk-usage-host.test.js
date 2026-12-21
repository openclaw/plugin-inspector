import { createTempDir } from "./helpers/temp-dir.js";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { fixtureSuites } from "../src/index.js";
import { createUsageProgram } from "../src/sdk-usage/program.js";

test("fixture reports reuse host declarations without sharing plugin bindings or stale host state", async (t) => {
  const directory = await createTempDir(t, "sdk-usage-host-");
  const targetRoot = path.join(directory, "host");
  const hostFile = path.join(targetRoot, "src/plugin-sdk/example.ts");
  const implementationFile = path.join(targetRoot, "src/implementation.ts");
  async function write(name, text) {
    await mkdir(path.dirname(name), { recursive: true });
    await writeFile(name, text);
  }
  const hostSource = `
import { implementation } from "../implementation.js";
export type OpenClawPluginApi = { registerTool(tool: unknown): void; registerService(service: unknown): void };
export function installWithHost(options: { bootstrap(api: OpenClawPluginApi): void }): unknown {
  return implementation(options);
}
`;
  await write(hostFile, hostSource);
  await write(implementationFile, "export function implementation(value: unknown): unknown { return value; }");
  await write(path.join(targetRoot, "package.json"), JSON.stringify({ name: "openclaw" }));
  const fixtures = [];
  for (const [id, method] of [["one", "registerTool"], ["two", "registerService"]]) {
    const pluginPath = `plugins/${id}`;
    fixtures.push({ id, name: id, path: pluginPath, seams: [] });
    await write(path.join(directory, pluginPath, "package.json"), JSON.stringify({ name: id, version: "1.0.0", type: "module" }));
    await write(path.join(directory, pluginPath, "index.ts"), `
import { installWithHost } from "openclaw/plugin-sdk/example";
installWithHost({ bootstrap(api) { api.${method}({}); } });
`);
  }
  const inspect = async (selected, label) => {
    const report = await fixtureSuites.inspect({
      config: { version: 1, submoduleRoot: "plugins", rootDir: directory, fixtures: selected },
      openclawPath: false, sdkUsageTargetPath: targetRoot, generatedAt: "test",
    });
    const jsonPath = path.join(directory, `${label}.json`);
    await fixtureSuites.writeReports(report, {
      cwd: directory, jsonPath,
      markdownPath: path.join(directory, `${label}.md`),
      issuesPath: path.join(directory, `${label}-issues.md`),
    });
    return JSON.parse(await readFile(jsonPath, "utf8"));
  };
  const originalRead = ts.sys.readFile;
  const reads = new Map();
  ts.sys.readFile = (file, ...args) => {
    const resolved = path.resolve(file);
    if (resolved.startsWith(targetRoot)) reads.set(resolved, (reads.get(resolved) ?? 0) + 1);
    return originalRead(file, ...args);
  };
  t.after(() => { ts.sys.readFile = originalRead; });
  const batch = await inspect(fixtures, "batch");
  assert.equal(reads.get(implementationFile) ?? 0, 0, "host implementation-only imports must not inflate the analysis graph");
  assert.equal(reads.get(hostFile), 1, "the immutable host is read once within a fixture batch");
  for (const [index, fixture] of fixtures.entries()) {
    const single = await inspect([fixture], fixture.id);
    assert.deepEqual(batch.fixtures[index].sdkUsage, single.fixtures[0].sdkUsage);
    const members = batch.fixtures[index].sdkUsage.entries.filter((entry) => entry.kind === "api-member");
    assert.deepEqual(members.map((entry) => entry.key), [index ? "api-member:api.registerService" : "api-member:api.registerTool"]);
  }
  await write(hostFile, hostSource.replaceAll("OpenClawPluginApi", "UnrelatedApi"));
  const changed = await inspect(fixtures, "changed-host");
  assert.ok(changed.fixtures.every((fixture) => fixture.sdkUsage.entries.every((entry) => entry.kind !== "api-member")), "a later batch must see the changed host contract");
});

test("published SDK declarations can live in a directory starting with two dots", async (t) => {
  const root = await createTempDir(t, "sdk-types-");
  const host = path.join(root, "host");
  const types = path.join(host, "..types", "example.d.ts");
  await mkdir(path.dirname(types), { recursive: true });
  await writeFile(types, "export declare const example: string;");
  await writeFile(path.join(host, "package.json"), JSON.stringify({
    exports: { "./plugin-sdk/example": { types: "./..types/example.d.ts" } },
  }));
  const entry = { path: path.join(root, "entry.ts"), text: 'import { example } from "openclaw/plugin-sdk/example";' };
  const { program } = createUsageProgram([entry], host);
  assert.ok(program.getSourceFiles().some((source) => path.resolve(source.fileName) === types));
});

test("a missing import in one program does not mask a later plugin input", async (t) => {
  const root = await createTempDir(t, "sdk-resolve-");
  const host = path.join(root, "host");
  const cache = { sources: new Map() };
  const shared = { path: path.join(root, "shared.ts"), text: "export const value = 1;" };
  function inspect(name, extraFiles = []) {
    const entry = { path: path.join(root, name), text: 'export { value } from "./shared";' };
    const context = createUsageProgram([entry, ...extraFiles], host, cache);
    return context.localSource("./shared", context.sources[0])?.text;
  }

  assert.equal(inspect("first.ts"), undefined);
  await writeFile(shared.path, shared.text);
  assert.equal(inspect("second.ts", [shared]), shared.text);
});

test("host declarations that require inferred exported types retain their original source", async (t) => {
  const directory = await createTempDir(t, "sdk-usage-inferred-host-");
  const targetRoot = path.join(directory, "host");
  const plugin = path.join(directory, "plugins/example");
  await mkdir(path.join(targetRoot, "src/plugin-sdk"), { recursive: true });
  await mkdir(plugin, { recursive: true });
  await writeFile(path.join(targetRoot, "src/plugin-sdk/example.ts"), `
export type OpenClawPluginApi = { registerTool(tool: unknown): void };
const install = (options: { bootstrap(api: OpenClawPluginApi): void }): unknown => options;
export const installWithHost = install;
`);
  await writeFile(path.join(plugin, "package.json"), JSON.stringify({ name: "example", version: "1.0.0" }));
  await writeFile(path.join(plugin, "index.ts"), `
import { installWithHost } from "openclaw/plugin-sdk/example";
installWithHost({ bootstrap(api) { api.registerTool({}); } });
`);
  const report = await fixtureSuites.inspect({
    config: { version: 1, submoduleRoot: "plugins", rootDir: directory, fixtures: [{ id: "example", path: "plugins/example" }] },
    openclawPath: false, sdkUsageTargetPath: targetRoot,
  });
  assert.ok(report.fixtures[0].sdkUsage.entries.some((entry) => entry.key === "api-member:api.registerTool"));
});

test("an inferred host export does not pull typed function implementations into the program", async (t) => {
  const directory = await createTempDir(t, "sdk-usage-mixed-host-");
  const targetRoot = path.join(directory, "host");
  const sdkRoot = path.join(targetRoot, "src/plugin-sdk");
  const plugin = path.join(directory, "plugins/example");
  await mkdir(sdkRoot, { recursive: true });
  await mkdir(plugin, { recursive: true });
  await writeFile(path.join(targetRoot, "package.json"), "{}");
  await writeFile(path.join(sdkRoot, "example.ts"), `
import { implementation } from "../implementation.js";
export type OpenClawPluginApi = { registerTool(tool: unknown): void };
function install(options: { bootstrap(api: OpenClawPluginApi): void }): unknown {
  return implementation(options);
}
export const installWithHost = install;
`);
  const implementationFile = path.join(targetRoot, "src/implementation.ts");
  await writeFile(implementationFile, "export function implementation(value: unknown): unknown { return value; }");
  await writeFile(path.join(plugin, "package.json"), JSON.stringify({ name: "example", version: "1.0.0" }));
  await writeFile(path.join(plugin, "index.ts"), `
import { installWithHost } from "openclaw/plugin-sdk/example";
installWithHost({ bootstrap(api) { api.registerTool({}); } });
`);
  const context = createUsageProgram([{
    path: path.join(plugin, "index.ts"), text: await readFile(path.join(plugin, "index.ts"), "utf8"),
  }], targetRoot, { sources: new Map() });
  assert.equal(context.program.getSourceFile(implementationFile), undefined,
    "inferred exports must not retain imports used only by explicitly typed bodies");
  const report = await fixtureSuites.inspect({
    config: { version: 1, submoduleRoot: "plugins", rootDir: directory, fixtures: [{ id: "example", path: "plugins/example" }] },
    openclawPath: false, sdkUsageTargetPath: targetRoot,
  });
  assert.ok(report.fixtures[0].sdkUsage.entries.some((entry) => entry.key === "api-member:api.registerTool"));
});

test("inferred host facades retain transitive declaration augmentations", async (t) => {
  const directory = await createTempDir(t, "sdk-usage-augmented-host-");
  const sdk = path.join(directory, "src/plugin-sdk");
  await mkdir(sdk, { recursive: true });
  await writeFile(path.join(directory, "package.json"), "{}");
  await writeFile(path.join(directory, "src/augmentation.ts"), `
export {};
declare global { interface OpenClawPluginApi { registerTool(tool: unknown): void } }
`);
  await writeFile(path.join(directory, "src/implementation.ts"), `
import "./augmentation.js";
export function implementation(value: unknown): unknown { return value; }
`);
  await writeFile(path.join(sdk, "example.ts"), `
import { implementation } from "../implementation.js";
function install(options: { bootstrap(api: OpenClawPluginApi): void }): unknown { return implementation(options); }
export const installWithHost = install;
`);
  const context = createUsageProgram([{
    path: path.join(directory, "plugin.ts"),
    text: 'import { installWithHost } from "openclaw/plugin-sdk/example"; installWithHost({ bootstrap(api) {} });',
  }], directory, { sources: new Map() });
  const parameter = context.sources[0].statements[1].expression.arguments[0].properties[0].parameters[0];
  assert.ok(context.checker.getTypeAtLocation(parameter).getProperty("registerTool"),
    "body-only imports may still contribute to the public type environment");
});

test("inferred host function properties survive typed-body pruning", async (t) => {
  const directory = await createTempDir(t, "sdk-usage-expando-host-");
  const sdk = path.join(directory, "src/plugin-sdk");
  await mkdir(sdk, { recursive: true });
  await writeFile(path.join(directory, "package.json"), "{}");
  await writeFile(path.join(sdk, "example.ts"), `
export type OpenClawPluginApi = { registerTool(tool: unknown): void };
function initialize(): void {}
initialize.register = (api: OpenClawPluginApi): void => {};
export const initializeWithHost = initialize;
`);
  const context = createUsageProgram([{
    path: path.join(directory, "plugin.ts"),
    text: 'import { initializeWithHost } from "openclaw/plugin-sdk/example"; initializeWithHost.register({ registerTool() {} });',
  }], directory, { sources: new Map() });
  const call = context.sources[0].statements[1].expression;
  assert.ok(context.checker.getTypeAtLocation(call.expression.expression).getProperty("register"),
    "top-level function properties must retain their inferred signatures");
});

for (const [label, declaration] of [
  ["library references", '/// <reference lib="dom" />\nexport declare function implementation(value: unknown): unknown;'],
  ["UMD namespace exports", 'export as namespace HostSurface;\nexport declare function implementation(value: unknown): unknown;'],
]) {
test(`body-only imports retain ${label}`, async (t) => {
  const directory = await createTempDir(t, "sdk-usage-declaration-effect-");
  const sdk = path.join(directory, "src/plugin-sdk");
  await mkdir(sdk, { recursive: true });
  await writeFile(path.join(directory, "package.json"), "{}");
  const implementation = path.join(directory, "src/implementation.d.ts");
  await writeFile(implementation, declaration);
  await writeFile(path.join(sdk, "example.ts"), `
import { implementation } from "../implementation.js";
function install(options: unknown): unknown { return implementation(options); }
export const installWithHost = install;
`);
  const context = createUsageProgram([{
    path: path.join(directory, "plugin.ts"),
    text: 'import { installWithHost } from "openclaw/plugin-sdk/example"; installWithHost({});',
  }], directory, { sources: new Map() });
  assert.ok(context.program.getSourceFile(implementation), "declaration effects must remain in the public type graph");
  if (label === "library references") assert.ok(context.program.getSourceFiles().some((file) => path.basename(file.fileName) === "lib.dom.d.ts"));
});
}

for (const prefix of ["", "/* license */ ", "/* license\n */ "]) {
test(`host reference directives retain SDK types after ${JSON.stringify(prefix)}`, async (t) => {
  const directory = await createTempDir(t, "sdk-usage-reference-host-");
  const targetRoot = path.join(directory, "host");
  const sdkRoot = path.join(targetRoot, "src/plugin-sdk");
  const plugin = path.join(directory, "plugins/example");
  await mkdir(sdkRoot, { recursive: true });
  await mkdir(plugin, { recursive: true });
  await writeFile(path.join(sdkRoot, "example.ts"), `
${prefix}/// <reference path="./types.d.ts" />
export function installWithHost(options: { bootstrap(api: OpenClawPluginApi): void }): void {}
`);
  await writeFile(path.join(sdkRoot, "types.d.ts"), "interface OpenClawPluginApi { registerTool(tool: unknown): void; }");
  await writeFile(path.join(plugin, "package.json"), JSON.stringify({ name: "example", version: "1.0.0" }));
  await writeFile(path.join(plugin, "index.ts"), `
import { installWithHost } from "openclaw/plugin-sdk/example";
installWithHost({ bootstrap(api) { api.registerTool({}); } });
`);
  const report = await fixtureSuites.inspect({
    config: { version: 1, submoduleRoot: "plugins", rootDir: directory, fixtures: [{ id: "example", path: "plugins/example" }] },
    openclawPath: false, sdkUsageTargetPath: targetRoot,
  });
  assert.ok(report.fixtures[0].sdkUsage.entries.some((entry) => entry.key === "api-member:api.registerTool"));
});
}
