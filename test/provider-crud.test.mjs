import { mkdirScratch } from "./helpers/scratch.mjs";
// Granular provider CRUD: the key can only change through updateProviderKey,
// and connection/model edits can never touch it (the whole-record save path
// that lost keys is gone). Runs against a scratch APPDATA. A fake safeStorage
// shim is injected so disk assertions prove keys are ENCRYPTED at rest, never
// plaintext.
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";

test("provider CRUD: key survives every edit path except explicit key update", async () => {
  const scratch = await mkdirScratch("nexus-providers-");
  process.env.APPDATA = scratch;
  const {
    createProviderConnection, updateProviderConnection, updateProviderKey, setProviderEnabled,
    addProviderModels, updateProviderModel, removeProviderModel, listProviders,
    setElectronShimForTesting,
  } = await import("../dist-electron/store.js");
  setElectronShimForTesting({ safeStorage: { isEncryptionAvailable: () => true, encryptString: (value) => Buffer.from(`enc:${value}`), decryptString: (buffer) => buffer.toString().slice(4) } });
  try {
    // Create: connection only, models start empty, enabled by default.
    const created = await createProviderConnection({ provider: "openai", label: "OpenAI", apiKey: "sk-live-123", baseUrl: "https://api.openai.com/v1" });
    assert.equal(created.models.length, 0, "models are added individually after creation");
    assert.equal(created.enabled, true);
    assert.equal(created.apiKey, "sk-live-123");

    // Edit connection (label/baseUrl): key and models untouched.
    const afterMeta = await updateProviderConnection(created.id, { baseUrl: "https://proxy.example.com/v1" });
    assert.equal(afterMeta.apiKey, "sk-live-123", "connection edit must not touch the key");
    assert.equal(afterMeta.baseUrl, "https://proxy.example.com/v1");

    // Model ops: add (dedupe + optional supervisor flag), rename carries endpoint + supervisor flag, remove clears both.
    await addProviderModels(created.id, ["gpt-5.5", "gpt-5.5-mini"]);
    const duped = await addProviderModels(created.id, ["gpt-5.5", " o3 "]);
    assert.deepEqual(duped.models, ["gpt-5.5", "gpt-5.5-mini", "o3"], "models dedupe and trim");
    assert.deepEqual(duped.supervisorModels, [], "models added without supervisor flag do not enter supervisorModels");

    const supAdded = await addProviderModels(created.id, [" o3 "], undefined, undefined, undefined, true);
    assert.deepEqual(supAdded.supervisorModels, ["o3"], "checked models enter supervisorModels");

    const withEndpoint = await updateProviderModel(created.id, "o3", { endpoint: "responses" });
    assert.equal(withEndpoint.modelEndpoints?.o3, "responses");
    const renamed = await updateProviderModel(created.id, "o3", { newName: "o4-mini" });
    assert.ok(renamed.models.includes("o4-mini") && !renamed.models.includes("o3"));
    assert.equal(renamed.modelEndpoints?.["o4-mini"], "responses", "endpoint override follows the rename");
    assert.equal(renamed.modelEndpoints?.o3, undefined);
    assert.deepEqual(renamed.supervisorModels, ["o4-mini"], "supervisor flag follows the rename");

    const toggledSup = await updateProviderModel(created.id, "gpt-5.5", { supervisor: true });
    assert.deepEqual(toggledSup.supervisorModels, ["o4-mini", "gpt-5.5"]);
    const uncheckedSup = await updateProviderModel(created.id, "gpt-5.5", { supervisor: false });
    assert.deepEqual(uncheckedSup.supervisorModels, ["o4-mini"]);

    const afterRemove = await removeProviderModel(created.id, "o4-mini");
    assert.ok(!afterRemove.models.includes("o4-mini"));
    assert.equal(afterRemove.modelEndpoints?.["o4-mini"], undefined, "override cleared with the model");
    assert.deepEqual(afterRemove.supervisorModels, [], "supervisor flag cleared with removed model");
    assert.equal(afterRemove.apiKey, "sk-live-123", "model ops must not touch the key");

    // Enable/disable.
    const disabled = await setProviderEnabled(created.id, false);
    assert.equal(disabled.enabled, false);
    const enabled = await setProviderEnabled(created.id, true);
    assert.equal(enabled.enabled, true);
    assert.equal(enabled.apiKey, "sk-live-123");

    // Explicit key replacement â€” the only path that changes the key.
    const rekeyed = await updateProviderKey(created.id, "sk-rotated-456");
    assert.equal(rekeyed.apiKey, "sk-rotated-456");
    await assert.rejects(() => updateProviderKey(created.id, "  "), "empty key replacement is rejected");

    // Everything persisted to disk â€” encrypted, never plaintext.
    const stateFile = path.join(scratch, "nexus", "nexus-state.json");
    const onDisk = JSON.parse(await fs.readFile(stateFile, "utf8"));
    const diskProvider = onDisk.providers.find((p) => p.id === created.id);
    assert.ok(diskProvider.apiKey.startsWith("safeStorage:v1:"), "persisted key must be encrypted, got plain text");
    assert.ok(!JSON.stringify(onDisk).includes("sk-rotated-456"), "raw key must not appear anywhere in the state file");
    assert.deepEqual(diskProvider.models, ["gpt-5.5", "gpt-5.5-mini"]);
    assert.equal(diskProvider.enabled, true);

    const list = await listProviders();
    assert.equal(list.find((p) => p.id === created.id)?.models.length, 2);
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
});
