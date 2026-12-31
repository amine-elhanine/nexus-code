// Workspace IPC routes — file listing/reading/writing, diff/revert, Undo
// checkpoints, git worktrees, artifacts, trajectories, and attachments.
// Every path-based handler funnels through ctx.requireRoot() so containment
// always applies to the ACTIVE project root.

import { ipcMain, dialog, app, shell } from "electron";
import crypto from "node:crypto";
import path from "node:path";
import { promises as fs } from "node:fs";
import {
  getWorkspaceDiffFiles, getWorkspaceGitStatus, restoreWorkspaceCheckpoint, revertAllWorkspaceChanges,
  revertWorkspaceFile, revertWorkspaceHunk, stageWorkspaceFile, unstageWorkspaceFile,
  stageAllWorkspaceChanges, unstageAllWorkspaceChanges, stageWorkspaceHunk, commitWorkspaceChanges,
  listGitBranches, checkoutGitBranch,
} from "../diff-service.js";
import { getWorkspaceGit, listWorkspaceFiles, readWorkspaceFile, readWorkspaceFileBase64, safePath, writeWorkspaceFile } from "../project-tools.js";
import { ensureGitRepo } from "../repo-service.js";
import { createSessionWorktree, getSessionWorktree, mergeWorktreeToMain, discardSessionWorktree, getSessionWorktreeDiff, isGitRepo } from "../worktree-service.js";
import { listArtifacts, getArtifact, updateArtifactStatus, type ArtifactStatus } from "../artifacts-service.js";
import { exportSessionTrajectory, readSessionTrajectory } from "../trajectory-service.js";
import { boundedExecFile } from "../shell-subprocess.js";
import { runProjectCommand } from "../command-service.js";
import { ATTACHMENT_EXT_BY_MIME, resolveAttachmentBytes } from "../attachment-utils.js";
import { clearCheckpoint, popCheckpoint } from "../checkpoint-stack.js";
import { getSession } from "../store.js";
import { recordUserFeedback } from "../agent/run-telemetry.js";
import { recordLessonOutcome, recordMemoryOutcome, recordSkillOutcome } from "../agent/self-improvement.js";
import { WorkspaceWatcher } from "../workspace-watcher.js";
import type { MainIpcContext } from "./context.js";
import {
  assertPayload, WorkspaceReadSchema, WorkspaceWriteSchema, WorkspaceCommandSchema, WorkspaceRevertHunkSchema,
  WorkspaceGitStageSchema, WorkspaceGitCommitSchema, WorkspaceGitCheckoutSchema,
  WorktreeMergeSchema, ArtifactUpdateStatusSchema, AttachmentSaveSchema, AttachmentReadSchema, TrajectoryExportSchema,
} from "./schemas.js";

const execFileAsync = boundedExecFile;

export async function resolveEffectiveRoot(ctx: MainIpcContext): Promise<string> {
  const root = ctx.requireRoot();
  const activeSessionId = ctx.active().sessionId;
  if (!activeSessionId) return root;
  const wt = await getSessionWorktree(root, activeSessionId).catch(() => null);
  return wt?.worktreePath || root;
}

let workspaceWatcher: WorkspaceWatcher | null = null;

function ensureWorkspaceWatcher(ctx: MainIpcContext): WorkspaceWatcher {
  if (!workspaceWatcher) {
    workspaceWatcher = new WorkspaceWatcher((payload) => {
      const win = ctx.window();
      if (win && !win.isDestroyed()) {
        win.webContents.send("workspace:changed", payload);
      }
    });
  }
  return workspaceWatcher;
}

export async function syncWorkspaceWatcher(ctx: MainIpcContext): Promise<string | null> {
  if (!ctx.active().projectRoot) {
    stopWorkspaceWatcher();
    return null;
  }
  const effectiveRoot = await resolveEffectiveRoot(ctx);
  ensureWorkspaceWatcher(ctx).watch(effectiveRoot);
  return effectiveRoot;
}

export function stopWorkspaceWatcher(): void {
  workspaceWatcher?.stop();
}

export function registerWorkspaceRoutes(ctx: MainIpcContext): void {
  ipcMain.handle("workspace:list", async () => listWorkspaceFiles(await resolveEffectiveRoot(ctx)));
  ipcMain.handle("workspace:watch", async () => syncWorkspaceWatcher(ctx));
  ipcMain.handle("workspace:read", async (_event, file: string) => {
    assertPayload(WorkspaceReadSchema, [file], "workspace:read");
    return readWorkspaceFile(await resolveEffectiveRoot(ctx), file);
  });
  // Base64 read for the file previewer (pptx/docx/xlsx/pdf/images) — the code
  // editor path above refuses binary content, this one serves it.
  ipcMain.handle("workspace:readBase64", async (_event, file: string) => {
    assertPayload(WorkspaceReadSchema, [file], "workspace:readBase64");
    return readWorkspaceFileBase64(await resolveEffectiveRoot(ctx), file);
  });
  ipcMain.handle("workspace:gitStatus", async () => getWorkspaceGitStatus(await resolveEffectiveRoot(ctx)));
  ipcMain.handle("workspace:downloadFile", async (_event, file: string) => {
    assertPayload(WorkspaceReadSchema, [file], "workspace:downloadFile");
    const root = await resolveEffectiveRoot(ctx);
    const source = safePath(root, file);
    const { canceled, filePath } = await dialog.showSaveDialog({
      defaultPath: path.basename(source),
      title: "Download file",
    });
    if (canceled || !filePath) return null;
    await fs.copyFile(source, filePath);
    return filePath;
  });
  ipcMain.handle("workspace:openFile", async (_event, file: string) => {
    assertPayload(WorkspaceReadSchema, [file], "workspace:openFile");
    const root = await resolveEffectiveRoot(ctx);
    const source = safePath(root, file);
    const errorMsg = await shell.openPath(source);
    if (errorMsg && typeof shell.showItemInFolder === "function") {
      shell.showItemInFolder(source);
    }
    return true;
  });
  ipcMain.handle("workspace:readHead", async (_event, file: string) => {
    assertPayload(WorkspaceReadSchema, [file], "workspace:readHead");
    const targetRoot = await resolveEffectiveRoot(ctx);
    const normalized = file.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!normalized || normalized.startsWith("-") || normalized.startsWith("/") || normalized.split("/").includes("..")) {
      return "";
    }
    try {
      const { stdout } = await execFileAsync("git", ["show", `HEAD:${normalized}`], { cwd: targetRoot, maxBuffer: 4_000_000 });
      // `git show HEAD:binary` dumps raw bytes into a UTF-8 string — the diff
      // view only wants text, so blank out anything with NUL bytes.
      if (stdout.includes("\u0000")) return "";
      return stdout;
    } catch {
      return "";
    }
  });
  ipcMain.handle("attachments:save", async (_event, payload: { data: string; filename?: string }) => {
    assertPayload(AttachmentSaveSchema, payload, "attachments:save");
    const attachmentsDir = path.join(app.getPath("userData"), "attachments");
    await fs.mkdir(attachmentsDir, { recursive: true });

    // Accept any data URL (images, PDFs, Office docs, TeX, …), not just
    // images. Extension prefers the original filename so .docx stays .docx
    // (mime sniffing alone can't distinguish Office containers); the data-URL
    // mime is the fallback. The hash covers raw bytes so identical uploads
    // dedupe to one file.
    let base64Data = payload.data;
    let mimeType = "application/octet-stream";
    const match = payload.data.match(/^data:([^;,]+)?(?:;[^;,=]+=[^;,]+)*;base64,([\s\S]+)$/);
    if (match) {
      mimeType = (match[1] || "application/octet-stream").toLowerCase();
      base64Data = match[2].replace(/\s/g, "");
    }
    const originalExt = (payload.filename?.split(".").pop() || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
    const mimeExt = ATTACHMENT_EXT_BY_MIME[mimeType];
    // Trust a sane filename extension first (docx/xlsx/pptx/tex/…); fall back
    // to the mime-derived one; never trust exotic suffixes on disk.
    const ext = /^[a-z0-9]{1,10}$/.test(originalExt) && originalExt !== "bin"
      ? originalExt === "jpeg" ? "jpg" : originalExt
      : mimeExt || "bin";
    const buffer = Buffer.from(base64Data, "base64");
    if (!buffer.length) throw new Error("Attachment is empty.");
    if (buffer.length > 25 * 1024 * 1024) throw new Error("Attachment is larger than 25 MB.");
    const hash = crypto.createHash("sha256").update(buffer).digest("hex").slice(0, 16);
    const safeBase = (payload.filename || "attachment").split(/[\\/]/).pop()!.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 60) || "attachment";
    const fileName = `${hash}-${safeBase.includes(".") ? safeBase : `${safeBase}.${ext}`}`;
    const normalizedName = fileName.toLowerCase().endsWith(`.${ext}`) ? fileName : `${fileName}.${ext}`;
    const filePath = path.join(attachmentsDir, normalizedName);
    await fs.writeFile(filePath, buffer);
    return { fileName: normalizedName, filePath, url: `nexus-attachment://${normalizedName}`, mimeType };
  });
  // Raw bytes for previewing an attachment in-app (same IPC pattern as
  // home:readFile for generated artifacts — never depends on custom-scheme
  // fetch from the renderer, which images don't need but documents do).
  ipcMain.handle("attachments:read", async (_event, attachmentUrl: string) => {
    assertPayload(AttachmentReadSchema, [attachmentUrl], "attachments:read");
    const { buffer, fileName, mimeType } = await resolveAttachmentBytes(String(attachmentUrl || ""));
    return { base64: buffer.toString("base64"), fileName, mimeType, size: buffer.length };
  });
  ipcMain.handle("workspace:write", async (_event, file: string, content: string) => {
    assertPayload(WorkspaceWriteSchema, [file, content], "workspace:write");
    return writeWorkspaceFile(await resolveEffectiveRoot(ctx), file, content);
  });
  ipcMain.handle("workspace:diff", async () => {
    const root = ctx.requireRoot();
    const activeSessionId = ctx.active().sessionId;
    const wt = activeSessionId ? await getSessionWorktree(root, activeSessionId) : null;
    return getWorkspaceDiffFiles(wt?.worktreePath || root);
  });
  ipcMain.handle("workspace:git", async () => getWorkspaceGit(await resolveEffectiveRoot(ctx)));
  ipcMain.handle("workspace:command", async (_event, command: string) => {
    assertPayload(WorkspaceCommandSchema, [command], "workspace:command");
    const { getProject } = await import("../store.js");
    const activeProjectId = ctx.active().projectId;
    const project = activeProjectId ? await getProject(activeProjectId) : null;
    if (!project) throw new Error("Active project not found.");
    const result = await runProjectCommand(project, command, undefined, { requireApproval: true });
    return result.output || "Command completed successfully.";
  });

  ipcMain.handle("workspace:revert-file", async (_event, file: string) => {
    assertPayload(WorkspaceReadSchema, [file], "workspace:revert-file");
    const root = ctx.requireRoot();
    const activeSessionId = ctx.active().sessionId;
    const wt = activeSessionId ? await getSessionWorktree(root, activeSessionId) : null;
    return revertWorkspaceFile(wt?.worktreePath || root, file);
  });
  ipcMain.handle("workspace:revert-hunk", async (_event, file: string, hunkHeader: string) => {
    assertPayload(WorkspaceRevertHunkSchema, [file, hunkHeader], "workspace:revert-hunk");
    const root = ctx.requireRoot();
    const activeSessionId = ctx.active().sessionId;
    const wt = activeSessionId ? await getSessionWorktree(root, activeSessionId) : null;
    return revertWorkspaceHunk(wt?.worktreePath || root, file, hunkHeader);
  });
  ipcMain.handle("workspace:revert-all", async () => {
    const root = ctx.requireRoot();
    const activeSessionId = ctx.active().sessionId;
    const wt = activeSessionId ? await getSessionWorktree(root, activeSessionId) : null;
    return revertAllWorkspaceChanges(wt?.worktreePath || root);
  });
  ipcMain.handle("workspace:stage-file", async (_event, file: string) => {
    assertPayload(WorkspaceGitStageSchema, [file], "workspace:stage-file");
    const root = ctx.requireRoot();
    const activeSessionId = ctx.active().sessionId;
    const wt = activeSessionId ? await getSessionWorktree(root, activeSessionId) : null;
    return stageWorkspaceFile(wt?.worktreePath || root, file);
  });
  ipcMain.handle("workspace:unstage-file", async (_event, file: string) => {
    assertPayload(WorkspaceGitStageSchema, [file], "workspace:unstage-file");
    const root = ctx.requireRoot();
    const activeSessionId = ctx.active().sessionId;
    const wt = activeSessionId ? await getSessionWorktree(root, activeSessionId) : null;
    return unstageWorkspaceFile(wt?.worktreePath || root, file);
  });
  ipcMain.handle("workspace:stage-all", async () => {
    const root = ctx.requireRoot();
    const activeSessionId = ctx.active().sessionId;
    const wt = activeSessionId ? await getSessionWorktree(root, activeSessionId) : null;
    return stageAllWorkspaceChanges(wt?.worktreePath || root);
  });
  ipcMain.handle("workspace:unstage-all", async () => {
    const root = ctx.requireRoot();
    const activeSessionId = ctx.active().sessionId;
    const wt = activeSessionId ? await getSessionWorktree(root, activeSessionId) : null;
    return unstageAllWorkspaceChanges(wt?.worktreePath || root);
  });
  ipcMain.handle("workspace:stage-hunk", async (_event, file: string, hunkHeader: string) => {
    assertPayload(WorkspaceRevertHunkSchema, [file, hunkHeader], "workspace:stage-hunk");
    const root = ctx.requireRoot();
    const activeSessionId = ctx.active().sessionId;
    const wt = activeSessionId ? await getSessionWorktree(root, activeSessionId) : null;
    return stageWorkspaceHunk(wt?.worktreePath || root, file, hunkHeader);
  });
  ipcMain.handle("workspace:commit", async (_event, payload: { message: string; stageAllIfEmpty?: boolean }) => {
    assertPayload(WorkspaceGitCommitSchema, payload, "workspace:commit");
    const root = ctx.requireRoot();
    const activeSessionId = ctx.active().sessionId;
    const wt = activeSessionId ? await getSessionWorktree(root, activeSessionId) : null;
    return commitWorkspaceChanges(wt?.worktreePath || root, payload.message, { stageAllIfEmpty: payload.stageAllIfEmpty });
  });
  ipcMain.handle("workspace:branches", async () => {
    const root = ctx.requireRoot();
    const activeSessionId = ctx.active().sessionId;
    const wt = activeSessionId ? await getSessionWorktree(root, activeSessionId) : null;
    return listGitBranches(wt?.worktreePath || root);
  });
  ipcMain.handle("workspace:checkout", async (_event, payload: { branch: string; createNew?: boolean }) => {
    assertPayload(WorkspaceGitCheckoutSchema, payload, "workspace:checkout");
    const root = ctx.requireRoot();
    const activeSessionId = ctx.active().sessionId;
    const wt = activeSessionId ? await getSessionWorktree(root, activeSessionId) : null;
    return checkoutGitBranch(wt?.worktreePath || root, payload.branch, Boolean(payload.createNew));
  });
  ipcMain.handle("checkpoint:restore", async (_event, checkpointId: string) => {
    const root = ctx.requireRoot();
    const active = ctx.active();
    const wt = active.sessionId ? await getSessionWorktree(root, active.sessionId) : null;
    const ok = await restoreWorkspaceCheckpoint(wt?.worktreePath || root, checkpointId);
    if (ok && active.sessionId) {
      const telemetryRoot = wt?.worktreePath || root;
      try {
        const { appliedLessonIds, skillsLoaded, factsApplied } = await recordUserFeedback(telemetryRoot, active.sessionId, "undone");
        if (appliedLessonIds.length > 0) {
          await recordLessonOutcome(telemetryRoot, appliedLessonIds, "undone");
        }
        if (skillsLoaded.length > 0) {
          await recordSkillOutcome(telemetryRoot, skillsLoaded, "undone");
        }
        if (factsApplied.length > 0) {
          await recordMemoryOutcome(telemetryRoot, factsApplied, "undone");
        }
      } catch { /* feedback telemetry is best-effort */ }
    }
    // Multi-level Undo: popping here keeps checkpointId/checkpointIds in sync
    // so each click steps one run further back without renderer bookkeeping.
    try {
      if (active.projectId && active.sessionId) await popCheckpoint(active.projectId, active.sessionId, wt?.worktreePath || root, checkpointId);
    } catch { /* restore already succeeded */ }
    return ok;
  });
  ipcMain.handle("checkpoint:clear", async () => {
    const root = ctx.requireRoot();
    const active = ctx.active();
    if (!active.projectId || !active.sessionId) return false;
    const wt = active.sessionId ? await getSessionWorktree(root, active.sessionId) : null;
    const session = await getSession(active.projectId, active.sessionId);
    await clearCheckpoint(active.projectId, active.sessionId, wt?.worktreePath || root, session?.checkpointId);
    return true;
  });
  ipcMain.handle("project:ensure-repo", async () => {
    return ensureGitRepo(ctx.requireRoot());
  });

  // Worktree IPC handlers
  ipcMain.handle("worktree:create", async (_event, sessionId: string) => {
    const root = ctx.requireRoot();
    const res = await createSessionWorktree(root, sessionId);
    void syncWorkspaceWatcher(ctx).catch(() => {});
    return res;
  });
  ipcMain.handle("worktree:status", async (_event, sessionId: string) => {
    const root = ctx.requireRoot();
    const wt = await getSessionWorktree(root, sessionId);
    const isGit = await isGitRepo(root);
    return { isGit, worktree: wt };
  });
  ipcMain.handle("worktree:merge", async (_event, sessionId: string, commitMessage?: string) => {
    assertPayload(WorktreeMergeSchema, [sessionId, commitMessage], "worktree:merge");
    const root = ctx.requireRoot();
    const res = await mergeWorktreeToMain(root, sessionId, commitMessage);
    void syncWorkspaceWatcher(ctx).catch(() => {});
    return res;
  });
  ipcMain.handle("worktree:abort-merge", async (_event, sessionId?: string) => {
    const root = ctx.requireRoot();
    const { abortWorktreeMerge, getSessionWorktree } = await import("../worktree-service.js");
    // Only abort when the calling session actually owns a worktree here — a
    // bare abort would also kill a merge the user started manually in a terminal.
    if (sessionId) {
      const wt = await getSessionWorktree(root, sessionId);
      if (!wt?.worktreePath) return false;
    }
    return abortWorktreeMerge(root);
  });
  ipcMain.handle("worktree:discard", async (_event, sessionId: string) => {
    const root = ctx.requireRoot();
    const res = await discardSessionWorktree(root, sessionId);
    void syncWorkspaceWatcher(ctx).catch(() => {});
    return res;
  });
  ipcMain.handle("worktree:diff", async (_event, sessionId: string) => {
    const root = ctx.requireRoot();
    return getSessionWorktreeDiff(root, sessionId);
  });

  // Artifacts IPC handlers
  ipcMain.handle("artifacts:list", async (_event, sessionId: string) => {
    const root = ctx.requireRoot();
    return listArtifacts(root, sessionId);
  });
  ipcMain.handle("artifacts:get", async (_event, sessionId: string, filename: string) => {
    const root = ctx.requireRoot();
    return getArtifact(root, sessionId, filename);
  });
  ipcMain.handle("artifacts:update-status", async (_event, sessionId: string, filename: string, status: ArtifactStatus) => {
    assertPayload(ArtifactUpdateStatusSchema, [sessionId, filename, status], "artifacts:update-status");
    const root = ctx.requireRoot();
    return updateArtifactStatus(root, sessionId, filename, status);
  });

  // Trajectory IPC handler
  ipcMain.handle("trajectory:get", async (_event, sessionId: string) => {
    const root = ctx.requireRoot();
    return readSessionTrajectory(root, sessionId);
  });
  ipcMain.handle("trajectory:export", async (_event, input: { sessionId: string; format?: "jsonl.gz" | "json" | "json.gz" | "summary" }) => {
    assertPayload(TrajectoryExportSchema, input, "trajectory:export");
    const root = ctx.requireRoot();
    const exported = await exportSessionTrajectory(root, input.sessionId, { format: input.format });
    // Buffers cross IPC as Uint8Array/Buffer; the renderer converts to a Blob.
    return exported;
  });
}
