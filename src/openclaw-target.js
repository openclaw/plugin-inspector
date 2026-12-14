import { listDeclarationFiles } from "./declaration-files.js";
import { dedupeBy, unique } from "./collections.js";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { resolveJailedPluginPath } from "./path-utils.js";
import { readCompatRegistryRecords } from "./compat-registry.js";
import { retirementRecordsForPackedTarget } from "./registry-deprecations.js";
import sdkRetirements from "./sdk-retirements.json" with { type: "json" };
import { readText } from "./read-text.js";

export const defaultOpenClawCheckoutPaths = ["./openclaw", "../openclaw"];

export async function readOpenClawTargetSurface(options = {}) {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const configuredPath = options.configuredPath;

  if (configuredPath === false) {
    return emptyTargetSurface({ configuredPath: null, status: "disabled" });
  }

  const requestedPaths = openClawTargetPathCandidates(options.manifest, configuredPath, { rootDir });
  const rejectedCheckoutPath = rejectedPluginCheckoutPath(options.manifest, configuredPath, { rootDir });
  if (rejectedCheckoutPath) {
    return emptyTargetSurface({
      configuredPath: rejectedCheckoutPath,
      searchedPaths: [rejectedCheckoutPath],
      status: "rejected",
      message: rejectedPluginCheckoutMessage(rejectedCheckoutPath),
    });
  }
  if (requestedPaths.length === 0) {
    return emptyTargetSurface({ configuredPath: null, status: "not-configured" });
  }

  const match = findTargetCheckout(rootDir, requestedPaths);
  if (!match) {
    return emptyTargetSurface({
      configuredPath: requestedPaths[0],
      searchedPaths: requestedPaths,
      status: "missing",
    });
  }

  if (match.kind === "package") {
    return readPackedOpenClawTargetSurface({ rootDir, requestedPaths, ...match });
  }

  const { requestedPath, resolvedPath, registryPath: registryEntryPath } = match;
  const hookTypesPath = path.join(resolvedPath, "src/plugins/hook-types.ts");
  const apiBuilderPath = path.join(resolvedPath, "src/plugins/api-builder.ts");
  const capturedRegistrationPath = path.join(resolvedPath, "src/plugins/captured-registration.ts");
  const currentManifestTypesPath = path.join(resolvedPath, "src/plugins/manifest-types.ts");
  const legacyManifestTypesPath = path.join(resolvedPath, "src/plugins/manifest.ts");
  const manifestContractKeysPath = path.join(resolvedPath, "src/plugins/manifest-contract-keys.ts");
  const pluginSdkEntrypointsPath = path.join(resolvedPath, "src/plugin-sdk/entrypoints.ts");
  const privateLocalSdkSubpathsPath = path.join(
    resolvedPath,
    "scripts/lib/plugin-sdk-private-local-only-subpaths.json",
  );
  const packagePath = path.join(resolvedPath, "package.json");

  const registryEntrySource = await readFile(registryEntryPath, "utf8");
  const registryPath = importsCompatRecords(registryEntrySource)
    ? path.join(path.dirname(registryEntryPath), "registry-records.ts")
    : registryEntryPath;
  const compatRecordEntries = await readCompatRegistryRecords(registryPath);
  const compatRecordTests = Object.fromEntries(
    compatRecordEntries.map((record) => [record.code, record.tests]),
  );
  const compatRecordMissingTests = Object.fromEntries(
    compatRecordEntries.map((record) => [
      record.code,
      record.tests.filter((testPath) => !existsSync(path.join(resolvedPath, testPath))),
    ]),
  );
  const hookTypesSource = existsSync(hookTypesPath) ? await readFile(hookTypesPath, "utf8") : "";
  const hookNames = await parseCheckoutHookNames(hookTypesSource, hookTypesPath);
  const apiBuilderSource = existsSync(apiBuilderPath) ? await readFile(apiBuilderPath, "utf8") : "";
  const apiRegistrars = apiBuilderSource ? parseApiRegistrars(apiBuilderSource) : [];
  const currentManifestTypesSource = existsSync(currentManifestTypesPath)
    ? await readFile(currentManifestTypesPath, "utf8")
    : "";
  const legacyManifestTypesSource = existsSync(legacyManifestTypesPath)
    ? await readFile(legacyManifestTypesPath, "utf8")
    : "";
  const manifestContractKeysSource = existsSync(manifestContractKeysPath)
    ? await readFile(manifestContractKeysPath, "utf8")
    : "";
  const currentManifestFields = parseTypeFields(currentManifestTypesSource, "PluginManifest");
  const legacyManifestFields = parseTypeFields(legacyManifestTypesSource, "PluginManifest");
  const currentManifestContractFields = parseManifestContractFields(
    currentManifestTypesSource,
    manifestContractKeysSource,
  );
  const legacyManifestContractFields = parseManifestContractFields(
    legacyManifestTypesSource,
    manifestContractKeysSource,
  );
  const useCurrentManifestTypes = currentManifestFields.length > 0;
  const manifestTypesPath = useCurrentManifestTypes ? currentManifestTypesPath : legacyManifestTypesPath;
  const manifestFields = useCurrentManifestTypes ? currentManifestFields : legacyManifestFields;
  const manifestContractFields =
    currentManifestContractFields.length > 0 ? currentManifestContractFields : legacyManifestContractFields;
  const capturedRegistrars = existsSync(capturedRegistrationPath)
    ? parseCapturedRegistrars(await readFile(capturedRegistrationPath, "utf8"))
    : [];
  const sdkExports = existsSync(packagePath)
    ? parsePluginSdkExports(JSON.parse(await readFile(packagePath, "utf8")))
    : [];
  const privateLocalSdkExports = existsSync(privateLocalSdkSubpathsPath)
    ? parsePluginSdkSubpathSpecifiers(
        JSON.parse(await readFile(privateLocalSdkSubpathsPath, "utf8")),
      )
    : [];
  const pluginSdkEntrypointsSource = existsSync(pluginSdkEntrypointsPath)
    ? await readFile(pluginSdkEntrypointsPath, "utf8")
    : "";
  const reservedSdkExports = pluginSdkEntrypointsSource
    ? parsePluginSdkEntrypointSpecifiers(pluginSdkEntrypointsSource, "reservedBundledPluginSdkEntrypoints")
    : [];
  const bundledPluginIds = await readBundledPluginIds(resolvedPath);
  const reservedSdkExportOwners = Object.fromEntries(
    reservedSdkExports.map((specifier) => [specifier, resolveBundledSdkOwner(specifier, bundledPluginIds)]),
  );
  const supportedFacadeSdkExports = pluginSdkEntrypointsSource
    ? parsePluginSdkEntrypointSpecifiers(pluginSdkEntrypointsSource, "supportedBundledFacadeSdkEntrypoints")
    : [];
  const publicPluginOwnedSdkExports = pluginSdkEntrypointsSource
    ? parsePluginSdkEntrypointSpecifiers(pluginSdkEntrypointsSource, "publicPluginOwnedSdkEntrypoints")
    : [];

  return {
    configuredPath: requestedPath,
    checkoutPath: relativePath(rootDir, resolvedPath) || ".",
    searchedPaths: requestedPaths,
    status: "ok",
    compatRegistryPath: relativePath(rootDir, registryPath),
    compatRecordCount: compatRecordEntries.length,
    compatRecords: compatRecordEntries.map((record) => record.code).sort(),
    compatRecordStatuses: Object.fromEntries(compatRecordEntries.map((record) => [record.code, record.status])),
    compatDeprecations: compatRecordEntries.filter((record) => record.status === "deprecated"),
    compatRecordTests,
    compatRecordMissingTests,
    hookTypesPath: existsSync(hookTypesPath) ? relativePath(rootDir, hookTypesPath) : null,
    hookNameCount: hookNames.length,
    hookNames,
    apiBuilderPath: existsSync(apiBuilderPath) ? relativePath(rootDir, apiBuilderPath) : null,
    apiRegistrarCount: apiRegistrars.length,
    apiRegistrars,
    capturedRegistrationPath: existsSync(capturedRegistrationPath) ? relativePath(rootDir, capturedRegistrationPath) : null,
    capturedRegistrarCount: capturedRegistrars.length,
    capturedRegistrars,
    packagePath: existsSync(packagePath) ? relativePath(rootDir, packagePath) : null,
    sdkExportCount: sdkExports.length,
    sdkExports,
    privateLocalSdkExportCount: privateLocalSdkExports.length,
    privateLocalSdkExports,
    pluginSdkEntrypointsPath: existsSync(pluginSdkEntrypointsPath)
      ? relativePath(rootDir, pluginSdkEntrypointsPath)
      : null,
    reservedSdkExportCount: reservedSdkExports.length,
    reservedSdkExports,
    reservedSdkExportOwners,
    supportedFacadeSdkExports,
    publicPluginOwnedSdkExports,
    manifestTypesPath: existsSync(manifestTypesPath) ? relativePath(rootDir, manifestTypesPath) : null,
    manifestFieldCount: manifestFields.length,
    manifestFields,
    manifestContractFieldCount: manifestContractFields.length,
    manifestContractFields,
  };
}

export function openClawTargetPathCandidates(manifest, configuredPath, options = {}) {
  if (typeof configuredPath === "string") {
    return [configuredPath];
  }
  const pluginPath = manifest?.openclaw?.defaultCheckoutPath;
  if (rejectedPluginCheckoutPath(manifest, configuredPath, options)) {
    return [];
  }
  return unique([pluginPath, ...defaultOpenClawCheckoutPaths].filter(Boolean));
}

function rejectedPluginCheckoutPath(manifest, configuredPath, options = {}) {
  if (typeof configuredPath === "string" || configuredPath === false) {
    return null;
  }
  const pluginPath = manifest?.openclaw?.defaultCheckoutPath;
  if (typeof pluginPath !== "string" || !options.rootDir) {
    return null;
  }
  return resolveJailedPluginPath(options.rootDir, pluginPath) ? null : pluginPath;
}

function importsCompatRecords(source) {
  // Keep quoted text atomic and discard comments before recognizing the fixed delegation.
  const tokens = (source.match(/\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|[$A-Z_a-z][$\w]*|[^\s]/g) ?? [])
    .filter((token) => !token.startsWith("//") && !token.startsWith("/*"));
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index] !== "import" || tokens[index + 1] !== "{") continue;
    const end = tokens.indexOf("}", index + 2);
    if (end === -1 || tokens[end + 1] !== "from") continue;
    if (!['"./registry-records.js"', "'./registry-records.js'"].includes(tokens[end + 2])) continue;
    const bindings = tokens.slice(index + 2, end).join(" ").split(",");
    if (bindings.some((binding) => /^PLUGIN_COMPAT_RECORDS(?:\s+as\s+[$A-Z_a-z][$\w]*)?$/.test(binding.trim()))) {
      return true;
    }
  }
  return false;
}

export function parseCompatRecordEntries(source) {
  const entries = [];
  let cursor = 0;
  while (cursor < source.length) {
    const codeProperty = readStringProperty(source, "code", cursor);
    if (!codeProperty) {
      break;
    }

    const statusProperty = readStringProperty(source, "status", codeProperty.end);
    if (statusProperty) {
      const nextCodeProperty = readStringProperty(source, "code", statusProperty.end);
      const recordEnd = nextCodeProperty?.propertyIndex ?? source.length;
      entries.push({
        code: codeProperty.value,
        status: statusProperty.value,
        tests: readStringArrayProperty(source, "tests", statusProperty.end, recordEnd),
      });
      cursor = recordEnd;
    } else {
      cursor = codeProperty.end;
    }
  }
  return dedupeBy(entries, (entry) => entry.code).sort((left, right) => left.code.localeCompare(right.code));
}

function readStringProperty(source, property, fromIndex) {
  const propertyIndex = findProperty(source, property, fromIndex);
  if (propertyIndex === -1) {
    return null;
  }
  const colonIndex = source.indexOf(":", propertyIndex + property.length);
  if (colonIndex === -1) {
    return null;
  }
  let quoteIndex = colonIndex + 1;
  while (quoteIndex < source.length && isWhitespace(source[quoteIndex])) {
    quoteIndex += 1;
  }
  if (!isQuote(source[quoteIndex])) {
    return null;
  }
  const value = readQuotedValue(source, quoteIndex);
  return value ? { ...value, propertyIndex } : null;
}

function readStringArrayProperty(source, property, fromIndex, toIndex) {
  const propertyIndex = findProperty(source, property, fromIndex);
  if (propertyIndex === -1 || propertyIndex >= toIndex) return [];
  const colonIndex = source.indexOf(":", propertyIndex + property.length);
  const openIndex = source.indexOf("[", colonIndex + 1);
  if (colonIndex === -1 || openIndex === -1 || openIndex >= toIndex) return [];
  const closeIndex = source.indexOf("]", openIndex + 1);
  if (closeIndex === -1 || closeIndex >= toIndex) return [];
  return unique(
    [...source.slice(openIndex + 1, closeIndex).matchAll(/["']([^"']+)["']/g)].map((match) => match[1]),
  ).sort();
}

function findProperty(source, property, fromIndex) {
  let index = source.indexOf(property, fromIndex);
  while (index !== -1) {
    const previous = index === 0 ? "" : source[index - 1];
    const next = source[index + property.length] ?? "";
    if (!isIdentifierChar(previous) && !isIdentifierChar(next)) {
      return index;
    }
    index = source.indexOf(property, index + property.length);
  }
  return -1;
}

function readQuotedValue(source, quoteIndex) {
  const quote = source[quoteIndex];
  let value = "";
  for (let index = quoteIndex + 1; index < source.length; index += 1) {
    const char = source[index];
    if (char === "\\") {
      value += source[index + 1] ?? "";
      index += 1;
    } else if (char === quote) {
      return { value, end: index + 1 };
    } else {
      value += char;
    }
  }
  return null;
}

function isQuote(char) {
  return char === '"' || char === "'" || char === "`";
}

function isIdentifierChar(char) {
  if (char === "_" || char === "$") {
    return true;
  }
  const code = char.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isWhitespace(char) {
  return char === " " || char === "\n" || char === "\r" || char === "\t";
}

export function parsePluginSdkExports(packageJson) {
  return Object.keys(packageJson.exports ?? {})
    .filter((specifier) => specifier === "./plugin-sdk" || specifier.startsWith("./plugin-sdk/"))
    .map((specifier) => `openclaw/${specifier.slice(2)}`)
    .sort();
}

export function parseExportedStringArray(source, exportName) {
  const match = source.match(new RegExp(`export\\s+const\\s+${exportName}\\s*=\\s*\\[([\\s\\S]*?)\\]\\s+as\\s+const`));
  return parseStringArrayMatch(match);
}

function parseConstStringArray(source, constName) {
  const match = source.match(new RegExp(`(?:export\\s+)?const\\s+${constName}\\s*=\\s*\\[([\\s\\S]*?)\\]\\s+as\\s+const`));
  return parseStringArrayMatch(match);
}

function parseStringArrayMatch(match) {
  if (!match) {
    return [];
  }

  const values = [];
  const source = match[1];
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === "/" && source[index + 1] === "/") {
      const lineEnd = source.indexOf("\n", index + 2);
      index = lineEnd === -1 ? source.length : lineEnd;
      continue;
    }
    if (source[index] === "/" && source[index + 1] === "*") {
      const commentEnd = source.indexOf("*/", index + 2);
      index = commentEnd === -1 ? source.length : commentEnd + 1;
      continue;
    }
    if (!isQuote(source[index])) {
      continue;
    }
    const parsed = readQuotedValue(source, index);
    if (!parsed) {
      break;
    }
    values.push(parsed.value);
    index = parsed.end - 1;
  }
  return unique(values).sort();
}

export function parseTypeFields(source, typeName) {
  const marker = `export type ${typeName} = {`;
  const start = source.indexOf(marker);
  if (start === -1) {
    return [];
  }
  const bodyStart = start + marker.length;
  const end = source.indexOf("\n};", bodyStart);
  if (end === -1) {
    return [];
  }
  const body = source.slice(bodyStart, end);
  return unique(
    [...body.matchAll(/^\s*([A-Za-z][A-Za-z0-9]*)\??:/gm)]
      .map((match) => match[1])
      .filter((field) => !field.startsWith("PluginManifest")),
  ).sort();
}

function parseManifestContractFields(manifestTypesSource, manifestContractKeysSource) {
  const inlineFields = parseTypeFields(manifestTypesSource, "PluginManifestContracts");
  if (inlineFields.length > 0) {
    return inlineFields;
  }

  if (!isMappedOverContractKeys(manifestTypesSource, "export type PluginManifestContracts =")) {
    return [];
  }
  return parseConstStringArray(manifestContractKeysSource, "PLUGIN_MANIFEST_CONTRACT_KEYS");
}

// The contract type as recent OpenClaw declares it:
// Partial<Record<(typeof PLUGIN_MANIFEST_CONTRACT_KEYS)[number], string[]>>.
function isMappedOverContractKeys(source, marker) {
  const start = source.indexOf(marker);
  const end = start === -1 ? -1 : source.indexOf(";", start + marker.length);
  const definition = end === -1 ? "" : source.slice(start + marker.length, end);
  return /\(\s*typeof\s+PLUGIN_MANIFEST_CONTRACT_KEYS\s*\)\s*\[\s*number\s*\]/.test(definition);
}

// A packed target ships the same declarations bundled into dist/*.d.ts chunks:
// the type without `export`, and the key tuple as `declare const ...: readonly [...]`,
// often in another chunk than the type.
function parsePackedManifestContractFields(contractDeclaration, declarations) {
  const inlineFields = parseObjectTypeFields(contractDeclaration.source, "PluginManifestContracts");
  if (inlineFields.length > 0) {
    return inlineFields;
  }

  if (!isMappedOverContractKeys(contractDeclaration.source, "type PluginManifestContracts =")) {
    return [];
  }
  for (const declaration of [contractDeclaration, ...declarations]) {
    const keys = parseDeclaredConstStringTuple(declaration.source, "PLUGIN_MANIFEST_CONTRACT_KEYS");
    if (keys.length > 0) {
      return keys;
    }
  }
  return [];
}

function parseDeclaredConstStringTuple(source, constName) {
  const match = source.match(
    new RegExp(`declare\\s+const\\s+${constName}\\s*:\\s*readonly\\s*\\[([\\s\\S]*?)\\]\\s*;`),
  );
  return parseStringArrayMatch(match);
}

function findTargetCheckout(rootDir, requestedPaths) {
  for (const requestedPath of requestedPaths) {
    const resolvedPath = path.resolve(rootDir, requestedPath);
    const registryPath = path.join(resolvedPath, "src/plugins/compat/registry.ts");
    if (existsSync(registryPath)) {
      return { kind: "checkout", requestedPath, resolvedPath, registryPath };
    }
    if (existsSync(path.join(resolvedPath, "package.json")) && existsSync(path.join(resolvedPath, "dist"))) {
      return { kind: "package", requestedPath, resolvedPath };
    }
  }
  return null;
}

async function readPackedOpenClawTargetSurface({ rootDir, requestedPaths, requestedPath, resolvedPath }) {
  const packagePath = path.join(resolvedPath, "package.json");
  const packageJson = JSON.parse(await readFile(packagePath, "utf8"));
  if (packageJson.name !== "openclaw") {
    return emptyTargetSurface({ configuredPath: requestedPath, searchedPaths: requestedPaths, status: "missing" });
  }

  const distPath = path.join(resolvedPath, "dist");
  const declarationFiles = await listDeclarationFiles(distPath);
  const declarations = [];
  for (const filePath of declarationFiles) {
    declarations.push({ filePath, source: await readText(filePath) });
  }
  const apiDeclaration = declarations
    .map((declaration) => ({
      ...declaration,
      values: parseObjectTypeFields(declaration.source, "OpenClawPluginApi", (value) => value.startsWith("register")),
    }))
    .sort((left, right) => right.values.length - left.values.length)[0];
  const hookDeclaration = declarations.find((declaration) => declaration.source.includes("type PluginHookName ="));
  const manifestDeclaration = declarations.find((declaration) => declaration.source.includes("type PluginManifest ="));
  const manifestContractDeclaration = declarations.find((declaration) => declaration.source.includes("type PluginManifestContracts ="));
  // Names matched out of a declaration file are slices that keep the whole
  // file alive (several MB) for as long as the surface is; copy them.
  const apiRegistrars = ownStrings(apiDeclaration?.values ?? []);
  const hookNames = ownStrings(hookDeclaration ? parseStringUnion(hookDeclaration.source, "PluginHookName") : []);
  const manifestFields = ownStrings(manifestDeclaration
    ? parseObjectTypeFields(manifestDeclaration.source, "PluginManifest")
    : []);
  const manifestContractFields = ownStrings(manifestContractDeclaration
    ? parsePackedManifestContractFields(manifestContractDeclaration, declarations)
    : []);
  const sdkExports = parsePluginSdkExports(packageJson);

  return {
    configuredPath: requestedPath,
    checkoutPath: relativePath(rootDir, resolvedPath) || ".",
    searchedPaths: requestedPaths,
    status: "ok",
    version: packageJson.version ?? null,
    compatRegistryPath: null,
    compatRecordCount: sdkRetirements.records.length,
    compatRecords: sdkRetirements.records.map((record) => record.code),
    compatRecordStatuses: Object.fromEntries(sdkRetirements.records.map((record) => [record.code, record.status])),
    compatDeprecations: await retirementRecordsForPackedTarget(sdkRetirements.records, {
      declarations,
      packageJson,
      packageRoot: resolvedPath,
    }),
    compatDeprecationsSource: sdkRetirements.source,
    compatRecordTests: {},
    compatRecordMissingTests: {},
    hookTypesPath: hookDeclaration ? relativePath(rootDir, hookDeclaration.filePath) : null,
    hookNameCount: hookNames.length,
    hookNames,
    apiBuilderPath: apiDeclaration ? relativePath(rootDir, apiDeclaration.filePath) : null,
    apiRegistrarCount: apiRegistrars.length,
    apiRegistrars,
    capturedRegistrationPath: apiDeclaration ? relativePath(rootDir, apiDeclaration.filePath) : null,
    capturedRegistrarCount: apiRegistrars.length,
    capturedRegistrars: apiRegistrars,
    packagePath: relativePath(rootDir, packagePath),
    sdkExportCount: sdkExports.length,
    sdkExports,
    privateLocalSdkExportCount: 0,
    privateLocalSdkExports: [],
    pluginSdkEntrypointsPath: null,
    reservedSdkExportCount: 0,
    reservedSdkExports: [],
    reservedSdkExportOwners: {},
    supportedFacadeSdkExports: [],
    publicPluginOwnedSdkExports: [],
    manifestTypesPath: manifestDeclaration ? relativePath(rootDir, manifestDeclaration.filePath) : null,
    manifestFieldCount: manifestFields.length,
    manifestFields,
    manifestContractFieldCount: manifestContractFields.length,
    manifestContractFields,
  };
}

function ownStrings(values) {
  return JSON.parse(JSON.stringify(values));
}

function parseObjectTypeFields(source, typeName, filter = () => true) {
  const body = readObjectTypeBody(source, typeName);
  if (!body) return [];
  return unique(parseTopLevelTypeProperties(body).filter(filter)).sort();
}

function parseTopLevelTypeProperties(body) {
  const properties = [];
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  let propertyStart = true;

  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    const next = body[index + 1];
    if (char === "/" && next === "*") {
      index = body.indexOf("*/", index + 2);
      if (index === -1) break;
      index += 1;
      continue;
    }
    if (char === "/" && next === "/") {
      const newline = body.indexOf("\n", index + 2);
      if (newline === -1) break;
      index = newline;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      index = skipQuotedTypeText(body, index);
      continue;
    }
    if (char === "{") braceDepth += 1;
    else if (char === "}") braceDepth -= 1;
    else if (char === "[") bracketDepth += 1;
    else if (char === "]") bracketDepth -= 1;
    else if (char === "(") parenDepth += 1;
    else if (char === ")") parenDepth -= 1;

    if (braceDepth !== 0 || bracketDepth !== 0 || parenDepth !== 0) continue;
    if (char === ";" || char === ",") {
      propertyStart = true;
      continue;
    }
    if (/\s/.test(char)) continue;
    if (!propertyStart || !/[A-Za-z_$]/.test(char)) {
      propertyStart = false;
      continue;
    }

    const match = body.slice(index).match(/^([A-Za-z_$][A-Za-z0-9_$]*)/);
    if (!match) {
      propertyStart = false;
      continue;
    }
    const name = match[1];
    index += name.length - 1;
    if (name === "readonly") continue;
    let cursor = index + 1;
    while (/\s/.test(body[cursor] ?? "")) cursor += 1;
    if (body[cursor] === "?") cursor += 1;
    while (/\s/.test(body[cursor] ?? "")) cursor += 1;
    if (body[cursor] === ":") properties.push(name);
    propertyStart = false;
  }
  return properties;
}

function skipQuotedTypeText(source, quoteIndex) {
  const quote = source[quoteIndex];
  for (let index = quoteIndex + 1; index < source.length; index += 1) {
    if (source[index] === "\\") index += 1;
    else if (source[index] === quote) return index;
  }
  return source.length - 1;
}

function readObjectTypeBody(source, typeName) {
  const marker = new RegExp(`(?:export\\s+)?type\\s+${typeName}(?:\\$\\d+)?\\s*=\\s*\\{`, "g");
  const match = marker.exec(source);
  if (!match) return null;
  const start = match.index + match[0].length;
  let depth = 1;
  for (let index = start; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] === "}") depth -= 1;
    if (depth === 0) return source.slice(start, index);
  }
  return null;
}

function hookMetadataProperties(ts, tree, name) {
  if (tree.parseDiagnostics.length > 0) return null;
  for (const statement of tree.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    if (name === "MODEL_HOOK_METADATA" &&
        !statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.name.text !== name) continue;
      let value = declaration.initializer;
      if (value && ts.isAsExpression(value)) value = value.expression;
      return value && ts.isObjectLiteralExpression(value) ? value.properties : null;
    }
  }
  return null;
}

function importsModelMetadata(ts, tree, localName) {
  return tree.statements.some((statement) => {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) ||
        statement.moduleSpecifier.text !== "./hook-model.types.js") return false;
    const clause = statement.importClause;
    const bindings = clause?.namedBindings;
    return !clause?.isTypeOnly && bindings && ts.isNamedImports(bindings) &&
      bindings.elements.some((entry) => !entry.isTypeOnly && entry.name.text === localName &&
        (entry.propertyName ?? entry.name).text === "MODEL_HOOK_METADATA");
  });
}

async function parseCheckoutHookNames(source, hookTypesPath) {
  const names = parseConstStringArray(source, "PLUGIN_HOOK_NAMES");
  if (names.length > 0) return names;
  const { default: ts } = await import("./typescript.cjs");

  const tree = ts.createSourceFile("hook-types.ts", source, ts.ScriptTarget.Latest, true);
  const registry = hookMetadataProperties(ts, tree, "PLUGIN_HOOK_METADATA");
  if (!registry) return [];

  // The host spreads one sibling registry into its exhaustive hook map. Read
  // that fixed source only for the matching import. Never return partial keys.
  const properties = [];
  let modelMetadata;
  for (const property of registry) {
    if (!ts.isSpreadAssignment(property)) {
      properties.push(property);
      continue;
    }
    if (!ts.isIdentifier(property.expression) ||
        !importsModelMetadata(ts, tree, property.expression.text)) return [];
    if (modelMetadata) continue;
    const modelPath = path.join(path.dirname(hookTypesPath), "hook-model.types.ts");
    if (!existsSync(modelPath)) return [];
    const modelTree = ts.createSourceFile(modelPath, await readText(modelPath), ts.ScriptTarget.Latest, true);
    modelMetadata = hookMetadataProperties(ts, modelTree, "MODEL_HOOK_METADATA");
    if (!modelMetadata?.length) return [];
  }

  const keys = [];
  for (const property of properties.concat(modelMetadata ?? [])) {
    if (!ts.isPropertyAssignment(property) ||
        !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))) return [];
    keys.push(property.name.text);
  }
  return unique(keys).sort();
}

function parseStringUnion(source, typeName) {
  const match = source.match(new RegExp(`type\\s+${typeName}\\s*=\\s*([^;]+);`));
  return match ? unique([...match[1].matchAll(/["']([^"']+)["']/g)].map((item) => item[1])).sort() : [];
}

function rejectedPluginCheckoutMessage(configuredPath) {
  return `plugin defaultCheckoutPath ${JSON.stringify(configuredPath)} is outside the plugin root; pass --openclaw / openclawPath to compare against a sibling checkout`;
}

function emptyTargetSurface({ configuredPath, searchedPaths = undefined, status, message }) {
  return {
    configuredPath,
    checkoutPath: null,
    searchedPaths,
    status,
    message,
    compatRecords: [],
    compatRecordStatuses: {},
    compatDeprecations: [],
    compatRecordTests: {},
    compatRecordMissingTests: {},
    hookNames: [],
    apiRegistrars: [],
    capturedRegistrars: [],
    sdkExports: [],
    privateLocalSdkExports: [],
    reservedSdkExports: [],
    reservedSdkExportOwners: {},
    supportedFacadeSdkExports: [],
    publicPluginOwnedSdkExports: [],
    manifestFields: [],
    manifestContractFields: [],
  };
}

async function readBundledPluginIds(openClawRoot) {
  const extensionsRoot = path.join(openClawRoot, "extensions");
  if (!existsSync(extensionsRoot)) return [];
  return (await readdir(extensionsRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((left, right) => right.length - left.length || left.localeCompare(right));
}

function resolveBundledSdkOwner(specifier, pluginIds) {
  const entrypoint = specifier.slice("openclaw/plugin-sdk/".length);
  return pluginIds.find((pluginId) => entrypoint === pluginId || entrypoint.startsWith(`${pluginId}-`)) ?? null;
}

export function parsePluginSdkEntrypointSpecifiers(source, exportName) {
  return parseExportedStringArray(source, exportName).map((entrypoint) => `openclaw/plugin-sdk/${entrypoint}`).sort();
}

function parsePluginSdkSubpathSpecifiers(value) {
  if (!Array.isArray(value)) return [];
  return unique(
    value
      .filter((entrypoint) => typeof entrypoint === "string" && !entrypoint.includes("/"))
      .map((entrypoint) => `openclaw/plugin-sdk/${entrypoint}`),
  ).sort();
}

function parseCapturedRegistrars(source) {
  return unique([...source.matchAll(/^\s*(register[A-Za-z0-9]+)\s*\(/gm)].map((match) => match[1])).sort();
}

function parseApiRegistrars(source) {
  return unique([...source.matchAll(/\b(register[A-Za-z0-9]+)\b/g)].map((match) => match[1])).sort();
}

function relativePath(rootDir, filePath) {
  return path.relative(rootDir, filePath).replaceAll("\\", "/");
}
