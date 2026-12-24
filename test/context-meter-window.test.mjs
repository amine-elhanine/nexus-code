// Context meter window resolution: after an app relaunch the composer meter
// must show the selected model's real context window, not a stale/failover
// snapshot persisted by an earlier run.
import assert from "node:assert/strict";
import test from "node:test";
import { resolveMeterContextWindow } from "../src/utils/modelEfforts.ts";

const provider = (extra = {}) => ({
  id: "prov_primary",
  provider: "custom",
  label: "TokenRouter",
  apiKey: "********",
  models: ["deepseek/deepseek-v4.1-flash-1214-free"],
  ...extra,
});

test("explicit stored provider window wins over a failover snapshot", () => {
  const p = provider({ modelContextWindows: { "deepseek/deepseek-v4.1-flash-1214-free": 1_048_576 } });
  const window = resolveMeterContextWindow({
    providerId: p.id,
    model: "deepseek/deepseek-v4.1-flash-1214-free",
    providerConfig: p,
    // Last run failed over to a 128k-window model and persisted that snapshot.
    contextUsage: { contextWindow: 131_072, providerId: "prov_zai", model: "GLM-4.7-Flash" },
  });
  assert.equal(window, 1_048_576);
});

test("snapshot from another model does not override the selected model's known window", () => {
  const window = resolveMeterContextWindow({
    providerId: "prov_primary",
    model: "deepseek-v4.1-flash",
    contextUsage: { contextWindow: 131_072, providerId: "prov_zai", model: "GLM-4.7-Flash" },
  });
  assert.equal(window, 1_048_576);
});

test("legacy un-stamped snapshot does not stick a stale 128k default", () => {
  const window = resolveMeterContextWindow({
    providerId: "prov_primary",
    model: "deepseek-v4.1-flash",
    contextUsage: { contextWindow: 128_000 },
  });
  assert.equal(window, 1_048_576);
});

test("snapshot stamped for the selected model is trusted (e.g. probed local window)", () => {
  const window = resolveMeterContextWindow({
    providerId: "prov_ollama",
    model: "my-local-model",
    contextUsage: { contextWindow: 32_768, providerId: "prov_ollama", model: "my-local-model" },
  });
  assert.equal(window, 32_768);
});

test("snapshot stamped by a different provider with the same model name is ignored", () => {
  const p = provider({
    id: "prov_b",
    modelContextWindows: { "deepseek/deepseek-v4.1-flash-1214-free": 1_048_576 },
  });
  const window = resolveMeterContextWindow({
    providerId: p.id,
    model: "deepseek/deepseek-v4.1-flash-1214-free",
    providerConfig: p,
    contextUsage: { contextWindow: 131_072, providerId: "prov_a", model: "deepseek/deepseek-v4.1-flash-1214-free" },
  });
  assert.equal(window, 1_048_576);
});

test("detected context window is used when config/snapshot are unavailable", () => {
  const window = resolveMeterContextWindow({
    providerId: "prov_x",
    model: "some-unknown-model",
    detectedContextWindow: 200_000,
    contextUsage: { contextWindow: 131_072, providerId: "prov_zai", model: "GLM-4.7-Flash" },
  });
  assert.equal(window, 200_000);
});

test("basename config entry is honoured for namespaced model ids", () => {
  const p = provider({ modelContextWindows: { "deepseek-v4.1-flash-1214-free": 1_048_576 } });
  const window = resolveMeterContextWindow({
    providerId: p.id,
    model: "deepseek/deepseek-v4.1-flash-1214-free",
    providerConfig: p,
    contextUsage: { contextWindow: 131_072, providerId: "prov_zai", model: "GLM-4.7-Flash" },
  });
  assert.equal(window, 1_048_576);
});

test("legacy snapshot is a last resort when nothing else knows the model", () => {
  const window = resolveMeterContextWindow({
    providerId: "prov_ollama",
    model: "my-local-model",
    contextUsage: { contextWindow: 32_768 },
  });
  assert.equal(window, 32_768);
});
