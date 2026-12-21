// Provider catalog regression suite: the preconfigured providers the connect
// flow depends on, their default endpoints, seeded models/metadata, and the
// factory's default base-URL routing. Runs against compiled dist-electron.
import { mkdirScratch } from "./helpers/scratch.mjs";
import test from "node:test";
import assert from "node:assert/strict";

const { PROVIDERS, getProviderSeed, resolveModelContextWindow, resolveModelMaxOutput, findCatalogMatch, deriveEffortsFromEntry, lookupModelRecord, resolveModelEfforts } = await import("../dist-electron/providers.js");
const { createChatClient } = await import("../dist-electron/agentcore/llm/factory.js");

test("provider catalog: requested preconfigured providers exist with defaults", () => {
  const byId = new Map(PROVIDERS.map((p) => [p.id, p]));
  const required = [
    "openai", "anthropic", "google", "openrouter", "tokenrouter", "zai", "moonshot",
    "deepseek", "nvidia", "mimo", "minimax", "qwen",
  ];
  for (const id of required) {
    const def = byId.get(id);
    assert.ok(def, `missing provider ${id}`);
    assert.ok(def.label, `${id} needs a label`);
    assert.match(def.envKey || "", /^[A-Z0-9_]+$/, `${id} needs an env key name`);
    assert.match(def.defaultBaseUrl || "", /^https?:\/\//, `${id} needs a default base URL`);
  }
  // The user-facing names requested for Claude/Google show up in the labels.
  assert.match(byId.get("anthropic").label, /Claude/i);
  assert.match(byId.get("google").label, /Google/i);
  // Every built-in provider except the custom endpoint and resource-specific Azure has a default base URL.
  for (const def of PROVIDERS) {
    if (def.id === "custom" || def.id === "azure") continue;
    assert.match(def.defaultBaseUrl || "", /^https?:\/\//, `${def.id} needs a default base URL`);
  }
  // Provider ids are unique and the catalog keeps the common extras.
  assert.equal(byId.size, PROVIDERS.length, "provider ids must be unique");
  for (const extra of ["mistral", "groq", "xai", "together", "fireworks", "opencode-zen", "cerebras", "ollama", "azure", "custom"]) {
    assert.ok(byId.has(extra), `expected extra provider ${extra}`);
  }
  // Curated seed models (TokenRouter and custom stay empty on purpose).
  assert.ok(byId.get("openai").models.length > 0);
  assert.ok(byId.get("zai").models.includes("glm-5.4"));
  assert.ok(byId.get("moonshot").models.includes("kimi-k3"));
  assert.ok(byId.get("minimax").models.includes("MiniMax-M4"));
  assert.ok(byId.get("qwen").models.includes("qwen4-max"));
  assert.ok(byId.get("nvidia").models.some((m) => m.includes("nemotron")));
  assert.equal(byId.get("tokenrouter").models.length, 0);
  assert.equal(byId.get("custom").models.length, 0);
});

test("provider catalog: seeds default models with known efforts/context/output metadata", () => {
  const byId = new Map(PROVIDERS.map((p) => [p.id, p]));

  const openaiSeed = getProviderSeed(byId.get("openai"));
  assert.deepEqual(openaiSeed.models, byId.get("openai").models);
  assert.deepEqual(openaiSeed.modelEfforts["gpt-5.5"], ["none", "low", "medium", "high"]);
  assert.equal(openaiSeed.modelContextWindows["gpt-5.5"], 256_000);
  assert.equal(openaiSeed.modelMaxOutputs["gpt-5.5"], 65_536);

  const nvidiaSeed = getProviderSeed(byId.get("nvidia"));
  assert.equal(nvidiaSeed.modelContextWindows["nvidia/nemotron-3-ultra-550b-a55b"], 262_144);
  assert.equal(resolveModelContextWindow("nvidia", "nvidia/nemotron-3-ultra-550b-a55b", undefined, byId.get("nvidia")), 262_144);

  const qwenSeed = getProviderSeed(byId.get("qwen"));
  assert.equal(qwenSeed.modelContextWindows["qwen4-max"], 1_000_000);
  assert.equal(qwenSeed.modelMaxOutputs["qwen4-max"], 131_072);

  const mmSeed = getProviderSeed(byId.get("minimax"));
  assert.equal(mmSeed.modelContextWindows["MiniMax-M4"], 1_048_576, "lookup is case-insensitive via basename");
  assert.ok(resolveModelMaxOutput("minimax", "MiniMax-M4") > 0);

  const deepseekSeed = getProviderSeed(byId.get("deepseek"));
  assert.deepEqual(deepseekSeed.modelEfforts["deepseek-reasoner"], ["low", "medium", "high"]);
  assert.equal(deepseekSeed.modelContextWindows["deepseek-v4-pro"], 1_048_576);

  // Empty catalog providers seed nothing (custom/tokenrouter).
  assert.deepEqual(getProviderSeed(byId.get("tokenrouter")).models, []);
});

test("provider catalog: factory routes every preconfigured provider at its default base URL", async () => {
  const byId = new Map(PROVIDERS.map((p) => [p.id, p]));
  const expectedPath = {
    openai: "https://api.openai.com/v1/chat/completions",
    openrouter: "https://openrouter.ai/api/v1/chat/completions",
    tokenrouter: "https://api.tokenrouter.com/v1/chat/completions",
    deepseek: "https://api.deepseek.com/v1/chat/completions",
    zai: "https://api.z.ai/api/paas/v4/chat/completions",
    moonshot: "https://api.moonshot.ai/v1/chat/completions",
    nvidia: "https://integrate.api.nvidia.com/v1/chat/completions",
    mimo: "https://api.xiaomimimo.com/v1/chat/completions",
    minimax: "https://api.minimax.io/v1/chat/completions",
    qwen: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions",
    mistral: "https://api.mistral.ai/v1/chat/completions",
    groq: "https://api.groq.com/openai/v1/chat/completions",
    xai: "https://api.x.ai/v1/chat/completions",
    together: "https://api.together.xyz/v1/chat/completions",
    fireworks: "https://api.fireworks.ai/inference/v1/chat/completions",
    cerebras: "https://api.cerebras.ai/v1/chat/completions",
    "opencode-zen": "https://opencode.ai/zen/v1/chat/completions",
    ollama: "http://127.0.0.1:11434/v1/chat/completions",
  };

  const realFetch = globalThis.fetch;
  try {
    for (const [id, expectedUrl] of Object.entries(expectedPath)) {
      const captured = [];
      globalThis.fetch = async (url) => {
        captured.push(String(url));
        return new Response(JSON.stringify({ error: { message: "unauthorized" } }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      };
      const def = byId.get(id);
      assert.ok(def, `missing provider ${id}`);
      // No explicit baseUrl: the factory must use the provider's built-in default.
      const client = await createChatClient({ provider: id, apiKey: "test-key" }, "test-model");
      try {
        for await (const _event of client.stream({ messages: [{ role: "user", content: "hi" }] })) { /* unreachable */ }
      } catch { /* expected 401 */ }
      assert.equal(captured[0], expectedUrl, `${id} should call its default endpoint`);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("provider catalog: discovery matcher handles routing suffixes, org prefixes and dated local IDs", () => {
  const catalog = [
    { id: "minimax/minimax-m3", context_length: 1_048_576, top_provider: { max_completion_tokens: 512_000 }, reasoning: { mandatory: false } },
    { id: "deepseek/deepseek-v4.1-flash-1214", context_length: 1_048_576, top_provider: { max_completion_tokens: 393_216 }, reasoning: { supported_efforts: ["max", "high", "low", "none"] } },
    { id: "deepseek/deepseek-v4.1-flash", context_length: 1_048_576, reasoning: { supported_efforts: ["max", "high", "low", "none"] } },
    { id: "nvidia/nemotron-3.5-super-vl", context_length: 1_048_576, reasoning: { mandatory: false } },
    { id: "inclusionai/ling-3.0-flash", context_length: 262_144, reasoning: { mandatory: false, default_enabled: true } },
    { id: "z-ai/glm-5.3", context_length: 1_048_576, reasoning: { mandatory: true, supported_efforts: ["max", "high", "low"] } },
    { id: "z-ai/glm-5", context_length: 204_800, reasoning: { mandatory: false, default_enabled: true } },
    { id: "~z-ai/glm-latest", context_length: 999 },
    { id: "anthropic/claude-sonnet-4.6", context_length: 200_000 },
  ];

  // ":free" suffix → base catalog id
  assert.equal(findCatalogMatch(catalog, "minimax/minimax-m3:free")?.id, "minimax/minimax-m3");
  // "-free" suffix → exact dated id
  assert.equal(findCatalogMatch(catalog, "deepseek/deepseek-v4.1-flash-1214-free")?.id, "deepseek/deepseek-v4.1-flash-1214");
  // bare "-free" variant → separator-insensitive base match
  assert.equal(findCatalogMatch(catalog, "deepseek-v4.1-flash-free")?.id, "deepseek/deepseek-v4.1-flash");
  // local dated/size-suffixed id → shorter catalog family id (reverse prefix containment)
  assert.equal(findCatalogMatch(catalog, "nvidia/nemotron-3.5-super-vl-120b-a12b")?.id, "nvidia/nemotron-3.5-super-vl");
  // extra "-sante" variant → family prefix match
  assert.equal(findCatalogMatch(catalog, "inclusionai/ling-3.0-flash-sante:free")?.id, "inclusionai/ling-3.0-flash");
  // case-insensitive + org suffix
  assert.equal(findCatalogMatch(catalog, "GLM-5.3")?.id, "z-ai/glm-5.3");
  assert.equal(findCatalogMatch(catalog, "claude-sonnet-4-6")?.id, "anthropic/claude-sonnet-4.6");
  // exact ancestor beats unrelated longer names, and alias rows are last-resort
  assert.equal(findCatalogMatch(catalog, "glm-5")?.id, "z-ai/glm-5");
  assert.equal(findCatalogMatch([{ id: "~z-ai/glm-latest", context_length: 999 }], "glm-latest")?.id, "~z-ai/glm-latest");
  assert.equal(findCatalogMatch(catalog, "totally-unknown-model"), undefined);
});

test("provider catalog: effort derivation falls back to a ladder when only reasoning capability is advertised", () => {
  // Explicit supported_efforts wins and is returned verbatim.
  assert.deepEqual(deriveEffortsFromEntry({ reasoning: { supported_efforts: ["max", "high", "low"], mandatory: true } }), ["max", "high", "low"]);
  // Only reasoning capability (object or supported_parameters) → standard ladder.
  assert.deepEqual(deriveEffortsFromEntry({ reasoning: { mandatory: false }, supported_parameters: ["reasoning"] }), ["none", "low", "medium", "high"]);
  assert.deepEqual(deriveEffortsFromEntry({ supported_parameters: ["temperature", "reasoning_effort"] }), ["none", "low", "medium", "high"]);
  // Mandatory reasoning cannot be disabled → no "none".
  assert.deepEqual(deriveEffortsFromEntry({ reasoning: { mandatory: true }, supported_parameters: ["reasoning"] }), ["low", "medium", "high"]);
  // No reasoning signal → no efforts (standard model).
  assert.deepEqual(deriveEffortsFromEntry({ reasoning: null, supported_parameters: ["temperature"] }), []);
  assert.deepEqual(deriveEffortsFromEntry("plain-model-id"), []);

  // Catalog match + derivation end-to-end: model with only reasoning:{mandatory:false}
  const match = findCatalogMatch(
    [{ id: "z-ai/glm-5", reasoning: { mandatory: false, default_enabled: true }, supported_parameters: ["reasoning"] }],
    "glm-5"
  );
  assert.deepEqual(deriveEffortsFromEntry(match), ["none", "low", "medium", "high"]);
});

test("provider catalog: remote-metadata lookup is case- and variant-insensitive", () => {
  const record = {
    "GLM-4.7-Flash": 131_072,
    "nvidia/nemotron-3.5-super-vl": 1_048_576,
    "minimax/minimax-m3": 1_048_576,
  };
  assert.equal(lookupModelRecord(record, "glm-4.7-flash"), 131_072);
  assert.equal(lookupModelRecord(record, "GLM-4.7-Flash"), 131_072);
  assert.equal(lookupModelRecord(record, "nemotron-3.5-super-vl"), 1_048_576);
  assert.equal(lookupModelRecord(record, "minimax/minimax-m3:free"), 1_048_576);
  assert.equal(lookupModelRecord(record, "unknown-model"), undefined);

  // Family fallback for reasoning-capable models when catalog metadata is unavailable.
  assert.deepEqual(resolveModelEfforts("custom", "glm-5.4"), ["none", "low", "medium", "high"]);
  assert.deepEqual(resolveModelEfforts("custom", "kimi-k3"), ["none", "low", "medium", "high"]);
  assert.deepEqual(resolveModelEfforts("custom", "MiniMax-M4"), ["none", "low", "medium", "high"]);
  assert.deepEqual(resolveModelEfforts("custom", "qwen3.7-plus"), ["none", "low", "medium", "high"]);
  assert.deepEqual(resolveModelEfforts("custom", "deepseek-v4.1-flash-free"), ["none", "low", "medium", "high"]);
  // Non-reasoning families stay standard.
  assert.deepEqual(resolveModelEfforts("custom", "llama-3.3-70b-instruct"), []);
  assert.deepEqual(resolveModelEfforts("custom", "qwen3-coder"), []);
});

test("provider catalog: creating a connection persists seeded models + metadata", async () => {
  const scratch = await mkdirScratch("nexus-provider-catalog-");
  process.env.APPDATA = scratch;
  const { createProviderConnection, listProviders, setElectronShimForTesting } = await import("../dist-electron/store.js");
  setElectronShimForTesting({
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (value) => Buffer.from(`enc:${value}`),
      decryptString: (buffer) => buffer.toString().slice(4),
    },
  });
  try {
    const qwen = PROVIDERS.find((p) => p.id === "qwen");
    const seed = getProviderSeed(qwen);
    const created = await createProviderConnection({
      provider: "qwen",
      label: qwen.label,
      apiKey: "sk-test-key",
      baseUrl: qwen.defaultBaseUrl,
      ...seed,
    });
    assert.deepEqual(created.models, ["qwen4-max", "qwen3.7-plus", "qwen3.8-flash"]);
    assert.equal(created.modelContextWindows["qwen4-max"], 1_000_000);
    assert.equal(created.modelMaxOutputs["qwen4-max"], 131_072);
    assert.equal(created.baseUrl, "https://dashscope-intl.aliyuncs.com/compatible-mode/v1");
    assert.equal(created.enabled, true);

    const listed = (await listProviders()).find((p) => p.id === created.id);
    assert.ok(listed && listed.models.length === 3, "seeded models persist to the provider list");

    // A bare connection (no seed) still starts empty — custom/TokenRouter path.
    const bare = await createProviderConnection({ provider: "custom", label: "Local", apiKey: "", baseUrl: "http://127.0.0.1:1234/v1" });
    assert.deepEqual(bare.models, []);
    assert.equal(bare.modelEfforts, undefined);
  } finally {
    await import("node:fs/promises").then((fs) => fs.rm(scratch, { recursive: true, force: true }));
  }
});
