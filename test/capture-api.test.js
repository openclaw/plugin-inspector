import assert from "node:assert/strict";
import { test } from "node:test";
import { createCaptureApi, defaultCaptureApiRegistrarProfiles } from "../src/capture-api.js";

test("capture API records hooks and registrations", () => {
  const api = createCaptureApi({ knownRegistrars: ["registerTool"] });

  api.on("before_tool_call", () => undefined);
  const registeredTool = api.registerTool({ name: "search", run() {} });
  const service = api.registerService({ name: "gateway", start() {}, stop() {} });

  assert.equal(registeredTool.name, "search");
  assert.equal(service.name, "gateway");
  assert.deepEqual(
    api.getCapturedContracts().map((entry) => `${entry.kind}:${entry.name}`),
    ["hook:before_tool_call", "registration:registerTool", "registration:registerService"],
  );
  assert.equal(api.getCapturedContracts()[1].known, true);
  assert.equal(api.getCapturedContracts()[2].known, false);
});

test("capture summaries preserve null values and identify named objects", () => {
  const api = createCaptureApi();
  api.registerExample(null, { id: "example" }, {}, [1, 2], () => {});
  assert.deepEqual(api.getCapturedContracts()[0].arguments, [
    { type: "object", value: null },
    { type: "object", keys: ["id"], name: "example" },
    { type: "object", keys: [], name: null },
    { type: "array", length: 2 },
    { type: "function" },
  ]);
});

test("capture API defaults to known OpenClaw registrar profiles", () => {
  const api = createCaptureApi();
  const provider = api.registerProvider({ id: "openai", label: "OpenAI" });
  const route = api.registerHttpRoute({ method: "POST", path: "/webhook", handler() {} });

  assert.equal(provider.id, "openai");
  assert.equal(route.path, "/webhook");
  assert.equal(typeof route.unregister, "function");
  assert.equal(api.getCapturedContracts()[0].known, true);
  assert.ok(defaultCaptureApiRegistrarProfiles.registerTool);
});

test("capture API returns useful channel, gateway, and lifecycle descriptors", () => {
  const api = createCaptureApi();
  const channel = api.registerChannel({ plugin: { id: "fixture-channel", outbound: { sendText() {} } } });
  const gatewayMethod = api.registerGatewayMethod(
    "fixture.ping",
    ({ respond }) => respond(true, { ok: true }),
    { scope: "operator.read" },
  );
  const service = api.registerService({ id: "fixture-service" });

  assert.equal(api.registrationMode, "full");
  assert.equal(channel.id, "fixture-channel");
  assert.equal(channel.plugin.id, "fixture-channel");
  assert.equal(gatewayMethod.method, "fixture.ping");
  assert.equal(gatewayMethod.scope, "operator.read");
  assert.deepEqual(gatewayMethod.handler({ respond: api.gateway.respond }), { ok: true, result: { ok: true } });
  assert.equal(typeof service.dispose, "function");
});

test("capture API records conversation binding resolved callbacks", () => {
  const api = createCaptureApi();

  assert.equal(api.onConversationBindingResolved(() => undefined), api);
  assert.deepEqual(
    api.getCapturedContracts().map((entry) => `${entry.kind}:${entry.name}`),
    ["hook:onConversationBindingResolved"],
  );
});

test("capture API accepts custom registrar return profiles", () => {
  const api = createCaptureApi({
    registrarProfiles: {
      registerCustomThing: {
        returnValue: ({ args }) => ({ custom: args[0].name }),
      },
    },
  });

  const registered = api.registerCustomThing({ name: "fixture" });

  assert.deepEqual(registered, { custom: "fixture" });
  assert.equal(api.getCapturedContracts()[0].known, true);
});

test("capture API exposes mock context helpers", async () => {
  const api = createCaptureApi({
    resolvePath: (value) => `/fixture/${value}`,
    secretValues: {
      token: "redacted",
    },
  });

  await api.store.set("key", { value: 1 });
  const keyedStore = api.runtime.state.openSyncKeyedStore({
    namespace: "capture-test",
    maxEntries: 10,
  });
  const blobStore = api.runtime.state.openBlobStore({
    namespace: "capture-blobs",
    maxEntries: 10,
    maxBytesPerEntry: 1_024,
    maxBytesPerNamespace: 4_096,
  });
  const sourceBytes = Buffer.from([1, 2, 3]);
  keyedStore.register("key", { value: 2 });
  assert.equal(await blobStore.registerIfAbsent("artifact", sourceBytes, { kind: "diff" }), true);
  sourceBytes[0] = 9;

  assert.equal(await api.secrets.get("token"), "redacted");
  assert.equal(await api.secrets.resolve("secret:token"), "redacted");
  assert.deepEqual(await api.store.get("key"), { value: 1 });
  assert.deepEqual(await api.store.list(), ["key"]);
  assert.equal(api.agent.id, "plugin-inspector-agent");
  assert.equal(api.paths.dataDir, ".plugin-inspector/data");
  assert.equal(api.resolvePath("state"), "/fixture/state");
  assert.deepEqual(keyedStore.lookup("key"), { value: 2 });
  const firstLookup = await blobStore.lookup("artifact");
  assert.deepEqual([...(firstLookup?.bytes ?? [])], [1, 2, 3]);
  firstLookup.bytes[1] = 9;
  assert.deepEqual([...((await blobStore.lookup("artifact"))?.bytes ?? [])], [1, 2, 3]);
  assert.deepEqual((await blobStore.entries()).map(({ key, metadata, sizeBytes }) => ({ key, metadata, sizeBytes })), [
    { key: "artifact", metadata: { kind: "diff" }, sizeBytes: 3 },
  ]);
  assert.equal(await blobStore.registerIfAbsent("artifact", new Uint8Array([4]), { kind: "other" }), false);
  const originalDateNow = Date.now;
  let now = 1_000;
  Date.now = () => now;
  try {
    assert.equal(
      await blobStore.registerIfAbsent("expiring", new Uint8Array([5]), { kind: "old" }, { ttlMs: 10 }),
      true,
    );
    now = 1_011;
    assert.equal(await blobStore.lookup("expiring"), undefined);
    assert.equal(
      await blobStore.registerIfAbsent("expiring", new Uint8Array([6]), { kind: "new" }),
      false,
    );
    assert.deepEqual(await blobStore.deleteExpiredKey("expiring"), {
      key: "expiring",
      metadata: { kind: "old" },
      sizeBytes: 1,
      createdAt: 1_000,
      expiresAt: 1_010,
    });
    assert.equal(
      await blobStore.registerIfAbsent("expiring", new Uint8Array([6]), { kind: "new" }),
      true,
    );
  } finally {
    Date.now = originalDateNow;
  }
  assert.equal(keyedStore.update("key", () => undefined), false);
  assert.deepEqual(keyedStore.lookup("key"), { value: 2 });
  assert.equal(
    api.runtime.state.openSyncKeyedStore({ namespace: "capture-test", maxEntries: 10 }),
    keyedStore,
  );
});

test("capture API can retain handlers for probes", () => {
  const handler = () => "ok";
  const api = createCaptureApi({ retainHandlers: true });

  api.on("llm_output", handler);
  const service = api.registerService({ name: "fixture-service" });

  const retained = api.getRetainedContracts();
  assert.equal(retained.length, 2);
  assert.equal(retained[0].handler, handler);
  assert.equal(retained[1].returnValue, service);
  assert.equal(typeof retained[1].returnValue.start, "function");
});

test("capture config readers share the explicit snapshot and isolate default snapshots", () => {
  const config = { channels: { fixture: { enabled: false } } };
  const api = createCaptureApi({ config, pluginConfig: { label: "plugin-only" } });
  assert.equal(api.config, config);
  assert.equal(api.runtime.config.current(), config);
  assert.equal(api.runtime.config.current(), api.runtime.config.current());
  assert.notEqual(api.runtime.config.current(), api.pluginConfig);

  const empty = createCaptureApi();
  const other = createCaptureApi();
  assert.deepEqual(empty.runtime.config.current(), {});
  assert.equal(empty.runtime.config.current(), empty.config);
  assert.notEqual(empty.runtime.config.current(), other.runtime.config.current());
});

test("explicit runtime config remains authoritative without merging generated helpers", () => {
  const config = { channels: { fixture: { enabled: false } } };
  const runtimeConfig = { channels: { provided: { enabled: true } } };
  for (const runtime of [{}, { config: { current: () => runtimeConfig } }]) {
    const api = createCaptureApi({ config, runtime });
    assert.equal(api.config, config);
    assert.equal(api.runtime, runtime);
    assert.equal(api.runtime.config, runtime.config);
  }
});

test("async keyed stores can be bound during registration but never simulate state", async () => {
  const api = createCaptureApi();
  const open = api.runtime.state.openKeyedStore.bind(api.runtime.state);
  const store = open({ namespace: "registration", maxEntries: 8 });
  assert.equal(open({ namespace: "registration", maxEntries: 8 }), store);
  assert.notEqual(open({ namespace: "other", maxEntries: 8 }), store);
  assert.notEqual(createCaptureApi().runtime.state.openKeyedStore({ namespace: "registration", maxEntries: 8 }), store);
  for (const name of ["register", "registerIfAbsent", "lookup", "consume", "delete", "entries", "clear", "observe", "compareAndApply"]) {
    assert.equal(typeof store[name], "function");
    await assert.rejects(store[name].bind(store), new RegExp(`Plugin state ${name} is unavailable in capture mocks`));
  }
});

test("partial lifecycle records runtime hooks without inventing instance disposal", () => {
  const api = createCaptureApi({ retainHandlers: true });
  const lifecycle = { stop() {} };
  assert.equal(api.lifecycle.signal, undefined);
  assert.equal(api.lifecycle.onDispose, undefined);
  assert.equal(api.lifecycle.registerRuntimeLifecycle(lifecycle), undefined);
  assert.equal(api.getCapturedContracts()[0].name, "registerRuntimeLifecycle");
  assert.equal(api.getRetainedContracts()[0].arguments[0], lifecycle);
});

test("caller-provided runtime and lifecycle remain authoritative", () => {
  let disposed = false;
  const runtime = { state: { openKeyedStore: () => "provided" } };
  const lifecycle = { signal: new AbortController().signal, onDispose() { disposed = true; } };
  const api = createCaptureApi({ runtime, lifecycle });
  assert.equal(api.runtime, runtime);
  assert.equal(api.lifecycle, lifecycle);
  assert.equal(api.runtime.state.openKeyedStore(), "provided");
  assert.equal(disposed, false);
  assert.equal(api.lifecycle.signal.aborted, false);
});

test("capture modelAuth stays credential-free with fresh stores and lists", async () => {
  const api = createCaptureApi({
    env: { OPENAI_API_KEY: "synthetic-not-a-credential" },
    config: { models: { providers: { fixture: { apiKey: "synthetic-not-a-credential" } } } },
    secrets: { get() { throw new Error("capture must not look up secrets"); } },
  });
  const auth = api.runtime.modelAuth;
  const other = createCaptureApi().runtime.modelAuth;

  assert.equal(auth.resolveProviderIdForAuth("fixture-provider"), "fixture-provider");
  assert.equal(auth.isProviderApiKeyConfigured({ provider: "fixture", cfg: api.config }), false);
  assert.deepEqual(auth.ensureAuthProfileStore(), { version: 1, profiles: {} });
  auth.ensureAuthProfileStore().profiles.fixture = { apiKey: "synthetic-not-a-credential" };
  assert.deepEqual(auth.ensureAuthProfileStore(), { version: 1, profiles: {} });
  assert.deepEqual(other.ensureAuthProfileStore(), { version: 1, profiles: {} });
  for (const method of ["resolveAuthProfileOrder", "listProfilesForProvider"]) {
    assert.deepEqual(auth[method]({ provider: "fixture", cfg: api.config }), []);
    auth[method]({}).push("fixture");
    assert.deepEqual(auth[method]({}), []);
    assert.deepEqual(other[method]({}), []);
  }
  for (const method of ["getApiKeyForModel", "getRuntimeAuthForModel", "resolveApiKeyForProvider"]) {
    const result = auth[method]({ provider: "fixture", model: { provider: "fixture" }, cfg: api.config });
    assert.ok(result instanceof Promise, method);
    await assert.rejects(result, { message: "Model auth is unavailable in capture mocks" });
  }
});

test("capture modelAuth preserves explicitly supplied runtime identity", () => {
  const modelAuth = { resolveProviderIdForAuth: () => "custom-provider" };
  for (const runtime of [{ modelAuth }, {}]) {
    const api = createCaptureApi({ runtime });
    assert.equal(api.runtime, runtime);
    assert.equal(api.runtime.modelAuth, runtime.modelAuth);
  }
  assert.equal(createCaptureApi({ runtime: { modelAuth } }).runtime.modelAuth.resolveProviderIdForAuth(), "custom-provider");
});
