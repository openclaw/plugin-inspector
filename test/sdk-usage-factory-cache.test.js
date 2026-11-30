import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import ts from "../src/typescript.cjs";
import { createCallTargetResolver } from "../src/sdk-usage/call-targets.js";

function resolverFor(code) {
  const filename = path.resolve("call-cache-fixture.ts").replaceAll("\\", "/");
  const source = ts.createSourceFile(filename, code, ts.ScriptTarget.Latest, true);
  const options = { noLib: true, target: ts.ScriptTarget.Latest };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (file) => file === filename ? source : undefined;
  host.fileExists = (file) => file === filename;
  host.readFile = (file) => file === filename ? code : undefined;
  const program = ts.createProgram([filename], options, host);
  assert.equal(program.getSourceFile(filename), source);
  let work = 0;
  const resolve = createCallTargetResolver({
    checker: program.getTypeChecker(), program,
    localSource: () => undefined, sourceNames: new Set([source.fileName]),
    consumeWork: () => { work++; return true; },
    assignments: new Map(), overwrittenNativeMembers: new Set(),
    onUnresolvedCall: () => {}, onDeferredParameterCall: () => {},
  });
  return { source, resolve, work: () => work };
}

test("parameterless factory chains reuse body resolution across distinct calls", () => {
  const depth = 30, repetitions = 128;
  let code = "function leaf() {}\nfunction factory0() { return leaf; }\n";
  for (let index = 1; index < depth; index++) code += `function factory${index}() { return factory${index - 1}(); }\n`;
  code += `factory${depth - 1}()();\n`.repeat(repetitions);
  const fixture = resolverFor(code);
  const leaf = fixture.source.statements[0];
  const calls = fixture.source.statements.filter(ts.isExpressionStatement);
  assert.equal(calls.length, repetitions);
  for (const call of calls) assert.deepEqual(fixture.resolve(call.expression), [leaf]);
  // One body walk per helper, then bounded cache lookups per distinct call site.
  assert.ok(fixture.work() < depth * 8 + repetitions * 12, `unexpected repeated work: ${fixture.work()}`);
});

test("parameterless helpers preserve distinct enclosing argument bindings", () => {
  const fixture = resolverFor(`
    function first() {}
    function second() {}
    function outer(fn) {
      function inner() { return fn; }
      function middle() { return inner(); }
      return middle();
    }
    outer(first)();
    outer(second)();
    outer(first)();
  `);
  const [first, second] = fixture.source.statements;
  const calls = fixture.source.statements.filter(ts.isExpressionStatement);
  assert.deepEqual(calls.map((call) => fixture.resolve(call.expression)), [[first], [second], [first]]);
});
