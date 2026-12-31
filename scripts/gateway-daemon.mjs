#!/usr/bin/env node
// Headless Nexus omnichannel gateway daemon: connects chat platforms
// (Telegram) to the Nexus agent runtime without the Electron UI.
//
// Usage:
//   node scripts/gateway-daemon.mjs            # run until Ctrl+C
//   node scripts/gateway-daemon.mjs --check    # print configured channels and exit
//   node scripts/gateway-daemon.mjs --help
//
// Requires `npm run build:electron` (imports dist-electron). Uses the same
// nexus-state.json as the desktop app — do not run the desktop app and this
// daemon against the same state at the same time (two pollers would fight
// over Telegram updates and chat bindings).
//
// Headless tokens: stored channel tokens are encrypted with the OS keychain
// (unavailable in plain Node). Configure plaintext tokens, or export
// NEXUS_TELEGRAM_BOT_TOKEN (+ NEXUS_TELEGRAM_ALLOWED_CHATS="123,456",
// NEXUS_GATEWAY_PROJECT_ID or NEXUS_GATEWAY_PROJECT_ROOT, optional
// NEXUS_GATEWAY_MODE) to run an env-defined Telegram channel when the store
// has none.

import dns from "node:dns";
import net from "node:net";
import { parseArgs } from "node:util";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

try { dns.setDefaultResultOrder("ipv4first"); } catch { /* ignore */ }
try { net.setDefaultAutoSelectFamilyAttemptTimeout?.(1500); } catch { /* ignore */ }
process.env.NEXUS_HEADLESS_CDP ??= "1";

const here = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(here, "..", "dist-electron");
const distUrl = (file) => pathToFileURL(path.join(distDir, file)).href;

let mods;
try {
  const [store, gatewayMod, runnerMod, commandMod, approvalMod, lockMod] = await Promise.all([
    import(distUrl("store.js")),
    import(distUrl("gateway/gateway-service.js")),
    import(distUrl("gateway/gateway-runner.js")),
    import(distUrl("command-service.js")),
    import(distUrl("approval-service.js")),
    import(distUrl("daemon-lock.js")),
  ]);
  mods = { store, gatewayMod, runnerMod, commandMod, approvalMod, lockMod };
} catch (error) {
  process.stderr.write(
    `Could not load dist-electron modules (${error?.message || error}).\nRun "npm run build:electron" first.\n`,
  );
  process.exit(3);
}

const { listChannels, getGatewayBindings, saveGatewayBindings } = mods.store;
const { GatewayService, setActiveGatewayService } = mods.gatewayMod;
const { createGatewayRunner } = mods.runnerMod;
const { cancelCommandRun } = mods.commandMod;
const { cancelCommandApprovals } = mods.approvalMod;
const { acquireDaemonLock } = mods.lockMod;

const { values } = parseArgs({
  options: {
    check: { type: "boolean", default: false },
    json: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (values.help) {
  process.stdout.write(
    "Usage: node scripts/gateway-daemon.mjs [--check] [--json]\n" +
    "  (default)  Start configured channel adapters and wait (Ctrl+C stops)\n" +
    "  --check    Print configured channels and exit without connecting\n" +
    "  --json     Machine-readable output (with --check / run events)\n\n" +
    "Environment-only Telegram channel (used when the store has no channels):\n" +
    "  NEXUS_TELEGRAM_BOT_TOKEN, NEXUS_TELEGRAM_ALLOWED_CHATS=123,456,\n" +
    "  NEXUS_GATEWAY_PROJECT_ID or NEXUS_GATEWAY_PROJECT_ROOT, NEXUS_GATEWAY_MODE\n" +
    "Headless LLM provider keys: NEXUS_API_KEY (+ NEXUS_MODEL, NEXUS_BASE_URL, NEXUS_PROVIDER_KIND).\n",
  );
  process.exit(0);
}

function envChannel() {
  const token = String(process.env.NEXUS_TELEGRAM_BOT_TOKEN || "").trim();
  if (!token) return null;
  const allowedChatIds = String(process.env.NEXUS_TELEGRAM_ALLOWED_CHATS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const projectId = String(process.env.NEXUS_GATEWAY_PROJECT_ID || "").trim() || undefined;
  const projectRoot = String(process.env.NEXUS_GATEWAY_PROJECT_ROOT || "").trim() || undefined;
  const rawMode = String(process.env.NEXUS_GATEWAY_MODE || "auto").trim();
  const mode = ["plan", "ask", "auto", "full"].includes(rawMode) ? rawMode : "auto";
  const now = new Date().toISOString();
  return {
    id: "channel_env_telegram",
    kind: "telegram",
    name: "Telegram (environment)",
    enabled: true,
    token,
    allowedChatIds,
    ...(projectId ? { projectId } : {}),
    ...(projectRoot ? { projectRoot } : {}),
    mode,
    createdAt: now,
    updatedAt: now,
  };
}

let channels = await listChannels();
const usableStored = channels.filter((channel) => channel.enabled && String(channel.token || "").trim());
if (usableStored.length === 0) {
  const fromEnv = envChannel();
  if (fromEnv) channels = [...channels.filter((channel) => channel.id !== fromEnv.id), fromEnv];
}

const service = new GatewayService({
  store: { loadBindings: getGatewayBindings, saveBindings: saveGatewayBindings },
  runner: createGatewayRunner(),
  cancelRun: (sessionId) => {
    cancelCommandRun(sessionId);
    cancelCommandApprovals(sessionId);
  },
  logger: (message) => {
    if (!values.json) process.stderr.write(`${message}\n`);
  },
  onChanged: (status) => {
    if (values.json) {
      process.stdout.write(`${JSON.stringify({ type: "status", status })}\n`);
      return;
    }
    const parts = status.channels.map((channel) => {
      if (!channel.enabled) return `${channel.name}: disabled`;
      if (channel.running) return `${channel.name}: running${channel.botUsername ? ` (@${channel.botUsername})` : ""}`;
      return `${channel.name}: stopped${channel.error ? ` (${channel.error})` : ""}`;
    });
    process.stderr.write(`[gateway] ${parts.join(" | ") || "no channels configured"}\n`);
  },
  onRunFinished: (info) => {
    if (!values.json) return;
    process.stdout.write(`${JSON.stringify({ type: "run-finished", ...info })}\n`);
  },
});

if (values.check) {
  await service.ready();
  const summary = channels.map((channel) => ({
    id: channel.id,
    kind: channel.kind,
    name: channel.name,
    enabled: channel.enabled,
    hasToken: Boolean(channel.token),
    allowedChats: channel.allowedChatIds.length,
    projectId: channel.projectId,
    projectRoot: channel.projectRoot,
    mode: channel.mode,
  }));
  if (values.json) {
    process.stdout.write(`${JSON.stringify({ channels: summary }, null, 2)}\n`);
  } else if (!summary.length) {
    process.stdout.write("No gateway channels configured (add one in Settings → Channels or set NEXUS_TELEGRAM_BOT_TOKEN).\n");
  } else {
    for (const channel of summary) {
      process.stdout.write(
        `${channel.enabled ? "●" : "○"} ${channel.name} [${channel.id}] kind=${channel.kind} token=${channel.hasToken ? "set" : "missing"} chats=${channel.allowedChats} workspace=${channel.projectId || channel.projectRoot || "unset"} mode=${channel.mode}\n`,
      );
    }
  }
  process.exit(0);
}

setActiveGatewayService(service);

if (channels.length === 0) {
  process.stderr.write("[gateway] no channels configured — add one in Settings → Channels or set NEXUS_TELEGRAM_BOT_TOKEN.\n");
  process.exit(1);
}

const lockResult = await acquireDaemonLock("gateway", { owner: "gateway-daemon" });
if (!lockResult.acquired) {
  process.stderr.write(
    `[gateway] another gateway process (PID ${lockResult.holder?.pid ?? "unknown"}, owner=${lockResult.holder?.owner ?? "unknown"}) is already running. Stop it first.\n`,
  );
  process.exit(4);
}
const lockHandle = lockResult.handle;

let stopping = false;
function shutdown(signal) {
  if (stopping) process.exit(0);
  stopping = true;
  if (!values.json) process.stderr.write(`\n[gateway] ${signal} received — stopping…\n`);
  const force = setTimeout(() => process.exit(0), 1500);
  force.unref?.();
  void service.stop({ cancelRunning: true })
    .catch(() => undefined)
    .then(() => service.waitForIdle().catch(() => undefined))
    .then(() => lockHandle.release().catch(() => undefined))
    .finally(() => process.exit(0));
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

await service.ready();
await service.start(channels);
