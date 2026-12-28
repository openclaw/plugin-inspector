import { existsSync } from "node:fs";
import path from "node:path";
import { readOptionalJsonFile as readJsonIfExists, readJsonFile } from "./json-file.js";
import { resolveJailedPluginPath } from "./path-utils.js";

const npmPackagePayloadDir = ".crabpot-package";
export const defaultPluginRootConfigFiles = ["plugin-inspector.config.json", ".plugin-inspector.json"];
export const packageJsonConfigKeys = ["pluginInspector", "plugin-inspector"];
const pluginRootConfig = Symbol("pluginRootConfig");
const fixtureIdPattern = /^[a-z0-9][a-z0-9-]*$/;
const openclawPluginIdPattern = /^(?:@[^/\\]+\/|(?!@))(?!\.{1,2}$)[^/\\]+$/u;

export function isPluginRootConfig(config) {
  return config[pluginRootConfig] === true;
}

export async function loadInspectorConfig(configPath, options = {}) {
  if (!configPath) {
    throw new Error("--config is required");
  }
  const resolvedPath = path.resolve(options.cwd ?? process.cwd(), configPath);
  const config = await readJsonFile(resolvedPath);
  const rootDir = path.resolve(options.cwd ?? process.cwd(), options.rootDir ?? path.dirname(resolvedPath));
  const normalizedConfig = await normalizeInspectorConfig(config, { rootDir });
  validateInspectorConfig(normalizedConfig);
  return {
    ...normalizedConfig,
    rootDir,
    configPath: resolvedPath,
  };
}

export async function loadPluginRootConfig(configPath = null, options = {}) {
  const rootDir = path.resolve(options.cwd ?? process.cwd());
  const resolvedPath = configPath ? path.resolve(rootDir, configPath) : findPluginRootConfigPath(rootDir);
  const packageJsonPath = path.join(rootDir, "package.json");
  const packageJson = await readJsonIfExists(packageJsonPath);
  const packageConfig = packageJsonConfig(packageJson);

  if (!resolvedPath && !packageJson && !existsSync(path.join(rootDir, "openclaw.plugin.json"))) {
    throw new Error("run from a plugin root with package.json/openclaw.plugin.json, or pass --config");
  }

  const config = resolvedPath
    ? await readJsonFile(resolvedPath)
    : (packageConfig.config ?? { version: 1 });
  const normalizedConfig = await normalizePluginRootConfig(config, { rootDir });
  validateInspectorConfig(normalizedConfig);
  return {
    ...normalizedConfig,
    rootDir,
    configPath: resolvedPath ?? packageConfig.configPath,
  };
}

export function validateInspectorConfig(config) {
  const errors = [];

  if (config.version !== 1) {
    errors.push("config.version must be 1");
  }

  if (!config.submoduleRoot || typeof config.submoduleRoot !== "string") {
    errors.push("config.submoduleRoot must be set");
  }

  if (!Array.isArray(config.fixtures) || config.fixtures.length === 0) {
    errors.push("config.fixtures must be a non-empty array");
  }

  if (config.capture !== undefined) {
    if (!config.capture || typeof config.capture !== "object" || Array.isArray(config.capture)) {
      errors.push("config.capture must be an object when present");
    } else {
      if (config.capture.runtime !== undefined && typeof config.capture.runtime !== "boolean") {
        errors.push("config.capture.runtime must be a boolean when present");
      }
      if (config.capture.mockSdk !== undefined && typeof config.capture.mockSdk !== "boolean") {
        errors.push("config.capture.mockSdk must be a boolean when present");
      }
    }
  }

  const ids = new Set();
  const paths = new Set();
  for (const fixture of config.fixtures ?? []) {
    if (!fixtureIdPattern.test(fixture.id ?? "")) {
      errors.push(`invalid fixture id: ${fixture.id}`);
    }
    if (ids.has(fixture.id)) {
      errors.push(`duplicate fixture id: ${fixture.id}`);
    }
    ids.add(fixture.id);

    if (typeof fixture.path !== "string" || fixture.path.length === 0) {
      errors.push(`${fixture.id}: path must be set`);
    }
    if (paths.has(fixture.path)) {
      errors.push(`duplicate fixture path: ${fixture.path}`);
    }
    paths.add(fixture.path);

    const hasRepo = typeof fixture.repo === "string";
    const hasPackage = fixture.package && typeof fixture.package === "object";
    if (hasRepo === hasPackage) {
      errors.push(`${fixture.id}: fixture must declare exactly one of repo or package`);
    }
    if (!["high", "medium", "low"].includes(fixture.priority)) {
      errors.push(`${fixture.id}: priority must be high, medium, or low`);
    }
    if (!Array.isArray(fixture.seams) || fixture.seams.length === 0) {
      errors.push(`${fixture.id}: seams must be non-empty`);
    }
    for (const key of ["hooks", "registrations", "manifestContracts"]) {
      const values = fixture.expect?.[key];
      if (values !== undefined && (!Array.isArray(values) || values.length === 0)) {
        errors.push(`${fixture.id}: expect.${key} must be a non-empty array when present`);
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(errors.join("\n"));
  }
}

export function fixtureCheckoutPath(config, fixture) {
  return path.resolve(config.rootDir ?? process.cwd(), fixture.path);
}

export function fixtureSourceRoot(config, fixture) {
  const checkoutPath = fixtureCheckoutPath(config, fixture);
  if (fixture.subdir) {
    if (!isPluginRootConfig(config)) {
      return path.join(checkoutPath, fixture.subdir);
    }
    const jailed = resolveJailedPluginPath(checkoutPath, fixture.subdir);
    if (!jailed) {
      throw new Error(
        `sourceRoot ${JSON.stringify(fixture.subdir)} is outside the plugin root; refuse to scan a replacement tree`,
      );
    }
    return jailed;
  }
  if (fixture.package) {
    return path.join(checkoutPath, npmPackagePayloadDir);
  }
  return checkoutPath;
}

export async function normalizePluginRootConfig(config, options = {}) {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const plugin = config.plugin ?? {};
  const packageJson = await readJsonIfExists(path.join(rootDir, "package.json"));
  const pluginManifest = await readJsonIfExists(path.join(rootDir, "openclaw.plugin.json"));
  const sourceRoot = plugin.sourceRoot ?? config.sourceRoot ?? ".";
  const fixture = {
    id: pluginFixtureId(plugin.id ?? pluginManifest?.id) ?? packageId(packageJson?.name) ?? "plugin",
    name: plugin.name ?? pluginManifest?.name ?? packageJson?.name ?? "Plugin",
    path: ".",
    repo: "local",
    priority: plugin.priority ?? config.priority ?? "high",
    seams: plugin.seams ?? config.seams ?? inferPluginSeams(pluginManifest, packageJson),
    why: plugin.why ?? config.why ?? "local OpenClaw plugin root",
    expect: plugin.expect ?? config.expect,
  };

  if (sourceRoot !== ".") {
    fixture.subdir = sourceRoot;
  }

  return {
    [pluginRootConfig]: true,
    version: 1,
    submoduleRoot: ".",
    capture: config.capture,
    openclaw: config.openclaw,
    fixtures: [fixture],
  };
}

export async function normalizeInspectorConfig(config, options = {}) {
  if (Array.isArray(config.fixtures)) {
    return config;
  }
  return normalizePluginRootConfig(config, options);
}

function findPluginRootConfigPath(rootDir) {
  return defaultPluginRootConfigFiles.map((file) => path.join(rootDir, file)).find(existsSync) ?? null;
}

function packageJsonConfig(packageJson) {
  if (!packageJson) {
    return { config: null, configPath: null };
  }
  for (const key of packageJsonConfigKeys) {
    if (packageJson[key] === undefined) {
      continue;
    }
    if (!packageJson[key] || typeof packageJson[key] !== "object" || Array.isArray(packageJson[key])) {
      throw new Error(`package.json ${key} must be an object`);
    }
    return {
      config: packageJson[key],
      configPath: `package.json#${key}`,
    };
  }
  return { config: null, configPath: null };
}

export function pluginFixtureId(pluginId) {
  if (typeof pluginId !== "string" || fixtureIdPattern.test(pluginId) || !openclawPluginIdPattern.test(pluginId.trim())) {
    return pluginId;
  }
  return trimHyphenEdges(collapsePackageIdSeparators(pluginId)).toLowerCase() || null;
}

export function packageId(packageName) {
  if (!packageName) {
    return null;
  }
  const packageBase = packageName
    .split("/")
    .pop()
    .replace(/^openclaw-/, "");
  return trimHyphenEdges(collapsePackageIdSeparators(packageBase)).toLowerCase() || null;
}

function collapsePackageIdSeparators(value) {
  let result = "";
  let previousWasHyphen = false;
  for (const char of value) {
    if (isAsciiAlphaNumeric(char)) {
      result += char;
      previousWasHyphen = false;
    } else if (!previousWasHyphen) {
      result += "-";
      previousWasHyphen = true;
    }
  }
  return result;
}

function isAsciiAlphaNumeric(char) {
  const code = char.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function trimHyphenEdges(value) {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "-") {
    start += 1;
  }
  while (end > start && value[end - 1] === "-") {
    end -= 1;
  }
  return value.slice(start, end);
}

export function inferPluginSeams(pluginManifest, packageJson) {
  const contracts = Object.keys(pluginManifest?.contracts ?? {});
  if (contracts.includes("tools")) {
    return ["dynamic-tool"];
  }
  if (packageJson?.openclaw?.extensions || packageJson?.openclaw?.runtimeExtensions) {
    return ["plugin-runtime"];
  }
  return ["plugin-metadata"];
}
