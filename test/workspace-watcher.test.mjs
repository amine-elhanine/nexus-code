import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { mkdirScratch } from "./helpers/scratch.mjs";

const { WorkspaceWatcher, shouldIgnoreWatchPath } = await import(
  "../dist-electron/workspace-watcher.js"
);

function waitForEvent(events, predicate, timeoutMs = 4000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      const hit = events.find(predicate);
      if (hit) {
        resolve(hit);
        return;
      }
      if (Date.now() - started >= timeoutMs) {
        reject(new Error(`Timed out waiting for workspace change event (got ${events.length} events)`));
        return;
      }
      setTimeout(check, 25);
    };
    check();
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("shouldIgnoreWatchPath allows workspace files and key git metadata, ignores noise dirs", () => {
  assert.equal(shouldIgnoreWatchPath(""), false);
  assert.equal(shouldIgnoreWatchPath("src/index.ts"), false);
  assert.equal(shouldIgnoreWatchPath("./nested\\dir\\file.md"), false);
  assert.equal(shouldIgnoreWatchPath(".git/HEAD"), false);
  assert.equal(shouldIgnoreWatchPath(".git/index"), false);
  assert.equal(shouldIgnoreWatchPath(".git/refs/heads/main"), false);

  assert.equal(shouldIgnoreWatchPath("node_modules/pkg/index.js"), true);
  assert.equal(shouldIgnoreWatchPath("packages/app/node_modules/x.js"), true);
  assert.equal(shouldIgnoreWatchPath(".nexus/state.json"), true);
  assert.equal(shouldIgnoreWatchPath(".deepagents/cache.json"), true);
  assert.equal(shouldIgnoreWatchPath("dist/assets/app.js"), true);
  assert.equal(shouldIgnoreWatchPath("dist-electron/main.js"), true);
  assert.equal(shouldIgnoreWatchPath(".git/index.lock"), true);
  assert.equal(shouldIgnoreWatchPath(".git/objects/ab/cdef"), true);
  assert.equal(shouldIgnoreWatchPath(".git/logs/HEAD"), true);
});

test("WorkspaceWatcher emits debounced events for create/modify/delete and ignores noise paths", async (t) => {
  const root = await mkdirScratch("nexus-ws-watch-");
  const root2 = await mkdirScratch("nexus-ws-watch-2-");
  const events = [];
  const watcher = new WorkspaceWatcher((payload) => events.push(payload), {
    debounceMs: 60,
  });

  t.after(async () => {
    watcher.stop();
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
    await fs.rm(root2, { recursive: true, force: true }).catch(() => {});
  });

  watcher.watch(root);
  assert.equal(watcher.getWatchedRoot(), path.resolve(root));

  // Ignored dirs should not emit
  await fs.mkdir(path.join(root, "node_modules"), { recursive: true });
  await fs.writeFile(path.join(root, "node_modules", "a.js"), "ignored", "utf8");
  await fs.mkdir(path.join(root, ".nexus"), { recursive: true });
  await fs.writeFile(path.join(root, ".nexus", "x.json"), "{}", "utf8");
  await sleep(220);
  assert.equal(events.length, 0, "ignored directories must not trigger workspace:changed");

  // Create root file
  await fs.writeFile(path.join(root, "hello.txt"), "v1", "utf8");
  await waitForEvent(events, (e) => e.root === path.resolve(root) && e.paths.some((p) => p.includes("hello.txt")));

  // Create nested file
  events.length = 0;
  await fs.mkdir(path.join(root, "src"), { recursive: true });
  await fs.writeFile(path.join(root, "src", "app.ts"), "export const a = 1;", "utf8");
  await waitForEvent(events, (e) => e.paths.some((p) => p.includes("src/app.ts") || p.includes("app.ts")));

  // Modify file
  events.length = 0;
  await fs.writeFile(path.join(root, "src", "app.ts"), "export const a = 2;", "utf8");
  await waitForEvent(events, (e) => e.paths.some((p) => p.includes("src/app.ts") || p.includes("app.ts")));

  // Delete file
  events.length = 0;
  await fs.unlink(path.join(root, "hello.txt"));
  await waitForEvent(events, (e) => e.paths.some((p) => p.includes("hello.txt")));

  // Switching roots stops watching root and watches root2
  events.length = 0;
  watcher.watch(root2);
  assert.equal(watcher.getWatchedRoot(), path.resolve(root2));
  await fs.writeFile(path.join(root, "after-switch.txt"), "old", "utf8");
  await sleep(200);
  assert.equal(events.filter((e) => e.root === path.resolve(root)).length, 0);

  await fs.writeFile(path.join(root2, "new-root.txt"), "new", "utf8");
  await waitForEvent(events, (e) => e.root === path.resolve(root2) && e.paths.some((p) => p.includes("new-root.txt")));

  // stop() prevents further callbacks
  events.length = 0;
  watcher.stop();
  assert.equal(watcher.getWatchedRoot(), null);
  await fs.writeFile(path.join(root2, "after-stop.txt"), "nope", "utf8");
  await sleep(200);
  assert.equal(events.length, 0);
});
