import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdir, symlink, writeFile } from "node:fs/promises";
import { crc32, deflateSync } from "node:zlib";
import { createTempDir } from "./helpers/temp-dir.js";
import path from "node:path";
import { test } from "node:test";
import { pluginRoot } from "../src/index.js";

async function sample(t, files = ["index.js", "openclaw.plugin.json", "assets/icon.png"]) {
  const root = await createTempDir(t, "plugin-artwork-");
  await writeFile(path.join(root, "package.json"), JSON.stringify({
    name: "sample-artwork", version: "0.1.0", type: "module", files,
    scripts: { prepack: `node -e "require('fs').writeFileSync('ran-script', 'yes')"` },
    openclaw: { extensions: ["./index.js"], compat: { pluginApi: ">=2026.10.0" } },
  }));
  await writeFile(path.join(root, "openclaw.plugin.json"), JSON.stringify({ id: "sample-artwork", name: "Sample Artwork" }));
  await writeFile(path.join(root, "index.js"), 'export default { id: "sample-artwork", register() {} };');
  return root;
}

async function check(root) {
  const { report } = await pluginRoot.runCheck({ pluginRoot: root, authorFacing: true, openclawPath: false });
  assert.equal(report.status, "pass");
  assert.equal(report.summary.breakageCount, 0);
  return report.issues.filter((issue) => issue.code.startsWith("package-icon-"));
}

test("authors can fix missing artwork without failing validation", async (t) => {
  const [issue] = await check(await sample(t));
  assert.equal(issue?.code, "package-icon-missing");
  assert.equal(issue.status, "open");
  assert.match(issue.authorRemediation.summary, /assets\/icon\.png/);
});

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

function monochromePng(width, height) {
  const chunk = (type, data) => {
    const bytes = Buffer.alloc(data.length + 12);
    bytes.writeUInt32BE(data.length);
    bytes.write(type, 4);
    data.copy(bytes, 8);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 1;
  const scanlines = Buffer.alloc((1 + Math.ceil(width / 8)) * height);
  return Buffer.concat([png.subarray(0, 8), chunk("IHDR", header), chunk("IDAT", deflateSync(scanlines)), chunk("IEND", Buffer.alloc(0))]);
}

function pngAtLimit() {
  const chunk = Buffer.alloc(512 * 1024 - png.length);
  chunk.writeUInt32BE(chunk.length - 12);
  chunk.write("npAD", 4);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]);
}

for (const [name, files, bytes, code, fix] of [
  ["exactly 512 KiB", undefined, pngAtLimit()],
  ["exactly the pixel limit, non-square", undefined, monochromePng(4096, 1024)],
  ["above the pixel limit, under the byte limit", undefined, monochromePng(4096, 1025), "pixel-limit", /4,194,304 total pixels/],
  ["explicit file", undefined, png],
  ["directory", ["assets"], png],
  ["glob", ["assets/*.png"], png],
  ["excluded by files", ["index.js", "openclaw.plugin.json"], png, "excluded", /package.json files/],
  ["empty allowlist", [], png, "excluded", /package.json files/],
  ["ignored", null, png, "excluded", /npmignore/],
  ["not PNG", undefined, Buffer.from("not an image"), "invalid", /PNG/],
  ["truncated", undefined, png.subarray(0, 32), "invalid", /PNG/],
  ["oversized", undefined, Buffer.alloc(512 * 1024 + 1), "oversized", /512 KiB/],
]) {
  test(`artwork: ${name}`, async (t) => {
    const root = await sample(t, files);
    await mkdir(path.join(root, "assets"));
    await writeFile(path.join(root, "assets/icon.png"), bytes);
    if (name === "ignored") await writeFile(path.join(root, ".npmignore"), "assets/\n");
    const issues = await check(root);
    assert.deepEqual(issues.map((issue) => issue.code), code ? [`package-icon-${code}`] : []);
    if (fix) assert.match(issues[0].authorRemediation.summary, fix);
    await assert.rejects(access(path.join(root, "ran-script")), { code: "ENOENT" });
  });
}

test("artwork must be a regular file in the package", async (t) => {
  const root = await sample(t);
  await mkdir(path.join(root, "assets"));
  await symlink("../index.js", path.join(root, "assets/icon.png"));
  const [issue] = await check(root);
  assert.equal(issue.code, "package-icon-invalid");
});


test("CI check exits successfully and reports missing artwork as a warning", async (t) => {
  const root = await sample(t);
  const output = execFileSync(process.execPath, [
    path.resolve("src/cli.js"), "check", "--plugin-root", root, "--no-openclaw", "--json",
  ], { cwd: root, encoding: "utf8", env: { ...process.env, CI: "true" } });
  const report = JSON.parse(output);
  assert.equal(report.status, "pass");
  assert.ok(report.warnings.some((warning) => warning.code === "package-icon-missing"));
});
