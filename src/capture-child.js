import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const runnerPath = fileURLToPath(new URL("./mock-sdk-capture-runner.js", import.meta.url));

export function captureRunnerArgs(payload) {
  return [
    "--no-warnings",
    ...(payload.mockSdk === false ? [] : ["--preserve-symlinks"]),
    runnerPath,
    JSON.stringify(payload),
  ];
}

export function captureTempDir(env, platform = process.platform) {
  if (platform !== "win32") return env.TMPDIR || env.TMP || env.TEMP || "/tmp";
  const keys = Object.keys(env).sort();
  function read(name) {
    const key = keys.find((key) => key.toUpperCase() === name);
    return key && env[key];
  }
  return read("TEMP") || read("TMP") || `${read("SYSTEMROOT") || read("WINDIR")}\\temp`;
}

export async function withMockSdkWorkspace(cwd, env, run) {
  const tempDir = captureTempDir(env);
  let workspace;
  try {
    workspace = await mkdtemp(path.resolve(cwd, tempDir, "plugin-inspector-mock-sdk-"));
  } catch (error) {
    return run({ mockSdkSetupError: error.message });
  }
  try {
    return await run({ mockSdkWorkspace: workspace });
  } finally {
    await rm(workspace, { force: true, recursive: true });
  }
}
