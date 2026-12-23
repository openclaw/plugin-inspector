import { createWeatherPlugin } from "./helpers/weather-plugin.js";
import { createTempDir } from "./helpers/temp-dir.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";

const execFileAsync = promisify(execFile);

test("version and subcommand help never run a check or write files", async (t) => {
  const cwd = await createTempDir(t, "plugin-inspector-cli-info-");
  const cli = path.resolve("src/cli.js");
  const { version } = JSON.parse(await readFile("package.json", "utf8"));
  const result = await execFileAsync(process.execPath, [cli, "--version"], { cwd });
  assert.equal(result.stdout.trim(), version);
  assert.equal(result.stderr, "");
  const help = await execFileAsync(process.execPath, [cli, "--help"], { cwd });
  assert.match(help.stdout, /Usage:/);
  for (const command of ["check", "inspect", "report", "ci", "batch", "config", "init", "capture"]) {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cli, command, "--help"], { cwd });
    assert.equal(stdout, help.stdout);
    assert.equal(stderr, "");
  }
  assert.deepEqual(await readdir(cwd), []);
});

test("check command runs from a plugin root without fixture config", async (t) => {
  const rootDir = await createWeatherPlugin(t, "plugin-inspector-cli-root-");

  const cliPath = path.resolve("src/cli.js");
  const { stdout } = await execFileAsync(process.execPath, [cliPath, "check", "--out", "reports", "--no-openclaw"], {
    cwd: rootDir,
  });
  const report = JSON.parse(await readFile(path.join(rootDir, "reports", "plugin-inspector-report.json"), "utf8"));
  const issues = await readFile(path.join(rootDir, "reports", "plugin-inspector-issues.md"), "utf8");

  assert.match(stdout, /Status: PASS/);
  assert.equal(report.summary.logCount, report.logs.length);
  assert.match(stdout, new RegExp(`Logs: ${report.logs.length}\\b`));
  assert.doesNotMatch(stdout, /Logs: undefined/);
  assert.equal(report.targetOpenClaw.status, "disabled");
  assert.equal(report.fixtures[0].id, "weather");
  assert.ok(report.fixtures[0].package.openclaw.entrypoints.some((entrypoint) => entrypoint.exists));
  assert.match(issues, /# OpenClaw Plugin Issue Findings/);

  await execFileAsync(
    process.execPath,
    [cliPath, "check", "--out", "capture-reports", "--no-openclaw", "--capture", "--allow-execute"],
    { cwd: rootDir },
  );
  const capture = JSON.parse(
    await readFile(path.join(rootDir, "capture-reports", "plugin-inspector-runtime-capture.json"), "utf8"),
  );
  assert.equal(capture.summary.capturedCount, 1);
  assert.equal(capture.summary.registrationCount, 1);
});

test("check command can target a plugin root and use runtime aliases", async (t) => {
  const rootDir = await createCliPluginRoot(t, "plugin-inspector-cli-target-");
  const cliPath = path.resolve("src/cli.js");

  await execFileAsync(
    process.execPath,
    [cliPath, "--plugin-root", rootDir, "--out", "reports", "--no-openclaw", "--runtime", "--mock-sdk", "--allow-execute"],
    {
      cwd: os.tmpdir(),
    },
  );

  const report = JSON.parse(await readFile(path.join(rootDir, "reports", "plugin-inspector-report.json"), "utf8"));
  const capture = JSON.parse(
    await readFile(path.join(rootDir, "reports", "plugin-inspector-runtime-capture.json"), "utf8"),
  );
  assert.equal(report.fixtures[0].id, "weather");
  assert.equal(capture.summary.capturedCount, 1);
});

test("check command sanitizes absolute OpenClaw paths in JSON output and artifacts", async (t) => {
  const rootDir = await createCliPluginRoot(t, "plugin-inspector-cli-sanitize-");
  const openclawPath = await createTargetOpenClaw(rootDir);
  const cliPath = path.resolve("src/cli.js");

  const { stdout } = await execFileAsync(
    process.execPath,
    [cliPath, "check", "--out", "reports", "--openclaw", openclawPath, "--json"],
    { cwd: rootDir },
  );
  const output = JSON.parse(stdout);
  const artifact = JSON.parse(await readFile(path.join(rootDir, "reports", "plugin-inspector-report.json"), "utf8"));

  assert.equal(output.targetOpenClaw.configuredPath, "<OPENCLAW_PATH>");
  assert.equal(artifact.targetOpenClaw.configuredPath, "<OPENCLAW_PATH>");
  assert.deepEqual(artifact.targetOpenClaw.searchedPaths, ["<OPENCLAW_PATH>"]);
  assert.doesNotMatch(stdout, new RegExp(escapeRegExp(openclawPath)));
});

test("inspect command runs from a plugin root and can write CI outputs", async (t) => {
  const rootDir = await createCliPluginRoot(t, "plugin-inspector-cli-inspect-");
  const cliPath = path.resolve("src/cli.js");

  const { stdout } = await execFileAsync(process.execPath, [
    cliPath,
    "inspect",
    "--out",
    "reports",
    "--no-openclaw",
    "--sarif",
    "--junit",
  ], {
    cwd: rootDir,
  });

  const sarif = JSON.parse(await readFile(path.join(rootDir, "reports", "plugin-inspector.sarif"), "utf8"));
  const junit = await readFile(path.join(rootDir, "reports", "plugin-inspector.junit.xml"), "utf8");

  assert.match(stdout, /Status: PASS/);
  assert.equal(sarif.version, "2.1.0");
  assert.match(junit, /<testsuite name="plugin-inspector"/);
});

test("inspect command only fails plugin-root findings when check mode is requested", async (t) => {
  const rootDir = await createCliPluginRoot(t, "plugin-inspector-cli-inspect-non-check-");
  await writeFile(
    path.join(rootDir, "plugin-inspector.config.json"),
    `${JSON.stringify(
      { version: 1, plugin: { id: "weather", priority: "high", sourceRoot: "src", expect: { registrations: ["missingTool"] } } },
      null,
      2,
    )}\n`,
    "utf8",
  );
  const cliPath = path.resolve("src/cli.js");

  const { stdout } = await execFileAsync(
    process.execPath,
    [cliPath, "inspect", "--out", "reports", "--no-openclaw"],
    { cwd: rootDir },
  );

  assert.match(stdout, /Status: FAIL/);
  await assert.rejects(
    () => execFileAsync(process.execPath, [cliPath, "inspect", "--out", "check-reports", "--no-openclaw", "--check"], { cwd: rootDir }),
    (error) => {
      assert.match(error.stderr, /plugin-inspector found 1 breakages/);
      return true;
    },
  );
});

test("capture command defaults to the mock SDK", async (t) => {
  const rootDir = await createCliPluginRoot(t, "plugin-inspector-cli-capture-mock-default-");
  const cliPath = path.resolve("src/cli.js");

  const { stdout } = await execFileAsync(
    process.execPath,
    [cliPath, "capture", "src/index.js", "--allow-execute"],
    {
      cwd: rootDir,
      env: { ...process.env, PLUGIN_INSPECTOR_EXECUTE_ISOLATED: "1" },
    },
  );
  const capture = JSON.parse(stdout);

  assert.equal(capture.mockSdk, true);
  assert.equal(capture.captured.some((item) => item.kind === "registration" && item.name === "registerTool"), true);
});

test("inspect command with config applies author-facing filtering", async (t) => {
  const rootDir = await createFixtureSetRoot(t, "plugin-inspector-cli-inspect-config-author-");
  const cliPath = path.resolve("src/cli.js");

  await execFileAsync(process.execPath, [
    cliPath,
    "inspect",
    "--config",
    path.join(rootDir, "plugin-inspector.config.json"),
    "--out",
    "reports",
    "--no-openclaw",
    "--author-facing",
  ]);
  const report = JSON.parse(await readFile(path.join(rootDir, "reports", "plugin-inspector-report.json"), "utf8"));

  assert.equal(report.issues.some((issue) => issue.code === "runtime-tool-capture"), false);
  assert.equal(report.summary.inspectorGapCount, 0);
  assert.ok(report.issues.some((issue) => issue.code === "legacy-root-sdk-import"));
  assert.ok(report.issues.every((issue) => issue.authorRemediation?.docsUrl));
});

test("report command with config rejects the legacy inspector-gap flag", async (t) => {
  const rootDir = await createFixtureSetRoot(t, "plugin-inspector-cli-report-config-legacy-");
  const cliPath = path.resolve("src/cli.js");

  await assert.rejects(
    () =>
      execFileAsync(process.execPath, [
        cliPath,
        "report",
        "--config",
        path.join(rootDir, "plugin-inspector.config.json"),
        "--out",
        "reports",
        "--include-inspector-gaps",
      ]),
    (error) => {
      assert.match(error.stderr, /--include-inspector-gaps has been replaced by --author-facing/);
      return true;
    },
  );
});

test("check command can enable runtime capture from plugin config", async (t) => {
  const rootDir = await createCliPluginRoot(t, "plugin-inspector-cli-config-runtime-");
  await writeFile(
    path.join(rootDir, "plugin-inspector.config.json"),
    `${JSON.stringify({ version: 1, capture: { runtime: true, mockSdk: true } }, null, 2)}\n`,
    "utf8",
  );
  const cliPath = path.resolve("src/cli.js");

  await execFileAsync(process.execPath, [cliPath, "check", "--out", "reports", "--no-openclaw", "--allow-execute"], {
    cwd: rootDir,
  });

  const capture = JSON.parse(
    await readFile(path.join(rootDir, "reports", "plugin-inspector-runtime-capture.json"), "utf8"),
  );
  assert.equal(capture.summary.registrationCount, 1);
});

test("check command filters author-facing output and rejects the legacy inspector-gap flag", async (t) => {
  const rootDir = await createCliPluginRoot(t, "plugin-inspector-cli-inspector-gaps-");
  await writeFile(
    path.join(rootDir, "openclaw.plugin.json"),
    `${JSON.stringify({ id: "weather", name: "Weather", version: "1.0.0" }, null, 2)}\n`,
    "utf8",
  );
  const cliPath = path.resolve("src/cli.js");

  await execFileAsync(process.execPath, [cliPath, "check", "--out", "reports", "--no-openclaw"], {
    cwd: rootDir,
  });
  const defaultReport = JSON.parse(
    await readFile(path.join(rootDir, "reports", "plugin-inspector-report.json"), "utf8"),
  );

  await execFileAsync(process.execPath, [cliPath, "check", "--out", "author-reports", "--no-openclaw", "--author-facing"], {
    cwd: rootDir,
  });
  const authorReport = JSON.parse(
    await readFile(path.join(rootDir, "author-reports", "plugin-inspector-report.json"), "utf8"),
  );

  assert.ok(defaultReport.suggestions.some((finding) => finding.code === "runtime-tool-capture"));
  assert.ok(defaultReport.issues.some((issue) => issue.issueClass === "inspector-gap"));
  assert.equal(authorReport.suggestions.some((finding) => finding.code === "runtime-tool-capture"), false);
  assert.equal(authorReport.issues.some((issue) => issue.issueClass === "inspector-gap"), false);
  assert.ok(authorReport.issues.some((issue) => issue.code === "legacy-root-sdk-import"));
  assert.ok(authorReport.issues.every((issue) => issue.authorRemediation?.docsUrl));

  await assert.rejects(
    () =>
      execFileAsync(
        process.execPath,
        [cliPath, "check", "--out", "legacy-reports", "--no-openclaw", "--include-inspector-gaps"],
        { cwd: rootDir },
      ),
    (error) => {
      assert.match(error.stderr, /--include-inspector-gaps has been replaced by --author-facing/);
      return true;
    },
  );
});

test("config command prints resolved plugin root config", async (t) => {
  const rootDir = await createCliPluginRoot(t, "plugin-inspector-cli-config-print-");
  const cliPath = path.resolve("src/cli.js");

  const { stdout } = await execFileAsync(process.execPath, [cliPath, "config", "--plugin-root", rootDir]);
  const { stdout: jsonStdout } = await execFileAsync(process.execPath, [
    cliPath,
    "config",
    "--plugin-root",
    rootDir,
    "--json",
  ]);
  const config = JSON.parse(jsonStdout);

  assert.match(stdout, /Plugin: weather/);
  assert.match(stdout, /Runtime capture: off/);
  assert.equal(config.fixtures[0].id, "weather");
  assert.equal(config.fixtures[0].subdir, "src");
});

test("ci command writes CI summary artifacts", async (t) => {
  const rootDir = await createCliPluginRoot(t, "plugin-inspector-cli-ci-");
  const cliPath = path.resolve("src/cli.js");

  const { stdout } = await execFileAsync(
    process.execPath,
    [cliPath, "ci", "--config", path.join(rootDir, "plugin-inspector.config.json"), "--out", "reports", "--no-openclaw"],
    {
      cwd: rootDir,
    },
  );

  const report = JSON.parse(await readFile(path.join(rootDir, "reports", "plugin-inspector-report.json"), "utf8"));
  const summary = JSON.parse(
    await readFile(path.join(rootDir, "reports", "plugin-inspector-ci-summary.json"), "utf8"),
  );
  const markdown = await readFile(path.join(rootDir, "reports", "plugin-inspector-ci-summary.md"), "utf8");
  const sarif = JSON.parse(await readFile(path.join(rootDir, "reports", "plugin-inspector.sarif"), "utf8"));
  const junit = await readFile(path.join(rootDir, "reports", "plugin-inspector.junit.xml"), "utf8");

  assert.match(stdout, /Status: PASS/);
  assert.match(stdout, /Artifacts: 1/);
  assert.equal(report.targetOpenClaw.status, "disabled");
  assert.ok(Array.isArray(report.issues));
  assert.equal(summary.status, "pass");
  assert.equal(summary.summary.breakages, 0);
  assert.equal(summary.summary.issues, report.summary.issueCount);
  assert.equal(summary.artifacts.compatibility, "plugin-inspector-report.json");
  assert.match(markdown, /# Plugin Inspector CI Summary/);
  assert.equal(sarif.runs[0].tool.driver.name, "plugin-inspector");
  assert.match(junit, /failures="0"/);
});

test("ci command with a plugin-root config still runs requested runtime capture", async (t) => {
  const rootDir = await createCliPluginRoot(t, "plugin-inspector-cli-ci-config-runtime-");
  const cliPath = path.resolve("src/cli.js");

  await execFileAsync(
    process.execPath,
    [
      cliPath,
      "ci",
      "--config",
      path.join(rootDir, "plugin-inspector.config.json"),
      "--out",
      "reports",
      "--no-openclaw",
      "--runtime",
      "--mock-sdk",
      "--allow-execute",
    ],
    { cwd: os.tmpdir() },
  );

  const capture = JSON.parse(
    await readFile(path.join(rootDir, "reports", "plugin-inspector-runtime-capture.json"), "utf8"),
  );
  assert.equal(capture.summary.capturedCount, 1);
});

test("ci command applies author-facing filtering to report, summary, and CI artifacts", async (t) => {
  const rootDir = await createCliPluginRoot(t, "plugin-inspector-cli-ci-author-facing-");
  await writeFile(
    path.join(rootDir, "openclaw.plugin.json"),
    `${JSON.stringify({ id: "weather", name: "Weather", version: "1.0.0" }, null, 2)}\n`,
    "utf8",
  );
  const cliPath = path.resolve("src/cli.js");

  const { stdout } = await execFileAsync(
    process.execPath,
    [
      cliPath,
      "ci",
      "--config",
      path.join(rootDir, "plugin-inspector.config.json"),
      "--out",
      "reports",
      "--no-openclaw",
      "--author-facing",
    ],
    {
      cwd: rootDir,
    },
  );

  const report = JSON.parse(await readFile(path.join(rootDir, "reports", "plugin-inspector-report.json"), "utf8"));
  const summary = JSON.parse(
    await readFile(path.join(rootDir, "reports", "plugin-inspector-ci-summary.json"), "utf8"),
  );
  const sarif = JSON.parse(await readFile(path.join(rootDir, "reports", "plugin-inspector.sarif"), "utf8"));
  const junit = await readFile(path.join(rootDir, "reports", "plugin-inspector.junit.xml"), "utf8");

  assert.match(stdout, /Status: PASS/);
  assert.equal(report.issues.some((issue) => issue.code === "runtime-tool-capture"), false);
  assert.equal(summary.summary.inspectorGaps, 0);
  assert.equal(summary.summary.issues, report.summary.issueCount);
  assert.equal(sarif.runs[0].results.some((result) => result.ruleId === "runtime-tool-capture"), false);
  assert.doesNotMatch(junit, /runtime-tool-capture/);
});

test("init command writes plugin config and CI workflow", async (t) => {
  const rootDir = await createCliPluginRoot(t, "plugin-inspector-cli-init-");
  const cliPath = path.resolve("src/cli.js");

  const { stdout } = await execFileAsync(
    process.execPath,
    [cliPath, "init", "--plugin-root", rootDir, "--ci", "--package-manager", "pnpm", "--force"],
  );
  const config = JSON.parse(await readFile(path.join(rootDir, "plugin-inspector.config.json"), "utf8"));
  const workflow = await readFile(path.join(rootDir, ".github", "workflows", "plugin-inspector.yml"), "utf8");

  assert.match(stdout, /^wrote plugin-inspector\.config\.json$/m);
  assert.match(stdout, /^wrote \.github\/workflows\/plugin-inspector\.yml$/m);
  assert.match(stdout, /^package manager: pnpm$/m);
  assert.equal(stdout.includes(rootDir), false);
  assert.equal(config.plugin.id, "weather");
  assert.equal(config.plugin.sourceRoot, "src");
  assert.equal(config.capture.mockSdk, true);
  assert.match(workflow, /actions\/checkout@v7/);
  assert.match(workflow, /actions\/setup-node@v7/);
  assert.match(workflow, /node-version: 24\.24\.0(?:\n|$)/);
  assert.match(workflow, /actions\/upload-artifact@v7/);
  assert.match(workflow, /pnpm dlx @openclaw\/plugin-inspector ci --no-openclaw --runtime --mock-sdk --allow-execute/);
});

test("init command --workflow writes the workflow without --ci", async (t) => {
  const rootDir = await createCliPluginRoot(t, "plugin-inspector-cli-init-workflow-");
  const cliPath = path.resolve("src/cli.js");
  const args = [cliPath, "init", "--plugin-root", rootDir, "--workflow", "ci/inspect.yml", "--force"];

  const dryRun = await execFileAsync(process.execPath, [...args, "--dry-run"]);
  assert.ok(dryRun.stdout.split(/\r?\n/).includes(`would write ${path.join("ci", "inspect.yml")}`));
  assert.equal(existsSync(path.join(rootDir, "ci", "inspect.yml")), false);

  const { stdout } = await execFileAsync(process.execPath, args);
  const workflow = await readFile(path.join(rootDir, "ci", "inspect.yml"), "utf8");

  assert.ok(stdout.split(/\r?\n/).includes(`wrote ${path.join("ci", "inspect.yml")}`));
  assert.match(workflow, /@openclaw\/plugin-inspector ci --no-openclaw --runtime --mock-sdk --allow-execute/);
  assert.equal(existsSync(path.join(rootDir, ".github", "workflows", "plugin-inspector.yml")), false);
});

test("init command --workflow rejects missing destinations before writing", async (t) => {
  for (const flags of [["--workflow"], ["--workflow", "--force"], ["--workflow", ""]]) {
    const rootDir = await createTempDir(t, "plugin-inspector-cli-init-missing-workflow-");
    await assert.rejects(
      execFileAsync(process.execPath, [path.resolve("src/cli.js"), "init", "--plugin-root", rootDir, ...flags]),
      (error) => error.code === 1 && /--workflow requires a path/.test(error.stderr),
    );
    assert.deepEqual(await readdir(rootDir), []);
  }
});

test("value flags reject a following flag or a missing value before writing", async (t) => {
  const cases = [
    ["cli.js", ["config", "--root= "], /--root requires a value/],
    ["cli.js", ["init", "--plugin-root", " \t"], /--plugin-root requires a value/],
    ["cli.js", ["inspect", "--config", "fixture.json", "--root", ""], /--root requires a value/],
    ["cli.js", ["report", "--config", " "], /--config requires a value/],
    ["cli.js", ["batch", ".", "--concurrency", " "], /--concurrency requires a finite number/],
    ["cli.js", ["check", "--out", "reports", "--out", " "], /--out requires a value/],
    ["cli.js", ["check", "--openclaw-version", "beta", "--openclaw-version", ""], /--openclaw-version requires a value/],
    ["cli.js", ["ci", "--sarif", ""], /--sarif requires a non-blank path/],
    ["cli.js", ["ci", "--junit", "file.xml", "--junit", " "], /--junit requires a non-blank path/],
    ["cli.js", ["capture", " "], /capture requires an entrypoint path/],
    ["cli.js", ["batch", " "], /batch requires a folder/],
    ["capture-cli.js", ["entry.js", "--output", " "], /--output requires a value/],
    ["synthetic-probes-cli.js", ["--entrypoint", " "], /--entrypoint requires a value/],
    ["cli.js", ["check", "--plugin-root", ".", "--out", "--no-openclaw"], /--out requires a value/],
    ["cli.js", ["check", "--plugin-root", ".", "--no-openclaw", "--out"], /--out requires a value/],
    ["cli.js", ["check", "--plugin-root", ".", "--no-openclaw", "--out", ""], /--out requires a value/],
    ["cli.js", ["check", "--out", "reports", "--no-openclaw", "--out"], /--out requires a value/],
    ["cli.js", ["init", "--config", "first.json", "--config", "--ci"], /--config requires a value/],
    ["cli.js", ["inspect", "--plugin-root", ".", "--openclaw", "--json"], /--openclaw requires a value/],
    ["cli.js", ["check", "--openclaw", "--no-openclaw"], /--openclaw requires a value/],
    ["cli.js", ["ci", "--openclaw", "--no-openclaw"], /--openclaw requires a value/],
    ["cli.js", ["report", "--openclaw", "--no-openclaw"], /--openclaw requires a value/],
    ["cli.js", ["batch", ".", "--openclaw", "--no-openclaw"], /--openclaw requires a value/],
    ["cli.js", ["check", "--plugin-root", ".", "--root", "--no-openclaw"], /--root requires a value/],
    ["cli.js", ["config", "--plugin-root", ".", "--root"], /--root requires a value/],
    ["cli.js", ["init", "--plugin-root", ".", "--root", "--ci"], /--root requires a value/],
    ["cli.js", ["ci", "--plugin-root", ".", "--out", "--no-openclaw"], /--out requires a value/],
    ["cli.js", ["report", "--config", "--json"], /--config requires a value/],
    ["cli.js", ["config", "--config", "--json"], /--config requires a value/],
    ["cli.js", ["batch", ".", "--out", "--check"], /--out requires a value/],
    ["cli.js", ["init", "--plugin-root", ".", "--config", "--ci"], /--config requires a value/],
    ["cli.js", ["init", "--plugin-root", ".", "--config", "--dry-run"], /--config requires a value/],
    ["cli.js", ["init", "--plugin-root", ".", "--ci", "--package-manager", "--dry-run"], /--package-manager requires a value/],
    ["cli.js", ["capture", "--output", "--allow-execute", "entry.js"], /--output requires a value/],
    ["capture-cli.js", ["entry.js", "--output", "--mock-sdk"], /--output requires a value/],
    ["synthetic-probes-cli.js", ["--entrypoint", "--mock-sdk"], /--entrypoint requires a value/],
  ];
  for (const [script, args, message] of cases) {
    const rootDir = await createCliPluginRoot(t, "plugin-inspector-cli-value-flag-");
    const filesBefore = await readdir(rootDir);
    await assert.rejects(
      execFileAsync(process.execPath, [path.resolve("src", script), ...args], {
        cwd: rootDir,
        env: { ...process.env, PLUGIN_INSPECTOR_EXECUTE_ISOLATED: "1" },
      }),
      (error) => error.code === 1 && message.test(error.stderr),
    );
    assert.deepEqual(await readdir(rootDir), filesBefore);
  }
});

test("malformed plugin JSON files are named in the error", async (t) => {
  const cases = [
    ["package.json", '{"name":"weather",}', ["check", "--no-openclaw"]],
    ["package.json", "", ["init", "--dry-run"]],
    ["openclaw.plugin.json", '{"id":"weather",}', ["config"]],
    ["openclaw.plugin.json", '{"id":"weather",}', ["init", "--dry-run"]],
    ["plugin-inspector.config.json", '{"version":1,}', ["ci", "--no-openclaw"]],
    ["plugin-inspector.config.json", '{"version":1,}', ["report", "--config", "plugin-inspector.config.json"]],
    ["..options.json", '{"version":1,}', ["report", "--config", "..options.json"]],
  ];
  for (const [file, contents, args] of cases) {
    const rootDir = await createCliPluginRoot(t, "plugin-inspector-cli-bad-json-");
    await writeFile(path.join(rootDir, file), contents, "utf8");
    await assert.rejects(
      execFileAsync(process.execPath, [path.resolve("src/cli.js"), ...args], { cwd: rootDir }),
      (error) => error.code === 1 && error.stderr.startsWith(`${file}: `) && /JSON/.test(error.stderr),
    );
  }
});

test("init command rejects an unknown --package-manager before writing", async (t) => {
  for (const flags of [["--ci"], ["--ci", "--dry-run"], ["--workflow", "ci/inspect.yml"], ["--ci", "--scripts"]]) {
    const rootDir = await createTempDir(t, "plugin-inspector-cli-init-bad-pm-");
    await writeFile(path.join(rootDir, "package.json"), "{}\n");
    await assert.rejects(
      execFileAsync(process.execPath, [path.resolve("src/cli.js"), "init", "--plugin-root", rootDir,
        "--package-manager", "pnmp", ...flags]),
      (error) => error.code === 1 && /--package-manager must be npm, pnpm, yarn, or bun/.test(error.stderr),
    );
    assert.deepEqual(await readdir(rootDir), ["package.json"]);
    assert.equal(await readFile(path.join(rootDir, "package.json"), "utf8"), "{}\n");
  }
});

test("init command --workflow protects an existing destination before writing config", async (t) => {
  const rootDir = await createCliPluginRoot(t, "plugin-inspector-cli-init-existing-workflow-");
  const workflow = path.join(rootDir, "ci", "inspect.yml");
  await mkdir(path.dirname(workflow), { recursive: true });
  await writeFile(workflow, "existing workflow\n");
  await assert.rejects(
    execFileAsync(process.execPath, [path.resolve("src/cli.js"), "init", "--plugin-root", rootDir,
      "--config", "new-config.json", "--workflow", "ci/inspect.yml"]),
    (error) => error.code === 1 && /already exists; pass --force/.test(error.stderr),
  );
  assert.equal(await readFile(workflow, "utf8"), "existing workflow\n");
  assert.equal(existsSync(path.join(rootDir, "new-config.json")), false);
});

test("init command detects plugin package managers", async (t) => {
  const rootDir = await createCliPluginRoot(t, "plugin-inspector-cli-init-pm-");
  const cliPath = path.resolve("src/cli.js");
  await writeFile(path.join(rootDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");

  await execFileAsync(process.execPath, [cliPath, "init", "--plugin-root", rootDir, "--ci", "--force"]);
  const workflow = await readFile(path.join(rootDir, ".github", "workflows", "plugin-inspector.yml"), "utf8");

  assert.match(workflow, /package-manager-cache: false/);
  assert.match(workflow, /corepack enable/);
  assert.match(workflow, /pnpm install --frozen-lockfile/);
  assert.match(workflow, /pnpm dlx @openclaw\/plugin-inspector ci --no-openclaw --runtime --mock-sdk --allow-execute/);
});

test("init command can add package scripts", async (t) => {
  const rootDir = await createCliPluginRoot(t, "plugin-inspector-cli-init-scripts-");
  const cliPath = path.resolve("src/cli.js");

  await execFileAsync(process.execPath, [cliPath, "init", "--plugin-root", rootDir, "--scripts", "--force"]);
  const packageJson = JSON.parse(await readFile(path.join(rootDir, "package.json"), "utf8"));

  assert.equal(packageJson.scripts["plugin:check"], "plugin-inspector inspect --no-openclaw");
  assert.equal(packageJson.scripts["plugin:ci"], "plugin-inspector ci --no-openclaw --runtime --mock-sdk --allow-execute");
});

test("init command can preview generated files", async (t) => {
  const rootDir = await createCliPluginRoot(t, "plugin-inspector-cli-init-dry-run-");
  const cliPath = path.resolve("src/cli.js");
  const beforeConfig = await readFile(path.join(rootDir, "plugin-inspector.config.json"), "utf8");
  const beforePackageJson = await readFile(path.join(rootDir, "package.json"), "utf8");

  const { stdout } = await execFileAsync(process.execPath, [
    cliPath,
    "init",
    "--plugin-root",
    rootDir,
    "--ci",
    "--scripts",
    "--dry-run",
  ]);

  assert.match(stdout, /^would write plugin-inspector\.config\.json$/m);
  assert.match(stdout, /^would write \.github\/workflows\/plugin-inspector\.yml$/m);
  assert.match(stdout, /^would write package\.json$/m);
  assert.equal(await readFile(path.join(rootDir, "plugin-inspector.config.json"), "utf8"), beforeConfig);
  assert.equal(await readFile(path.join(rootDir, "package.json"), "utf8"), beforePackageJson);
  await assert.rejects(readFile(path.join(rootDir, ".github", "workflows", "plugin-inspector.yml"), "utf8"), {
    code: "ENOENT",
  });
});

test("init and config --config read BOM-prefixed plugin JSON like config does", async (t) => {
  const rootDir = await createCliPluginRoot(t, "plugin-inspector-cli-bom-");
  const cliPath = path.resolve("src/cli.js");
  for (const file of ["package.json", "openclaw.plugin.json", "plugin-inspector.config.json"]) {
    const filePath = path.join(rootDir, file);
    await writeFile(filePath, `\uFEFF${await readFile(filePath, "utf8")}`, "utf8");
  }

  const { stdout: initStdout } = await execFileAsync(process.execPath, [
    cliPath,
    "init",
    "--plugin-root",
    rootDir,
    "--scripts",
    "--dry-run",
  ]);
  const { stdout: configStdout } = await execFileAsync(process.execPath, [
    cliPath,
    "config",
    "--plugin-root",
    rootDir,
    "--config",
    path.join(rootDir, "plugin-inspector.config.json"),
  ]);

  assert.match(initStdout, /^would write plugin-inspector\.config\.json$/m);
  assert.match(initStdout, /^would write package\.json$/m);
  assert.match(configStdout, /Plugin: weather/);
  const { stdout } = await execFileAsync(process.execPath, [
    cliPath, "check", "--no-openclaw", "--json",
  ], { cwd: rootDir });
  assert.doesNotMatch(stdout, /invalid JSON|invalidManifest|Package metadata could not be parsed/);
});

test("init command can print a JSON summary", async (t) => {
  const rootDir = await createCliPluginRoot(t, "plugin-inspector-cli-init-json-");
  const cliPath = path.resolve("src/cli.js");

  const { stdout } = await execFileAsync(process.execPath, [
    cliPath,
    "init",
    "--plugin-root",
    rootDir,
    "--ci",
    "--scripts",
    "--dry-run",
    "--json",
  ]);
  const summary = JSON.parse(stdout);

  assert.equal(summary.dryRun, true);
  assert.equal(summary.packageManager, "npm");
  assert.equal(summary.pluginRoot, rootDir);
  assert.deepEqual(summary.files, [
    "plugin-inspector.config.json",
    ".github/workflows/plugin-inspector.yml",
    "package.json",
  ]);
});

test("batch command scans plugin roots and writes aggregate impact reports", async (t) => {
  const corpusDir = await createTempDir(t, "plugin-inspector-cli-batch-corpus-");
  const goodRoot = await createCliPluginRoot(t, "plugin-inspector-cli-batch-good-");
  const brokenRoot = await createCliPluginRoot(t, "plugin-inspector-cli-batch-broken-");
  await mkdir(path.join(corpusDir, "plugins"), { recursive: true });
  await copyPluginRoot(goodRoot, path.join(corpusDir, "plugins", "good-plugin"));
  await copyPluginRoot(brokenRoot, path.join(corpusDir, "plugins", "broken-plugin"));
  await writeFile(
    path.join(corpusDir, "plugins", "broken-plugin", "plugin-inspector.config.json"),
    `${JSON.stringify(
      {
        version: 1,
        plugin: {
          id: "broken-plugin",
          priority: "high",
          sourceRoot: "src",
          expect: { registrations: ["registerMissingTool"] },
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  const cliPath = path.resolve("src/cli.js");

  const { stdout } = await execFileAsync(process.execPath, [
    cliPath,
    "batch",
    corpusDir,
    "--out",
    "batch-reports",
    "--no-openclaw",
    "--json",
  ]);
  const jsonPath = path.join(corpusDir, "batch-reports", "plugin-inspector-batch-report.json");
  const markdownPath = path.join(corpusDir, "batch-reports", "plugin-inspector-batch-report.md");
  const stdoutReport = JSON.parse(stdout);
  const artifactReport = JSON.parse(await readFile(jsonPath, "utf8"));
  const markdown = await readFile(markdownPath, "utf8");

  assert.equal(stdoutReport.summary.pluginCount, 2);
  assert.equal(artifactReport.summary.pluginCount, 2);
  assert.equal(artifactReport.summary.pluginsWithErrors, 1);
  const missingSeam = artifactReport.findingFrequency.find(
    (finding) => finding.code === "missing-expected-seam",
  );
  assert.equal(missingSeam.plugins, 1);
  assert.deepEqual(
    artifactReport.plugins.map((plugin) => plugin.packageName).sort(),
    ["@example/openclaw-weather", "@example/openclaw-weather"],
  );
  assert.match(markdown, /# Plugin Inspector Batch Report/);
  assert.match(markdown, /missing-expected-seam/);
  await assert.rejects(
    () =>
      execFileAsync(process.execPath, [
        cliPath,
        "batch",
        "--out",
        "check-reports",
        "--no-openclaw",
        "--check",
        corpusDir,
      ]),
    (error) => {
      assert.match(error.stderr, /plugin-inspector batch found 1 plugin\(s\) with errors/);
      return true;
    },
  );
});

test("batch command applies author-facing filtering to aggregate summaries", async (t) => {
  const corpusDir = await createTempDir(t, "plugin-inspector-cli-batch-author-facing-");
  const pluginRoot = await createCliPluginRoot(t, "plugin-inspector-cli-batch-author-plugin-");
  await mkdir(path.join(corpusDir, "plugins"), { recursive: true });
  await copyPluginRoot(pluginRoot, path.join(corpusDir, "plugins", "weather"));
  await writeFile(
    path.join(corpusDir, "plugins", "weather", "openclaw.plugin.json"),
    `${JSON.stringify({ id: "weather", name: "Weather", version: "1.0.0" }, null, 2)}\n`,
    "utf8",
  );
  const cliPath = path.resolve("src/cli.js");

  const { stdout } = await execFileAsync(process.execPath, [
    cliPath,
    "batch",
    corpusDir,
    "--out",
    "batch-reports",
    "--no-openclaw",
    "--author-facing",
    "--json",
  ]);
  const stdoutReport = JSON.parse(stdout);

  assert.equal(stdoutReport.findingFrequency.some((finding) => finding.code === "runtime-tool-capture"), false);
  assert.ok(stdoutReport.findingFrequency.some((finding) => finding.code === "legacy-root-sdk-import"));
  assert.ok(
    stdoutReport.plugins.every((plugin) =>
      plugin.findings.every((finding) => finding.authorRemediation?.docsUrl),
    ),
  );
});

async function createCliPluginRoot(t, prefix) {
  const rootDir = await createWeatherPlugin(t, prefix);
  await writeFile(
    path.join(rootDir, "plugin-inspector.config.json"),
    `${JSON.stringify({ version: 1, plugin: { id: "weather", priority: "high", sourceRoot: "src" } }, null, 2)}\n`,
    "utf8",
  );
  return rootDir;
}

async function copyPluginRoot(sourceDir, targetDir) {
  await mkdir(path.join(targetDir, "src"), { recursive: true });
  for (const file of ["package.json", "openclaw.plugin.json", "plugin-inspector.config.json"]) {
    await writeFile(path.join(targetDir, file), await readFile(path.join(sourceDir, file), "utf8"), "utf8");
  }
  await writeFile(
    path.join(targetDir, "src", "index.js"),
    await readFile(path.join(sourceDir, "src", "index.js"), "utf8"),
    "utf8",
  );
}

async function createFixtureSetRoot(t, prefix) {
  const rootDir = await createTempDir(t, prefix);
  const fixtureDir = path.join(rootDir, "fixture");
  await mkdir(path.join(fixtureDir, "src"), { recursive: true });
  await writeFile(
    path.join(rootDir, "plugin-inspector.config.json"),
    `${JSON.stringify(
      {
        version: 1,
        submoduleRoot: ".",
        fixtures: [
          {
            id: "fixture",
            path: "fixture",
            priority: "high",
            seams: ["native-tool"],
            expect: { registrations: ["definePluginEntry", "registerTool"] },
          },
        ],
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  await writeFile(
    path.join(fixtureDir, "package.json"),
    `${JSON.stringify(
      {
        name: "@example/openclaw-weather",
        version: "1.0.0",
        type: "module",
        openclaw: {
          extensions: ["src/index.js"],
          compat: { pluginApi: "^1.0.0" },
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  await writeFile(
    path.join(fixtureDir, "openclaw.plugin.json"),
    `${JSON.stringify({ id: "weather", name: "Weather", version: "1.0.0" }, null, 2)}\n`,
    "utf8",
  );
  await writeFile(
    path.join(fixtureDir, "src", "index.js"),
    'import { definePluginEntry } from "openclaw/plugin-sdk";\nexport default definePluginEntry((api) => api.registerTool({ name: "weather" }));\n',
    "utf8",
  );
  return rootDir;
}

async function createTargetOpenClaw(rootDir) {
  const openclawPath = path.join(rootDir, "target-openclaw");
  await mkdir(path.join(openclawPath, "src/plugins/compat"), { recursive: true });
  await writeFile(
    path.join(openclawPath, "src/plugins/compat/registry.ts"),
    'export const records = [{ code: "legacy-root-sdk-import", status: "deprecated" }];\n',
    "utf8",
  );
  return openclawPath;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
