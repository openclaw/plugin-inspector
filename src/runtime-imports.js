import * as nodeModule from "node:module";
import { Node as AcornNode, Parser } from "acorn";
import { analyze } from "eslint-scope";
import { plainJavaScriptTokens } from "./plain-javascript.js";
import { analyzeScopeFacts, UnsupportedScope } from "./scope-facts.js";

const literalModuleImport = /(?<kind>(?<![$\w.])[$A-Z_a-z][$\w]*|\))\s*\(\s*(?<quote>["'`])(?<specifier>[^"'`\\\r\n]+)\k<quote>/dg;

let typeScript;
// A tree parsed by isPlainJavaScript, until analyzeRuntimeText takes it.
let parsedPlainText;

// Large bundles parse into hundreds of thousands of nodes, all alive while a
// file is analyzed. Keep that working set small without changing what the
// analysis sees: ranges are computed on demand (eslint-scope reads range[0]),
// and each node carries preallocated slots for its parent and for whether it
// is a resolved lexical reference, instead of a range array per node plus a
// Map entry and a Set entry. Symbol keys stay invisible to for...in and to
// eslint-scope's traversal.
const MODULE_DECLARATIONS = new Set(["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration"]);
const PARENT = Symbol("parent");
const RESOLVED = Symbol("resolved");
const REFERENCES = Symbol("references");
class AnalyzedNode extends AcornNode {
  constructor(parser, pos, loc) {
    super(parser, pos, loc);
    this[PARENT] = undefined;
    this[RESOLVED] = false;
    this[REFERENCES] = undefined;
  }

  get range() {
    return [this.start, this.end];
  }
}
const AnalyzedParser = Parser.extend((Base) => class extends Base {
  startNode() {
    return new AnalyzedNode(this, this.start, this.startLoc);
  }

  startNodeAt(pos, loc) {
    return new AnalyzedNode(this, pos, loc);
  }

  copyNode(node) {
    const copy = new AnalyzedNode(this, node.start, this.startLoc);
    for (const key in node) copy[key] = node[key];
    return copy;
  }
});
const parents = { get: (node) => node?.[PARENT] };
const lexicalReferences = { has: (node) => node?.[RESOLVED] === true };

// Callers that classify the same source more than once (inspectSourceText runs
// both SDK-import and registry-deprecation passes over every file) can share
// one analysis: pass the same object as `analysisCache`. Type erasure, parsing
// and scope analysis are reused only for byte-identical input, so results are
// unchanged; large bundles just stop being parsed twice.
export function createRuntimeImportAnalysisCache() {
  return { stripped: undefined, analysis: undefined };
}

// Free a finished analysis eagerly. Part of a large file's syntax tree and
// scope graph is promoted while it is analyzed; dead old-space objects still
// hold young ones through the remembered set until the next major collection,
// so every later scavenge would promote the rest of the tree too (and grow the
// young generation). Clearing the links after the last use makes the young part
// unreachable. Callers must not use the analysis afterwards.
export function releaseRuntimeImportAnalysis(analysisCache) {
  const analysis = analysisCache?.analysis;
  if (!analysisCache) return;
  analysisCache.analysis = undefined;
  analysisCache.stripped = undefined;
  if (!analysis) return;
  for (const node of analysis.nodes ?? []) {
    for (const key in node) node[key] = null;
    node[PARENT] = undefined;
    node[REFERENCES] = undefined;
  }
  if (analysis.nodes) analysis.nodes.length = 0;
  analysis.requireReferences?.clear();
}

function releaseScopes(scopeManager) {
  const clearReference = (reference) => {
    reference.identifier = null;
    reference.from = null;
    reference.resolved = null;
    reference.writeExpr = null;
  };
  for (const scope of scopeManager.scopes) {
    for (const reference of scope.references) clearReference(reference);
    for (const variable of scope.variables) {
      for (const reference of variable.references) clearReference(reference);
      for (const definition of variable.defs) {
        definition.name = null;
        definition.node = null;
        definition.parent = null;
      }
      variable.references.length = 0;
      variable.identifiers.length = 0;
      variable.defs.length = 0;
      variable.scope = null;
    }
    scope.references.length = 0;
    scope.through.length = 0;
    scope.variables.length = 0;
    scope.childScopes.length = 0;
    scope.set?.clear();
    scope.taints?.clear();
    scope.block = null;
    scope.upper = null;
    scope.variableScope = null;
  }
  scopeManager.scopes.length = 0;
}

export function collectRuntimeModuleImports(text, { includeStaticNamespaces = false, includeStaticMembers = false, includeRuntimeMembers = false, analysisCache } = {}) {
  // Preserve possible-import offsets through erasure; AST and scopes classify them.
  // Named factories use createRequire or a \u escape. Avoid parsing unrelated
  // calls, which can dominate whole-plugin inspection.
  const mayUseCreateRequire = text.includes("createRequire") || text.includes("\\u");
  const entries = [...text.matchAll(literalModuleImport)].map(moduleImportEntry)
    .filter((entry) => entry && (mayUseCreateRequire || ["require", "import"].includes(entry.kind)));
  if (entries.length === 0 && !includeStaticNamespaces && !includeStaticMembers && !includeRuntimeMembers) return entries;
  const { runtimeText, imports, sourceOffset } = classifyRuntimeImports(text, entries, {
    preservePositions: includeStaticMembers || includeRuntimeMembers,
    analysisCache,
  });
  let analysis = analysisCache?.analysis;
  if (analysis?.runtimeText !== runtimeText) {
    // Release a different text's tree before building this one.
    if (analysisCache) analysisCache.analysis = undefined;
    analysis = analyzeRuntimeText(runtimeText);
    if (analysisCache) analysisCache.analysis = analysis;
  }
  parsedPlainText = undefined;
  if (!analysis.scoped) {
    // Keep known imports if syntax is incomplete/unsupported; never guess namespace exports.
    // Type erasure has already classified each occurrence, even when AST analysis fails.
    const retained = new Set(imports.map(({ entry }) => entry.specifierStart));
    return [...scanLiteralModuleImports(text)].filter((entry) =>
      ["require", "import"].includes(entry.kind) && retained.has(entry.specifierStart))
      .map((entry) => ({ ...entry, names: new Set() }));
  }
  const { nodes, requireReferences } = analysis;

  const byMarker = new Map(imports.map(({ marker, entry }) => [marker, entry]));
  const result = [];
  for (const node of nodes) {
    if (includeRuntimeMembers && node.type === "MemberExpression") {
      // Check the chain without allocating: large bundles have tens of
      // thousands of member expressions and almost none are api.runtime.*.
      let receiver = node;
      let depth = 0;
      let innermost;
      while (receiver?.type === "MemberExpression" && !receiver.computed) {
        innermost = receiver.property.name;
        depth += 1;
        receiver = receiver.object;
      }
      const parts = receiver?.type === "Identifier" && receiver.name === "api" && innermost === "runtime" && depth > 1 ? [] : undefined;
      for (let current = node; parts && current?.type === "MemberExpression" && !current.computed; current = current.object) {
        parts.unshift(current.property.name);
      }
      if (parts) {
        result.push({ specifier: "api.runtime", index: sourceOffset(node.start),
          names: new Set([parts.slice(1).join(".")]), kind: "runtime-member" });
      }
    }
    if (includeStaticMembers && MODULE_DECLARATIONS.has(node.type) && node.source) {
      const names = new Set();
      for (const binding of node.specifiers ?? []) {
        if (binding.type === "ImportSpecifier") names.add(binding.imported.name ?? binding.imported.value);
        if (binding.type === "ExportSpecifier") names.add(binding.local.name ?? binding.local.value);
        if (binding.type === "ImportNamespaceSpecifier") collectBindingNames(binding.local, node, names);
      }
      result.push({ specifier: node.source.value, specifierStart: sourceOffset(node.source.start + 1),
        kind: "static", index: sourceOffset(node.start), names });
    }
    if (includeStaticNamespaces && node.type === "ImportDeclaration") {
      for (const binding of node.specifiers) {
        if (binding.type !== "ImportNamespaceSpecifier") continue;
        const names = new Set();
        collectBindingNames(binding.local, node, names);
        result.push({ specifier: node.source.value, specifierStart: node.source.start + 1,
          kind: "namespace", index: node.start, names });
      }
    }
    const source = node.type === "ImportExpression" ? node.source
      : node.type === "CallExpression" && node.arguments.length === 1
        && (requireReferences.has(node.callee)
          || (node.callee.type === "Identifier" && node.callee.name === "require" && !lexicalReferences.has(node.callee)))
        ? node.arguments[0] : null;
    const specifier = source?.type === "Literal" ? source.value
      : source?.type === "TemplateLiteral" && source.expressions.length === 0 ? source.quasis[0].value.cooked : null;
    const candidate = byMarker.get(specifier);
    if (!candidate) continue;
    const entry = node.type === "CallExpression"
      ? { ...candidate, kind: "require", index: candidate.kind === ")" ? sourceOffset(node.start) : candidate.index }
      : candidate;
    const names = new Set();
    result.push({ ...entry, names });
    const access = parents.get(node);
    const call = parents.get(access);
    if (node.type === "ImportExpression" && access?.type === "MemberExpression" && access.object === node
      && !access.computed && access.property.name === "then" && call?.type === "CallExpression" && call.callee === access) {
      const callback = call.arguments[0];
      if (callback?.type === "ArrowFunctionExpression" || callback?.type === "FunctionExpression") {
        collectBindingNames(callback.params[0], callback, names);
      }
    }
    // Promise methods belong to import(), not its awaited module namespace.
    const module = entry.kind === "require" ? node
      : parents.get(node)?.type === "AwaitExpression" ? parents.get(node) : null;
    if (!module) continue;
    const parent = parents.get(module);
    if (parent?.type === "MemberExpression" && parent.object === module && !parent.computed && parent.property.type === "Identifier") {
      names.add(parent.property.name);
    }
    if (parent?.type === "VariableDeclarator" && parent.init === module) collectBindingNames(parent.id, parent, names);
  }
  return result.sort((a, b) => a.index - b.index);

  function collectBindingNames(binding, _owner, names) {
    if (binding?.type === "ObjectPattern") {
      for (const property of binding.properties) {
        if (property.type === "Property" && !property.computed && property.key.type === "Identifier") {
          names.add(property.key.name);
        }
      }
    } else if (binding?.type === "Identifier") {
      // References to this declaration, including closures but excluding shadowed
      // names, as resolved by eslint-scope (copied onto the binding in analyzeRuntimeText).
      for (const identifier of binding[REFERENCES] ?? []) {
        const access = parents.get(identifier);
        if (access?.type === "MemberExpression" && access.object === identifier && !access.computed && access.property.type === "Identifier") {
          names.add(access.property.name);
        }
      }
    }
  }
}

// Deep trees go to the full ScopeManager, as before: its recursion is what
// decides whether an analysis overflows (and falls back).
const MAX_FACT_DEPTH = 500;

// Accept both source modules and CommonJS wrappers without changing their runtime.
function parseRuntimeText(runtimeText, { onToken, onComment } = {}) {
  return AnalyzedParser.parse(runtimeText, {
    ecmaVersion: "latest", sourceType: "script",
    allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true, allowImportExportEverywhere: true,
    ...(onToken ? { onToken, onComment } : {}),
  });
}

function analyzeRuntimeText(runtimeText) {
  let ast;
  // The tree parsed while checking for type syntax is the tree of this text.
  if (parsedPlainText?.text === runtimeText) ast = parsedPlainText.ast;
  parsedPlainText = undefined;
  try {
    ast ??= parseRuntimeText(runtimeText);
  } catch {
    return { runtimeText };
  }
  const scopeOptions = {
    ecmaVersion: 2026,
    sourceType: ast.body.some((node) => /^(?:Import|Export).*Declaration$/.test(node.type)) ? "module" : "commonjs",
  };

  const nodes = [];
  let maxDepth = 0;
  let dynamicScopes = false;
  // Same pre-order as walking Object.values(node), without allocating a value
  // array and a callback per node: large bundles have millions of nodes.
  function visit(node, parent, depth) {
    if (!node || typeof node.type !== "string") return;
    node[PARENT] = parent;
    nodes.push(node);
    if (depth > maxDepth) maxDepth = depth;
    if (node.type === "WithStatement" || (node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "eval")) dynamicScopes = true;
    for (const key in node) {
      const value = node[key];
      if (Array.isArray(value)) {
        for (let index = 0; index < value.length; index += 1) visit(value[index], node, depth + 1);
      } else if (value && typeof value === "object") visit(value, node, depth + 1);
    }
  }
  try {
    visit(ast, undefined, 0);
  } catch (error) {
    // Before, scope analysis ran first: keep its outcome when this walk fails.
    try {
      analyze(ast, scopeOptions);
    } catch {
      return { runtimeText };
    }
    throw error;
  }

  let scopes;
  if (maxDepth <= MAX_FACT_DEPTH && !dynamicScopes) {
    try {
      scopes = analyzeScopeFacts(ast, scopeOptions, requestedScopeNames(nodes));
      if (scopes.detectedEval) scopes = undefined;
    } catch (error) {
      if (!(error instanceof UnsupportedScope)) return { runtimeText };
      scopes = undefined;
    }
  }
  const full = !scopes;
  if (full) {
    try {
      scopes = analyze(ast, scopeOptions);
    } catch {
      return { runtimeText };
    }
  }
  const variables = full ? scopes.scopes.flatMap((scope) => scope.variables) : scopes.variables;

  const requireReferences = new Set();
  for (const variable of variables) {
    for (const reference of variable.references) reference.identifier[RESOLVED] = true;
  }
  for (const declaration of nodes) {
    if (declaration.type !== "ImportDeclaration" || !["module", "node:module"].includes(declaration.source.value)) continue;
    for (const binding of declaration.specifiers) {
      const variable = scopes.getDeclaredVariables(declaration).find((value) => value.identifiers.includes(binding.local));
      if (!variable || variable.defs.length !== 1 || variable.references.some((reference) => reference.isWrite())) continue;
      // Named imports identify the factory without following mutable module objects.
      if (binding.type !== "ImportSpecifier" || binding.imported.name !== "createRequire") continue;
      for (const reference of variable.references) {
        const factory = reference.identifier;
        const call = parents.get(factory);
        if (!reference.isStatic() || call?.type !== "CallExpression" || call.callee !== factory || call.arguments.length !== 1) continue;
        const owner = parents.get(call);
        if (owner?.type === "CallExpression" && owner.callee === call) {
          requireReferences.add(call);
          continue;
        }
        if (owner?.type !== "VariableDeclarator" || owner.init !== call || owner.id.type !== "Identifier") continue;
        const handle = scopes.getDeclaredVariables(owner).find((value) => value.identifiers.includes(owner.id));
        if (!handle || handle.defs.length !== 1 || handle.references.some((value) => value.isWrite() && !value.init)) continue;
        for (const use of handle.references) {
          if (use.isStatic() && use.isRead()) requireReferences.add(use.identifier);
        }
      }
    }
  }

  // Keep only the facts later passes read, then drop the scope graph so it
  // does not live (and get promoted) through those passes: each binding's
  // resolved reference identifiers. A binding identifier belongs to exactly
  // one variable for the declarations those passes inspect (import locals,
  // parameters, declarator ids).
  for (const variable of variables) {
    if (!variable.identifiers.length) continue;
    const identifiers = variable.references.map((reference) => reference.identifier);
    for (const identifier of variable.identifiers) identifier[REFERENCES] = identifiers;
  }
  if (full) releaseScopes(scopes);
  return { runtimeText, scoped: true, nodes, requireReferences };
}

// Every name whose scope facts collectRuntimeModuleImports can read: `require`
// callees, createRequire imports and their handles, namespace import locals,
// first parameters of callbacks, and declarator ids initialized by calls or
// awaits. Extra names are harmless.
export function requestedScopeNames(nodes) {
  const names = new Set(["require"]);
  for (const node of nodes) {
    if (node.type === "ImportDeclaration") {
      const factoryModule = ["module", "node:module"].includes(node.source.value);
      for (const specifier of node.specifiers) {
        if (factoryModule || specifier.type === "ImportNamespaceSpecifier") names.add(specifier.local.name);
      }
    } else if (node.type === "VariableDeclarator" && node.id.type === "Identifier"
      && (node.init?.type === "CallExpression" || node.init?.type === "AwaitExpression")) {
      names.add(node.id.name);
    } else if ((node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression") && node.params[0]?.type === "Identifier") {
      names.add(node.params[0].name);
    }
  }
  return names;
}

function* scanLiteralModuleImports(text) {
  const quotedOrComment = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/;
  const code = new RegExp(quotedOrComment.source + "|" + literalModuleImport.source + "|[`{}]", "dg");
  const template = /\\[\s\S]|`|\$\{/g;
  const templateDepths = [];
  let inTemplateText = false;
  let cursor = 0;
  // Skip quoted/comment text, but scan executable template interpolations.
  while (cursor < text.length) {
    const pattern = inTemplateText ? template : code;
    pattern.lastIndex = cursor;
    const match = pattern.exec(text);
    if (!match) break;
    cursor = pattern.lastIndex;
    if (inTemplateText) {
      if (match[0] === "`") {
        templateDepths.pop();
        inTemplateText = false;
      } else if (match[0] === "${") {
        templateDepths[templateDepths.length - 1] = 1;
        inTemplateText = false;
      }
      continue;
    }
    if (match[0] === "`") {
      templateDepths.push(0);
      inTemplateText = true;
    } else if (templateDepths.length && match[0] === "{") {
      templateDepths[templateDepths.length - 1] += 1;
    } else if (templateDepths.length && match[0] === "}") {
      inTemplateText = --templateDepths[templateDepths.length - 1] === 0;
    }
    const entry = moduleImportEntry(match);
    if (entry) yield entry;
  }
}

function moduleImportEntry(match) {
  const groups = match.groups;
  if (!groups?.specifier || (groups.quote === "`" && groups.specifier.includes("${"))) return null;
  return {
    specifier: groups.specifier,
    specifierStart: match.indices.groups.specifier[0],
    kind: groups.kind,
    index: groups.kind === "import" ? match.indices.groups.kind[0] : match.index,
  };
}

function classifyRuntimeImports(text, entries, { preservePositions = false, analysisCache } = {}) {
  const markedImports = entries.map((entry, index) => {
    const { specifier, specifierStart } = entry;
    return {
      entry,
      specifierStart,
      specifierEnd: specifierStart + specifier.length,
      marker: `${specifier}__plugin_inspector_runtime_import_${index}__`,
    };
  });
  const parts = [];
  let cursor = 0;
  for (const markedImport of markedImports) {
    parts.push(text.slice(cursor, markedImport.specifierStart), markedImport.marker);
    cursor = markedImport.specifierEnd;
  }
  parts.push(text.slice(cursor));
  const markedText = parts.join("");

  let runtimeText = null;
  try {
    runtimeText = preservePositions && typeof nodeModule.stripTypeScriptTypes === "function"
      ? stripTypes(markedText, analysisCache)
      : eraseTypeScript(markedText, analysisCache);
  } catch (error) {
    if (error?.code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") {
      runtimeText = maskImportTypes(markedText);
    }
    // Unsupported or incomplete TypeScript cannot prove an import is type-only.
  }
  // Scan once, including overlapping suffixes inside a specifier. The full marker
  // must match: an unrelated string with the same numeric suffix is not retention.
  const retained = new Set();
  if (runtimeText !== null) {
    for (const match of runtimeText.matchAll(/(?=__plugin_inspector_runtime_import_(\d+)__)/g)) {
      const markedImport = markedImports[Number(match[1])];
      if (!markedImport || retained.has(markedImport)) continue;
      const start = match.index - markedImport.entry.specifier.length;
      if (start >= 0 && runtimeText.startsWith(markedImport.marker, start)) retained.add(markedImport);
    }
  }
  return {
    runtimeText: runtimeText ?? markedText,
    imports: runtimeText === null ? markedImports : markedImports.filter((entry) => retained.has(entry)),
    sourceOffset: sourceOffsetMapper(markedImports),
  };
}

function maskImportTypes(text) {
  try {
    const ts = typeScript ??= nodeModule.createRequire(import.meta.url)("typescript");
    const source = ts.createSourceFile(
      "runtime-imports.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS,
    );
    if (source.parseDiagnostics.length) return null;

    const ranges = [];
    function visit(node) {
      if (ts.isImportTypeNode(node)) {
        ranges.push([node.getStart(source), node.end]);
        return;
      }
      ts.forEachChild(node, visit);
    }
    visit(source);

    let result = "";
    let cursor = 0;
    for (const [start, end] of ranges) {
      result += text.slice(cursor, start);
      result += text.slice(start, end).replace(/[^\r\n]/g, " ");
      cursor = end;
    }
    return result + text.slice(cursor);
  } catch {
    return null;
  }
}

function sourceOffsetMapper(markedImports) {
  let extra = 0;
  const boundaries = markedImports.map(({ marker, entry, specifierEnd }) => {
    extra += marker.length - entry.specifier.length;
    return { end: specifierEnd + extra, extra };
  });
  return (offset) => {
    let low = 0;
    let high = boundaries.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (boundaries[mid].end <= offset) low = mid + 1;
      else high = mid;
    }
    return offset - (boundaries[low - 1]?.extra ?? 0);
  };
}

// Strip-mode erasure is deterministic; reuse it for identical input.
function stripTypes(text, analysisCache) {
  if (analysisCache?.stripped?.text === text) return analysisCache.stripped.output;
  // A previous source's tree is released before this one is parsed.
  if (analysisCache && analysisCache.analysis?.runtimeText !== text) analysisCache.analysis = undefined;
  const output = isPlainJavaScript(text) ? text : nodeModule.stripTypeScriptTypes(text, { mode: "strip" });
  if (analysisCache) analysisCache.stripped = { text, output };
  return output;
}

// JavaScript without anything the TypeScript grammar reads differently strips
// to itself (see plain-javascript.js). Deciding that from the parse the
// analysis needs anyway avoids loading Node's type stripper, whose WebAssembly
// memory never shrinks, for packages that ship JavaScript. The tree is kept
// for analyzeRuntimeText, which receives the same text.

function isPlainJavaScript(text) {
  parsedPlainText = undefined;
  const tokens = plainJavaScriptTokens(text);
  let ast;
  try {
    ast = parseRuntimeText(text, tokens);
  } catch {
    return false;
  }
  if (!tokens.isPlain()) return false;
  parsedPlainText = { text, ast };
  return true;
}

function eraseTypeScript(text, analysisCache) {
  if (typeof nodeModule.stripTypeScriptTypes === "function") {
    // Callers sharing an analysis also run the position-preserving pass, which
    // strips the same text. When strip mode accepts a source it contains no
    // TypeScript runtime constructs (enums, namespaces, parameter properties),
    // so transform mode would only re-print the same JavaScript; Node 26
    // already takes this path because it rejects "transform". Reuse the strip
    // result rather than building a second erased text and syntax tree.
    // Anything strip rejects still goes through transform exactly as before.
    if (analysisCache) {
      try {
        return stripTypes(text, analysisCache);
      } catch {
        // Fall through to transform mode and its own error handling.
      }
    }
    try {
      return nodeModule.stripTypeScriptTypes(text, { mode: "transform" });
    } catch (error) {
      if (error?.code !== "ERR_INVALID_ARG_VALUE") throw error;
      return stripTypes(text, analysisCache);
    }
  }
  if (typeof globalThis.Bun?.Transpiler === "function") {
    // Analyze source bindings: the Bun target injects a require binding that
    // would make native calls look shadowed after type erasure.
    const transpiler = new globalThis.Bun.Transpiler({ loader: "ts", target: "node" });
    return transpiler.transformSync(text);
  }
  return null;
}
