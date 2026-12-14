import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Mirror uncommitted tracked and untracked workspace edits into a detached race worktree. */
export function seedWorktreeWithDirtyState(repoCwd: string, worktreePath: string): void {
	try {
		const diff = execFileSync("git", ["diff", "--binary", "HEAD"], {
			cwd: repoCwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5_000,
		});
		if (diff.length > 0) {
			execFileSync("git", ["apply", "--whitespace=nowarn", "-"], {
				cwd: worktreePath,
				input: diff,
				stdio: ["pipe", "ignore", "ignore"],
				timeout: 5_000,
			});
		}
		const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], {
			cwd: repoCwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5_000,
		});
		for (const rel of untracked.split("\n")) {
			const trimmed = rel.trim();
			if (!trimmed) continue;
			const src = join(repoCwd, trimmed);
			const dest = join(worktreePath, trimmed);
			if (!existsSync(src)) continue;
			mkdirSync(dirname(dest), { recursive: true });
			cpSync(src, dest);
		}
	} catch {
		// Clean HEAD fallback if seeding cannot apply.
	}
}

/** Count tracked diff lines plus newly created untracked file lines in a race worktree. */
export function countWorktreeDiffLines(worktreePath: string): {
	readonly diffLines: number;
	readonly patchDiff: string;
} {
	try {
		const numstat = execFileSync("git", ["diff", "--numstat", "HEAD"], {
			cwd: worktreePath,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5_000,
		});
		let diffLines = 0;
		for (const row of numstat.split("\n")) {
			const parts = row.trim().split(/\s+/);
			const added = Number.parseInt(parts[0] ?? "", 10);
			const deleted = Number.parseInt(parts[1] ?? "", 10);
			if (Number.isFinite(added)) diffLines += added;
			if (Number.isFinite(deleted)) diffLines += deleted;
		}
		let patchDiff = execFileSync("git", ["diff", "HEAD"], {
			cwd: worktreePath,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5_000,
		});
		const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], {
			cwd: worktreePath,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5_000,
		});
		for (const rel of untracked.split("\n")) {
			const trimmed = rel.trim();
			if (!trimmed) continue;
			const abs = join(worktreePath, trimmed);
			if (!existsSync(abs)) continue;
			const text = readFileSync(abs, "utf8");
			const lines = text.length === 0 ? 0 : text.split("\n").length;
			diffLines += lines;
			patchDiff += `\n+++ b/${trimmed}\n${text}`;
		}
		return { diffLines, patchDiff };
	} catch {
		return { diffLines: Number.MAX_SAFE_INTEGER, patchDiff: "" };
	}
}
