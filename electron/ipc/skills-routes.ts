// Configuration toggles + Skills IPC routes.
//
// Security note: skills:import sources must originate from a native dialog
// pick in this session — skills:import otherwise accepts any renderer-
// supplied path, which combined with skills:read is an arbitrary-file-copy-
// and-read primitive for a compromised renderer. The set is bounded and
// entries expire.

import { ipcMain, dialog } from "electron";
import path from "node:path";
import {
  getHooksConfig, getRulesConfig, getSkillsConfig, saveHooksConfig, saveRulesConfig, saveSkillsConfig,
  getHomeMemory, mutateHomeMemory,
} from "../store.js";
import {
  changeSkillScope, createSkill, deleteSkill, ensureSkillSourceDirs, importSkill, listAllSkills, openSkillsFolder,
  readSkillContent, setSkillModes,
} from "../skills-service.js";
import type { MainIpcContext } from "./context.js";
import { assertPayload, ConfigToggleSchema, SkillsImportSchema, SkillCreateSchema, SkillSetModesSchema, SkillChangeScopeSchema, SelfImproveLessonDeleteSchema, SelfImproveSkillPromoteSchema, SelfImproveSkillCandidateSchema, SkillsHubInstallSchema, SkillsHubInstallUrlSchema } from "./schemas.js";
import { listHubSkills, installHubSkill, installHubSkillFromUrl, searchRemoteHubSkills } from "../skills-hub-service.js";
import {
  applySkillPatchCandidate, deleteLesson, dismissSkillPatchCandidate, loadLessons, loadMemoryStats, loadSkillCandidates, loadSkillStats,
  promoteDraftSkill,
} from "../agent/self-improvement.js";
import { ensureHomeDir } from "../home-service.js";
import { consolidateMemory, countMemoryItems, MAX_HOME_MEMORY_ITEMS } from "../home-memory-service.js";
import { buildUserModel, formatUserModel } from "../user-model.js";
import { summarizeTelemetry } from "../agent/run-telemetry.js";

export function registerSkillsRoutes(ctx: MainIpcContext): void {
  ipcMain.handle("hooks:config:get", () => getHooksConfig());
  ipcMain.handle("hooks:config:save", (_event, config: { enabled: boolean }) => {
    assertPayload(ConfigToggleSchema, config, "hooks:config:save");
    return saveHooksConfig(config);
  });
  ipcMain.handle("rules:config:get", () => getRulesConfig());
  ipcMain.handle("rules:config:save", (_event, config: { enabled: boolean }) => {
    assertPayload(ConfigToggleSchema, config, "rules:config:save");
    return saveRulesConfig(config);
  });
  ipcMain.handle("skills:config:get", () => getSkillsConfig());
  ipcMain.handle("skills:config:save", (_event, config: { enabled: boolean }) => {
    assertPayload(ConfigToggleSchema, config, "skills:config:save");
    return saveSkillsConfig(config);
  });
  ipcMain.handle("skills:list", async () => {
    const projectRoot = ctx.active().projectRoot;
    await ensureSkillSourceDirs(projectRoot);
    return listAllSkills(projectRoot);
  });
  ipcMain.handle("skills:read", async (_event, skillPath: string) => readSkillContent(skillPath, ctx.active().projectRoot));
  // Import sources must originate from a native dialog pick in this session.
  // The set is bounded and entries expire.
  const dialogPickedSkillSources = new Map<string, number>();
  const rememberPickedSkillSources = (paths: string[]) => {
    const now = Date.now();
    for (const [key, at] of dialogPickedSkillSources) { if (now - at > 30 * 60_000) dialogPickedSkillSources.delete(key); }
    for (const p of paths.slice(0, 100)) dialogPickedSkillSources.set(path.resolve(p), now);
  };
  ipcMain.handle("skills:pick-file", async () => {
    const result = await dialog.showOpenDialog({ properties: ["openFile", "multiSelections"], filters: [{ name: "Skill file", extensions: ["md", "zip"] }] });
    const paths = result.canceled ? [] : result.filePaths;
    rememberPickedSkillSources(paths);
    return paths;
  });
  ipcMain.handle("skills:pick-folder", async () => {
    const result = await dialog.showOpenDialog({ properties: ["openDirectory", "multiSelections"] });
    const paths = result.canceled ? [] : result.filePaths;
    rememberPickedSkillSources(paths);
    return paths;
  });
  ipcMain.handle("skills:import", async (_event, input: { sourcePath: string; scope: "global" | "project" }) => {
    assertPayload(SkillsImportSchema, input, "skills:import");
    const pickedAt = dialogPickedSkillSources.get(path.resolve(String(input?.sourcePath || "")));
    if (!pickedAt || Date.now() - pickedAt > 30 * 60_000) {
      throw new Error("Import refused: the source path was not picked through the file dialog in this session. Use the Choose File / Choose Folder buttons, then import.");
    }
    const root = input.scope === "project" ? ctx.requireRoot() : (ctx.active().projectRoot || "");
    const res = await importSkill(root, input.sourcePath, input.scope);
    ctx.window()?.webContents.send("skills:changed");
    return res;
  });
  ipcMain.handle("skills:create", async (_event, input: { name: string; description?: string; scope: "global" | "project"; content?: string; modes?: string[] }) => {
    assertPayload(SkillCreateSchema, input, "skills:create");
    const root = input.scope === "project" ? ctx.requireRoot() : (ctx.active().projectRoot || "");
    const res = await createSkill(root, input);
    ctx.window()?.webContents.send("skills:changed");
    return res;
  });
  ipcMain.handle("skills:delete", async (_event, skillPath: string) => {
    await deleteSkill(skillPath, ctx.active().projectRoot);
    ctx.window()?.webContents.send("skills:changed");
  });
  ipcMain.handle("skills:set-modes", async (_event, input: { skillPath: string; modes: string[] }) => {
    assertPayload(SkillSetModesSchema, input, "skills:set-modes");
    const res = await setSkillModes(input.skillPath, input.modes, ctx.active().projectRoot);
    ctx.window()?.webContents.send("skills:changed");
    return res;
  });
  ipcMain.handle("skills:change-scope", async (_event, input: { skillPath: string; targetScope: "global" | "project" }) => {
    assertPayload(SkillChangeScopeSchema, input, "skills:change-scope");
    const res = await changeSkillScope(input.skillPath, input.targetScope, ctx.active().projectRoot);
    ctx.window()?.webContents.send("skills:changed");
    return res;
  });
  ipcMain.handle("skills:open-folder", async (_event, scope: "global" | "project") => {
    const root = scope === "project" ? ctx.requireRoot() : (ctx.active().projectRoot || "");
    return openSkillsFolder(scope, root);
  });
  ipcMain.handle("skills:hub:list", async () => {
    const root = ctx.active().projectRoot || "";
    return listHubSkills(root || null);
  });
  ipcMain.handle("skills:hub:search", async (_event, query: string) => {
    return searchRemoteHubSkills(typeof query === "string" ? query.slice(0, 200) : "");
  });
  ipcMain.handle("skills:hub:install", async (_event, input: { hubSkillId: string; scope?: "global" | "project" }) => {
    assertPayload(SkillsHubInstallSchema, input, "skills:hub:install");
    const root = input.scope === "project" ? ctx.requireRoot() : (ctx.active().projectRoot || "");
    const res = await installHubSkill(root, input);
    ctx.window()?.webContents.send("skills:changed");
    return res;
  });
  ipcMain.handle("skills:hub:install-url", async (_event, input: { url: string; scope?: "global" | "project" }) => {
    assertPayload(SkillsHubInstallUrlSchema, input, "skills:hub:install-url");
    const root = input.scope === "project" ? ctx.requireRoot() : (ctx.active().projectRoot || "");
    const res = await installHubSkillFromUrl(root, input);
    ctx.window()?.webContents.send("skills:changed");
    return res;
  });
  ipcMain.handle("self-improve:lessons:list", () => {
    const root = ctx.active().projectRoot;
    return root ? loadLessons(root) : [];
  });
  ipcMain.handle("self-improve:lessons:delete", (_event, input: { lessonId: string }) => {
    assertPayload(SelfImproveLessonDeleteSchema, input, "self-improve:lessons:delete");
    return deleteLesson(ctx.requireRoot(), input.lessonId);
  });
  ipcMain.handle("self-improve:telemetry:summary", () => {
    const root = ctx.active().projectRoot;
    return root
      ? summarizeTelemetry(root)
      : {
          totalRuns: 0,
          passedRuns: 0,
          failedRuns: 0,
          interruptedRuns: 0,
          undoneRuns: 0,
          totalRepairs: 0,
          totalCost: 0,
          totalTokens: 0,
          avgDurationMs: 0,
          avgToolCalls: 0,
          passRate: null,
          recent: [],
        };
  });
  ipcMain.handle("self-improve:skills:promote", async (_event, input: { skillPath: string }) => {
    assertPayload(SelfImproveSkillPromoteSchema, input, "self-improve:skills:promote");
    const res = await promoteDraftSkill(input.skillPath, ctx.active().projectRoot);
    ctx.window()?.webContents.send("skills:changed");
    return res;
  });
  // Insights root: the active Code project, or the Home data root when no
  // project is open (Home runs write skill telemetry under the Home root).
  const insightsRoot = async (): Promise<string> =>
    ctx.active().projectRoot || (await ensureHomeDir().catch(() => ""));
  ipcMain.handle("self-improve:skills:stats", async () => {
    const root = await insightsRoot();
    return root ? loadSkillStats(root) : [];
  });
  ipcMain.handle("self-improve:memory:stats", async () => {
    const root = await insightsRoot();
    return root ? loadMemoryStats(root) : [];
  });
  ipcMain.handle("self-improve:user-model:get", async () => {
    const memory = await getHomeMemory().catch(() => "");
    const homeRoot = await ensureHomeDir().catch(() => "");
    const stats = homeRoot ? await loadMemoryStats(homeRoot).catch(() => []) : [];
    const model = buildUserModel(memory, { stats });
    return { model, text: formatUserModel(model), memoryItems: countMemoryItems(memory), maxItems: MAX_HOME_MEMORY_ITEMS };
  });
  ipcMain.handle("self-improve:memory:consolidate", async () => {
    const beforeMemory = await getHomeMemory().catch(() => "");
    const before = countMemoryItems(beforeMemory);
    let merged = 0;
    let removed = 0;
    const memory = await mutateHomeMemory((current) => {
      const res = consolidateMemory(current, { maxItems: MAX_HOME_MEMORY_ITEMS });
      merged = res.merged;
      removed = res.removed;
      return res.memory;
    });
    return { memory, merged, removed, before, after: countMemoryItems(memory) };
  });
  ipcMain.handle("self-improve:skill-candidates:list", async () => {
    const root = await insightsRoot();
    return root ? loadSkillCandidates(root) : [];
  });
  ipcMain.handle("self-improve:skill-candidates:apply", async (_event, input: { id: string }) => {
    assertPayload(SelfImproveSkillCandidateSchema, input, "self-improve:skill-candidates:apply");
    const root = await insightsRoot();
    if (!root) throw new Error("No active workspace for skill insights.");
    const res = await applySkillPatchCandidate(root, input.id);
    ctx.window()?.webContents.send("skills:changed");
    return res;
  });
  ipcMain.handle("self-improve:skill-candidates:dismiss", async (_event, input: { id: string }) => {
    assertPayload(SelfImproveSkillCandidateSchema, input, "self-improve:skill-candidates:dismiss");
    const root = await insightsRoot();
    if (!root) throw new Error("No active workspace for skill insights.");
    return dismissSkillPatchCandidate(root, input.id);
  });
}
