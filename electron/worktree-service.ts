import { promises as fs, existsSync } from "node:fs";
import path from "node:path";
import { boundedExecFile } from "./shell-subprocess.js";
import { getWorkspaceDiffFiles, type WorkspaceDiffFile } from "./diff-service.js";

const execFileAsync = boundedExecFile;

export type WorktreeInfo = {
  sessionId: string;
  worktreePath: string;
  branch: string;
  headCommit?: string;
  isActive: boolean;
};

export function getWorktreeBaseDir(projectRoot: string): string {
  return path.join(projectRoot, ".nexus", "worktrees");
}

export async function isGitRepo(projectRoot: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd: projectRoot,
      maxBuffer: 100_000,
    });
    return stdout.trim() === "true";
  } catch {
    return false;
  }
}

export async function getCurrentBranch(projectRoot: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: projectRoot,
      maxBuffer: 100_000,
    });
    return stdout.trim() || "main";
  } catch {
    return "main";
  }
}

export async function createSessionWorktree(
  projectRoot: string,
  sessionId: string,
  baseBranch?: string
): Promise<{ worktreePath: string; branch: string; isNew: boolean }> {
  const root = path.resolve(projectRoot);
  const isGit = await isGitRepo(root);
  if (!isGit) {
    throw new Error("Project is not a Git repository. Initialize git first to enable worktree isolation.");
  }

  const baseDir = getWorktreeBaseDir(root);
  await fs.mkdir(baseDir, { recursive: true });

  const safeSessionId = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const worktreePath = path.join(baseDir, `session-${safeSessionId}`);
  const branchName = `nexus/session-${safeSessionId}`;

  // If worktree directory already exists and is valid, return it
  if (existsSync(worktreePath)) {
    return { worktreePath, branch: branchName, isNew: false };
  }

  const defaultBase = baseBranch || (await getCurrentBranch(root));
  try {
    const rev = baseBranch ? `${defaultBase}^{commit}` : "HEAD";
    await execFileAsync("git", ["rev-parse", "--verify", rev], { cwd: root, maxBuffer: 100_000 });
  } catch {
    throw new Error("Git repository has no commits yet. Create an initial commit before enabling worktree isolation.");
  }

  // Check if branch already exists
  let branchExists = false;
  try {
    await execFileAsync("git", ["rev-parse", "--verify", branchName], { cwd: root, maxBuffer: 100_000 });
    branchExists = true;
  } catch {
    branchExists = false;
  }

  try {
    if (branchExists) {
      // Add worktree for existing branch
      await execFileAsync("git", ["worktree", "add", worktreePath, branchName], {
        cwd: root,
        maxBuffer: 2_000_000,
      });
    } else {
      // Add worktree with a new branch created from the base branch
      await execFileAsync("git", ["worktree", "add", "-b", branchName, worktreePath, defaultBase], {
        cwd: root,
        maxBuffer: 2_000_000,
      });
    }
    return { worktreePath, branch: branchName, isNew: true };
  } catch (error) {
    // If standard worktree add failed, cleanup directory if left in corrupted state
    if (existsSync(worktreePath)) {
      try {
        await fs.rm(worktreePath, { recursive: true, force: true });
      } catch { /* ignore */ }
    }
    throw new Error(`Failed to create worktree: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function getSessionWorktree(
  projectRoot: string,
  sessionId: string
): Promise<{ worktreePath: string; branch: string } | null> {
  const root = path.resolve(projectRoot);
  const safeSessionId = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const worktreePath = path.join(getWorktreeBaseDir(root), `session-${safeSessionId}`);
  const branchName = `nexus/session-${safeSessionId}`;

  if (existsSync(worktreePath)) {
    return { worktreePath, branch: branchName };
  }
  return null;
}

export async function listSessionWorktrees(projectRoot: string): Promise<WorktreeInfo[]> {
  const root = path.resolve(projectRoot);
  if (!(await isGitRepo(root))) return [];

  try {
    const { stdout } = await execFileAsync("git", ["worktree", "list", "--porcelain"], {
      cwd: root,
      maxBuffer: 2_000_000,
    });

    const worktrees: WorktreeInfo[] = [];
    const entries = stdout.split(/\r?\n\r?\n/).filter(Boolean);

    for (const entry of entries) {
      const lines = entry.split(/\r?\n/);
      let wtPath = "";
      let headCommit = "";
      let branch = "";

      for (const line of lines) {
        if (line.startsWith("worktree ")) wtPath = line.slice(9).trim();
        else if (line.startsWith("HEAD ")) headCommit = line.slice(5).trim();
        else if (line.startsWith("branch ")) branch = line.slice(7).replace("refs/heads/", "").trim();
      }

      if (wtPath && branch.startsWith("nexus/session-")) {
        const match = branch.match(/^nexus\/session-(.+)$/);
        const sessionId = match ? match[1] : path.basename(wtPath).replace(/^session-/, "");
        worktrees.push({
          sessionId,
          worktreePath: wtPath,
          branch,
          headCommit,
          isActive: existsSync(wtPath),
        });
      }
    }

    return worktrees;
  } catch {
    return [];
  }
}

export async function mergeWorktreeToMain(
  projectRoot: string,
  sessionId: string,
  commitMessage?: string
): Promise<{ success: boolean; mergedBranch: string; error?: string; conflictFiles?: string[] }> {
  const root = path.resolve(projectRoot);
  const safeSessionId = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const branchName = `nexus/session-${safeSessionId}`;
  const worktreePath = path.join(getWorktreeBaseDir(root), `session-${safeSessionId}`);

  const listConflicts = async (): Promise<string[]> => {
    try {
      const { stdout } = await execFileAsync("git", ["status", "--porcelain=v1"], { cwd: root, maxBuffer: 1_000_000 });
      return stdout
        .split(/\r?\n/)
        // All six porcelain conflict codes: UU AA DD AU UA DU UD.
        .filter((line) => /^(UU|AA|DD|AU|UA|DU|UD) /.test(line))
        .map((line) => line.slice(3).trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  };

  try {
    // 1. Commit any uncommitted changes in the worktree
    if (existsSync(worktreePath)) {
      await execFileAsync("git", ["add", "-A"], { cwd: worktreePath, maxBuffer: 1_000_000 });
      const status = (await execFileAsync("git", ["status", "--porcelain"], { cwd: worktreePath, maxBuffer: 500_000 })).stdout.trim();
      if (status) {
        const nameCheck = await execFileAsync("git", ["config", "--get", "user.name"], { cwd: worktreePath, maxBuffer: 50_000 }).catch(() => ({ stdout: "" }));
        if (!nameCheck.stdout.trim()) {
          await execFileAsync("git", ["config", "user.name", "nexus"], { cwd: worktreePath, maxBuffer: 50_000 }).catch(() => {});
        }
        const emailCheck = await execFileAsync("git", ["config", "--get", "user.email"], { cwd: worktreePath, maxBuffer: 50_000 }).catch(() => ({ stdout: "" }));
        if (!emailCheck.stdout.trim()) {
          await execFileAsync("git", ["config", "user.email", "nexus@local"], { cwd: worktreePath, maxBuffer: 50_000 }).catch(() => {});
        }
        const msg = commitMessage || `Nexus session ${sessionId} changes`;
        await execFileAsync("git", ["commit", "--no-gpg-sign", "-m", msg], { cwd: worktreePath, maxBuffer: 1_000_000 });
      }
    }

    // 2. Merge into active project root branch
    const targetBranch = await getCurrentBranch(root);
    await execFileAsync("git", ["merge", "--no-gpg-sign", branchName, "--no-ff", "-m", commitMessage || `Merge ${branchName} into ${targetBranch}`], {
      cwd: root,
      maxBuffer: 2_000_000,
    });

    return { success: true, mergedBranch: branchName };
  } catch (error) {
    const conflictFiles = await listConflicts();
    return {
      success: false,
      mergedBranch: branchName,
      error: error instanceof Error ? error.message : String(error),
      conflictFiles,
    };
  }
}

export async function abortWorktreeMerge(projectRoot: string): Promise<boolean> {
  const root = path.resolve(projectRoot);
  try {
    await execFileAsync("git", ["merge", "--abort"], { cwd: root, maxBuffer: 500_000 });
    return true;
  } catch {
    return false;
  }
}

export async function discardSessionWorktree(projectRoot: string, sessionId: string): Promise<boolean> {
  const root = path.resolve(projectRoot);
  const safeSessionId = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const worktreePath = path.join(getWorktreeBaseDir(root), `session-${safeSessionId}`);
  const branchName = `nexus/session-${safeSessionId}`;

  try {
    if (existsSync(worktreePath)) {
      try {
        await execFileAsync("git", ["worktree", "remove", "--force", worktreePath], {
          cwd: root,
          maxBuffer: 1_000_000,
        });
      } catch {
        // Fallback manually remove folder
        await fs.rm(worktreePath, { recursive: true, force: true });
        await execFileAsync("git", ["worktree", "prune"], { cwd: root, maxBuffer: 500_000 });
      }
    }

    // Delete the branch
    try {
      await execFileAsync("git", ["branch", "-D", branchName], { cwd: root, maxBuffer: 500_000 });
    } catch { /* ignore if already gone */ }

    return true;
  } catch {
    return false;
  }
}

export async function getSessionWorktreeDiff(projectRoot: string, sessionId: string): Promise<WorkspaceDiffFile[]> {
  const wt = await getSessionWorktree(projectRoot, sessionId);
  if (!wt || !existsSync(wt.worktreePath)) return [];
  return getWorkspaceDiffFiles(wt.worktreePath);
}
