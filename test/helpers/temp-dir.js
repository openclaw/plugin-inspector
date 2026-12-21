import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export async function createTempDir(t, prefix) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

export async function isolatedTempEnv(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "plugin-inspector-scratch-"));
  t.after(async () => {
    const scratch = (await readdir(dir)).filter((name) => name.startsWith("plugin-inspector-"));
    await rm(dir, { recursive: true, force: true });
    assert.deepEqual(scratch, []);
  });
  return { TMPDIR: dir, TMP: dir, TEMP: dir };
}
