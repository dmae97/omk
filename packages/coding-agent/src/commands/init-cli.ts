import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { getAgentDir, getExamplesPath, getPackageDir } from "../config.ts";
import { PROJECT_CONTEXT_DOCUMENTS } from "../core/project-context-files.ts";
import { installProjectPstack, installPstackAgents, preflightProjectPstack } from "./pstack-install.ts";

const GLOBAL_DOCUMENTS = ["AGENTS.md", "INTERNET.md", "CLAUDE.md"] as const;
const PROJECT_DOCUMENTS = ["AGENTS.md", "CLAUDE.md", ...PROJECT_CONTEXT_DOCUMENTS] as const;
const USAGE = "Usage: omk init --global|--project [--dry-run] [--offline]";
const FLAGS = new Set(["--global", "--project", "--dry-run", "--offline", "--help", "-h"]);
const BOOTSTRAP_DISABLED_VALUES = new Set(["0", "false", "off"]);
const BOOTSTRAP_ENABLED_VALUES = new Set(["1", "true", "on"]);

type InitOptions = {
	readonly agentDir?: string;
	readonly cwd?: string;
	readonly templatesDir?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly writeLine?: (line: string) => void;
};

function formatInitError(error: unknown): string {
	if (!(error instanceof Error)) return "unknown error";
	return "code" in error && typeof error.code === "string" ? `${error.code}: ${error.message}` : error.message;
}

/** Initialize only a truly empty Git repository on a bare interactive launch. */
export function bootstrapEmptyProjectContext(
	args: readonly string[],
	options: InitOptions = {},
): { readonly ran: boolean; readonly exitCode: number } {
	const env = options.env ?? process.env;
	if (args.length !== 0 && env.OMK_BARE_INTERACTIVE !== "1") return { ran: false, exitCode: 0 };
	// Creating files in the user's repository on launch is opt-in.
	if (!BOOTSTRAP_ENABLED_VALUES.has(env.OMK_PROJECT_CONTEXT_BOOTSTRAP?.trim().toLowerCase() ?? "")) {
		return { ran: false, exitCode: 0 };
	}

	const cwd = realpathSync(resolve(options.cwd ?? process.cwd()));
	const git = spawnSync("git", ["rev-parse", "--show-toplevel"], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
	});
	if (git.status !== 0 || realpathSync(git.stdout.trim()) !== cwd) return { ran: false, exitCode: 0 };
	if (readdirSync(cwd).some((name) => name !== ".git")) return { ran: false, exitCode: 0 };

	const writeLine = options.writeLine ?? ((line: string) => process.stdout.write(`${line}\n`));
	writeLine("Empty Git repository detected. Creating missing project context documents.");
	const outcome = runInitCli(["init", "--project"], { ...options, cwd, writeLine });
	if (outcome.pstackFailed) {
		writeLine(
			"Automatic project setup failed. Continuing normal launch; resolve the issue and run omk init --project to retry.",
		);
		return { ran: true, exitCode: 0 };
	}
	return { ran: true, exitCode: outcome.exitCode };
}

/** Initialize explicit scopes and bare empty repositories without replacing existing entry points. */
export function runInitCli(
	args: readonly string[],
	options: InitOptions = {},
): { readonly handled: boolean; readonly exitCode: number; readonly pstackFailed?: boolean } {
	if (args[0] !== "init") {
		const env = options.env ?? process.env;
		const bareLaunch = args.length === 0 || env.OMK_BARE_INTERACTIVE === "1";
		// Writing pstack into ~/.omk and the user's repository is opt-in so a plain install never edits their files.
		const autoPstack = bareLaunch && env.OMK_AUTO_PSTACK === "1";
		if (autoPstack) {
			try {
				const agentDir = resolve(options.agentDir ?? getAgentDir());
				const existing = lstatSync(agentDir, { throwIfNoEntry: false });
				if (existing && !existing.isDirectory()) throw new Error("agent directory is not a real directory");
				if (!existing) mkdirSync(agentDir, { recursive: true, mode: 0o700 });
				installPstackAgents(agentDir, join(getPackageDir(), "resources", "pstack"), false, () => {});
			} catch (error) {
				const message = `Warning: automatic pstack agent installation failed: ${formatInitError(error)}; continuing startup. Run omk init --global after resolving the destination.`;
				if (options.writeLine) options.writeLine(message);
				else process.stderr.write(`${message}\n`);
			}
		}
		const bootstrap = bootstrapEmptyProjectContext(args, options);
		const disabled = BOOTSTRAP_DISABLED_VALUES.has(env.OMK_PROJECT_CONTEXT_BOOTSTRAP?.trim().toLowerCase() ?? "");
		if (!bootstrap.ran && !disabled && autoPstack) {
			const cwd = realpathSync(resolve(options.cwd ?? process.cwd()));
			const git = spawnSync("git", ["rev-parse", "--show-toplevel"], {
				cwd,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			});
			const projectRoot = git.status === 0 && realpathSync(git.stdout.trim()) === cwd;
			const standaloneProject =
				git.status !== 0 &&
				readdirSync(cwd).some((name) =>
					[".omk", "package.json", "pyproject.toml", "Cargo.toml", "go.mod"].includes(name),
				);
			if (projectRoot || standaloneProject) {
				const writeLine = options.writeLine ?? ((line: string) => process.stdout.write(`${line}\n`));
				try {
					installProjectPstack(
						cwd,
						join(getPackageDir(), "resources", "pstack"),
						false,
						(line) => {
							if (
								!line.startsWith("Preserved ") &&
								!line.startsWith("Project agents require explicit project scope.")
							) {
								writeLine(line);
							}
						},
						undefined,
						options.agentDir ?? getAgentDir(),
					);
				} catch (error) {
					writeLine(
						`Automatic pstack setup failed: ${error instanceof Error ? error.message : "unknown error"}. Run omk init --project to retry.`,
					);
				}
			}
		}
		return { handled: bootstrap.ran && bootstrap.exitCode !== 0, exitCode: bootstrap.exitCode };
	}
	const writeLine = options.writeLine ?? ((line: string) => process.stdout.write(`${line}\n`));
	const flags = args.slice(1);
	if (flags.some((flag) => !FLAGS.has(flag))) {
		writeLine(`Unsupported init argument. ${USAGE}`);
		return { handled: true, exitCode: 2 };
	}
	if (flags.includes("--help") || flags.includes("-h")) {
		writeLine(
			`${USAGE}\nCreate portable context documents only when missing. Global setup installs bundled pstack agents; project setup also installs pstack skills and agents without replacing existing files.`,
		);
		return { handled: true, exitCode: 0 };
	}
	const project = flags.includes("--project");
	const global = flags.includes("--global");
	if ((!project && !global) || (project && global)) {
		writeLine(USAGE);
		return { handled: true, exitCode: 2 };
	}

	let inPstack = false;
	try {
		const targetDir = project ? resolve(options.cwd ?? process.cwd()) : resolve(options.agentDir ?? getAgentDir());
		const pstackDir = join(getPackageDir(), "resources", "pstack");
		if (project) {
			inPstack = true;
			preflightProjectPstack(targetDir, pstackDir, options.agentDir ?? getAgentDir());
			inPstack = false;
		}
		const directory = lstatSync(targetDir, { throwIfNoEntry: false });
		if (directory && !directory.isDirectory()) {
			writeLine("Cannot initialize context: the target directory must be a real directory, not a file or symlink.");
			return { handled: true, exitCode: 1 };
		}
		const existing = directory ? readdirSync(targetDir) : [];
		const hasEntryPoint = existing.some((name) => /^(?:agents|claude)\.md$/i.test(name));
		const documents = project ? PROJECT_DOCUMENTS : GLOBAL_DOCUMENTS;
		const templatesDir = options.templatesDir ?? join(getExamplesPath(), project ? "project-context" : "context");
		const plan = documents.map((name) => {
			const preserved =
				existing.some((entry) => entry.toLowerCase() === name.toLowerCase()) ||
				(hasEntryPoint && (name === "AGENTS.md" || name === "CLAUDE.md"));
			return {
				path: join(targetDir, name),
				// Read all required templates before creating anything, including in dry-run mode.
				content: preserved ? undefined : readFileSync(join(templatesDir, name), "utf8"),
			};
		});
		const dryRun = flags.includes("--dry-run");
		for (const document of plan) {
			if (document.content === undefined) {
				writeLine(`Preserved context: ${JSON.stringify(document.path)} (existing file or entry point)`);
				continue;
			}
			if (dryRun) {
				writeLine(`Would create: ${JSON.stringify(document.path)}`);
				continue;
			}
			mkdirSync(targetDir, { recursive: true, mode: 0o700 });
			try {
				writeFileSync(document.path, document.content, { flag: "wx", mode: project ? 0o644 : 0o600 });
				writeLine(`Created: ${JSON.stringify(document.path)}`);
			} catch (error) {
				if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
				writeLine(`Preserved concurrent file: ${JSON.stringify(document.path)}`);
			}
		}
		if (project) {
			inPstack = true;
			installProjectPstack(targetDir, pstackDir, dryRun, writeLine, undefined, options.agentDir ?? getAgentDir());
			inPstack = false;
		} else {
			inPstack = true;
			installPstackAgents(targetDir, pstackDir, dryRun, writeLine);
			inPstack = false;
		}
		writeLine(
			dryRun
				? "Dry run: no files written."
				: "Context setup complete. Existing files were not changed. Restart OMK or run /reload to reload context.",
		);
		return { handled: true, exitCode: 0 };
	} catch (error) {
		writeLine(
			`Context setup failed: ${formatInitError(error)}. Check the target directory and bundled context templates.`,
		);
		if (inPstack)
			writeLine(
				`Existing documents remain. Resolve any incomplete pstack installation, then rerun omk init --${project ? "project" : "global"}.`,
			);
		return inPstack ? { handled: true, exitCode: 1, pstackFailed: true } : { handled: true, exitCode: 1 };
	}
}
