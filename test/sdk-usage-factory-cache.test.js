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

test("factory return statements are indexed once while argument bindings stay distinct", () => {
  const repetitions = 128;
  const fixture = resolverFor(`
    function first() {}
    function second() {}
    function factory(fn) {
      function nested() { return second; }
      ${"0;\n".repeat(256)}
      if (true) { return fn; }
    }
    ${Array.from({ length: repetitions }, (_, index) => `factory(${index % 2 ? "second" : "first"})()`).join(";\n")};
  `);
  const [first, second, factory] = fixture.source.statements;
  const statements = factory.body.statements;
  const descriptor = Object.getOwnPropertyDescriptor(factory.body, "statements");
  let bodyReads = 0;
  Object.defineProperty(factory.body, "statements", {
    configurable: true,
    get() { bodyReads++; return statements; },
  });
  try {
    const calls = fixture.source.statements.filter(ts.isExpressionStatement);
    assert.equal(calls.length, repetitions);
    assert.deepEqual(fixture.resolve(calls[0].expression), [first]);
    const firstReadCount = bodyReads;
    assert.ok(firstReadCount > 0);
    for (const [index, call] of calls.entries()) {
      assert.deepEqual(fixture.resolve(call.expression), [index % 2 ? second : first]);
    }
    assert.equal(bodyReads, firstReadCount, `factory body was revisited: ${bodyReads} reads after ${firstReadCount} initial reads`);
  } finally {
    Object.defineProperty(factory.body, "statements", descriptor);
  }
});

test("cached return lists retain arrows, getters, bare returns and source order", () => {
  const fixture = resolverFor(`
    function first() {}
    function second() {}
    const arrow = (fn) => fn;
    const empty = () => {};
    function multiple(fn) { if (unknown) return fn; return second; }
    function bare(fn) { if (unknown) return; return fn; }
    const box = { get factory() { return arrow; } };
    arrow(first)();
    box.factory(second)();
    multiple(first)();
    bare(first)();
    empty()();
  `);
  const [first, second] = fixture.source.statements;
  const calls = fixture.source.statements.filter(ts.isExpressionStatement);
  for (let repeat = 0; repeat < 2; repeat++) {
    assert.deepEqual(calls.map((call) => fixture.resolve(call.expression)), [[first], [second], [first, second], [first], []]);
  }
});
