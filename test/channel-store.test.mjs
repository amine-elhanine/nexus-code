// Channel store encryption + gateway bindings persistence + headless gateway
// daemon CLI checks. Uses a scratch user-data dir and a fake safeStorage shim
// so the real user's nexus-state.json is never touched.
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { mkdirScratch } from "./helpers/scratch.mjs";
import {
  setElectronShimForTesting,
  resetStoreCache,
  listChannels,
  saveChannels,
  saveAppSettings,
  getGatewayBindings,
  saveGatewayBindings,
} from "../dist-electron/store.js";

const execFileAsync = promisify(execFile);
const TEST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function channel(overrides = {}) {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    id: "channel_test_1",
    kind: "telegram",
    name: "Telegram",
    enabled: true,
    token: "123456:SUPER-SECRET-TOKEN",
    allowedChatIds: ["111", "222"],
    projectId: "proj-1",
    projectRoot: "C:\\repo",
    mode: "auto",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test("store: channel bot tokens are encrypted at rest, decrypted for main, and masked round-trips keep the token", async () => {
  const dir = await mkdirScratch("nexus-channel-store-");
  setElectronShimForTesting({
    app: { getPath: () => dir },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (value) => Buffer.from(`enc:${Buffer.from(value, "utf8").toString("base64")}`),
      decryptString: (buffer) => Buffer.from(buffer.toString("utf8").replace(/^enc:/, ""), "base64").toString("utf8"),
    },
  });
  try {
    await saveChannels([channel()]);
    const onDisk = JSON.parse(await fs.readFile(path.join(dir, "nexus-state.json"), "utf8"));
    assert.equal(onDisk.channels.length, 1);
    assert.match(onDisk.channels[0].token, /^safeStorage:v1:/);
    assert.equal(JSON.stringify(onDisk).includes("SUPER-SECRET-TOKEN"), false, "plaintext token must never land on disk");

    const loaded = await listChannels();
    assert.equal(loaded[0].token, "123456:SUPER-SECRET-TOKEN");

    // Defensive store-level masking: "********" keeps the existing token.
    await saveChannels([{ ...loaded[0], token: "********", name: "Renamed" }]);
    const afterMask = await listChannels();
    assert.equal(afterMask[0].token, "123456:SUPER-SECRET-TOKEN");
    assert.equal(afterMask[0].name, "Renamed");

    // A brand-new token replaces the stored one (and is re-encrypted).
    await saveChannels([{ ...afterMask[0], token: "999:NEW-TOKEN" }]);
    const replaced = await listChannels();
    assert.equal(replaced[0].token, "999:NEW-TOKEN");
    const onDisk2 = JSON.parse(await fs.readFile(path.join(dir, "nexus-state.json"), "utf8"));
    assert.equal(JSON.stringify(onDisk2).includes("NEW-TOKEN"), false);

    // Bindings persist alongside channels.
    await saveGatewayBindings({
      "channel_test_1|111": {
        channelId: "channel_test_1",
        chatId: "111",
        projectId: "proj-1",
        sessionId: "session_1",
        mode: "plan",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    });
    const bindings = await getGatewayBindings();
    assert.equal(bindings["channel_test_1|111"].sessionId, "session_1");
    assert.equal(bindings["channel_test_1|111"].mode, "plan");
  } finally {
    setElectronShimForTesting(null);
    resetStoreCache();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("store: unavailable safeStorage preserves encrypted channel tokens & memoryProvider key across unrelated persists, and re-entry clears stale ciphertext", async () => {
  const dir = await mkdirScratch("nexus-channel-preserve-");
  const workingShim = {
    app: { getPath: () => dir },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (value) => Buffer.from(`enc:${Buffer.from(value, "utf8").toString("base64")}`),
      decryptString: (buffer) => Buffer.from(buffer.toString("utf8").replace(/^enc:/, ""), "base64").toString("utf8"),
    },
  };
  const unavailableShim = {
    app: { getPath: () => dir },
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: () => { throw new Error("unavailable"); },
      decryptString: () => { throw new Error("unavailable"); },
    },
  };
  try {
    // 1. Persist encrypted channel token, appToken, and memoryProvider apiKey.
    resetStoreCache();
    setElectronShimForTesting(workingShim);
    await saveChannels([channel({ id: "ch_keep", kind: "slack", token: "xoxb-orig-token", appToken: "xapp-orig-token" })]);
    await saveAppSettings({ memoryProvider: { kind: "mem0", apiKey: "mem0-orig-key" } });
    const initialDisk = JSON.parse(await fs.readFile(path.join(dir, "nexus-state.json"), "utf8"));
    const origTokenCipher = initialDisk.channels[0].token;
    const origAppCipher = initialDisk.channels[0].appToken;
    const origMemCipher = initialDisk.appSettings.memoryProvider.apiKey;
    assert.match(origTokenCipher, /^safeStorage:v1:/);
    assert.match(origAppCipher, /^safeStorage:v1:/);
    assert.match(origMemCipher, /^safeStorage:v1:/);

    // 2. Simulate plain-Node daemon / unisolated process with unavailable safeStorage.
    resetStoreCache();
    setElectronShimForTesting(unavailableShim);
    const loadedPlain = await listChannels();
    assert.equal(loadedPlain[0].token, "");
    assert.equal(loadedPlain[0].appToken, "");
    // Trigger unrelated writes that re-persist nexus-state.json.
    await saveGatewayBindings({ "ch_keep|111": { channelId: "ch_keep", chatId: "111", mode: "auto", updatedAt: "2026-01-01T00:00:00.000Z" } });
    await saveAppSettings({ theme: "midnight" });

    const afterDaemonWrite = JSON.parse(await fs.readFile(path.join(dir, "nexus-state.json"), "utf8"));
    assert.equal(afterDaemonWrite.channels[0].token, origTokenCipher, "channel token ciphertext must survive plain-Node persist");
    assert.equal(afterDaemonWrite.channels[0].appToken, origAppCipher, "channel appToken ciphertext must survive plain-Node persist");
    assert.equal(afterDaemonWrite.appSettings.memoryProvider.apiKey, origMemCipher, "memoryProvider apiKey ciphertext must survive plain-Node persist");

    // 3. Re-enter a brand-new token under working safeStorage — clearFailedSecrets must let it replace the old ciphertext.
    setElectronShimForTesting(workingShim);
    await saveChannels([channel({ id: "ch_keep", kind: "slack", token: "xoxb-replaced-token", appToken: "xapp-replaced-token" })]);
    resetStoreCache();
    const reloaded = await listChannels();
    assert.equal(reloaded[0].token, "xoxb-replaced-token");
    assert.equal(reloaded[0].appToken, "xapp-replaced-token");
  } finally {
    setElectronShimForTesting(null);
    resetStoreCache();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("gateway daemon CLI: --help and --check work off a scratch APPDATA (store + env channel)", async () => {
  const scratch = await mkdirScratch("nexus-gateway-daemon-");
  const env = { ...process.env, APPDATA: scratch };
  delete env.NEXUS_TELEGRAM_BOT_TOKEN;
  delete env.NEXUS_TELEGRAM_ALLOWED_CHATS;
  delete env.NEXUS_GATEWAY_PROJECT_ID;
  delete env.NEXUS_GATEWAY_PROJECT_ROOT;
  delete env.NEXUS_GATEWAY_MODE;
  try {
    const help = await execFileAsync(process.execPath, ["scripts/gateway-daemon.mjs", "--help"], { cwd: TEST_ROOT, env, timeout: 60_000 });
    assert.match(help.stdout, /--check/);
    assert.match(help.stdout, /NEXUS_TELEGRAM_BOT_TOKEN/);

    const empty = await execFileAsync(process.execPath, ["scripts/gateway-daemon.mjs", "--check"], { cwd: TEST_ROOT, env, timeout: 60_000 });
    assert.match(empty.stdout, /No gateway channels configured/);

    const envChannel = await execFileAsync(process.execPath, ["scripts/gateway-daemon.mjs", "--check", "--json"], {
      cwd: TEST_ROOT,
      env: {
        ...env,
        NEXUS_TELEGRAM_BOT_TOKEN: "123:env-token",
        NEXUS_TELEGRAM_ALLOWED_CHATS: "111, 222",
        NEXUS_GATEWAY_PROJECT_ROOT: "C:\\repo",
        NEXUS_GATEWAY_MODE: "plan",
      },
      timeout: 60_000,
    });
    const parsed = JSON.parse(envChannel.stdout);
    assert.equal(parsed.channels.length, 1);
    assert.equal(parsed.channels[0].kind, "telegram");
    assert.equal(parsed.channels[0].hasToken, true);
    assert.equal(parsed.channels[0].allowedChats, 2);
    assert.equal(parsed.channels[0].projectRoot, "C:\\repo");
    assert.equal(parsed.channels[0].mode, "plan");

    // Running with no configured channels exits 1 with a clear message.
    await assert.rejects(
      () => execFileAsync(process.execPath, ["scripts/gateway-daemon.mjs"], { cwd: TEST_ROOT, env, timeout: 60_000 }),
      (error) => {
        assert.equal(error.code, 1);
        assert.match(String(error.stderr), /no channels configured/i);
        return true;
      },
    );
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
});
