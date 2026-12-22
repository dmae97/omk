/** Checks the harness files of a workspace: always-on context size and skill frontmatter. */

import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseFrontmatter } from "../../utils/frontmatter.ts";

export interface HarnessFileAudit {
	readonly alwaysOnFiles: readonly string[];
	readonly alwaysOnChars: number;
	readonly skillCount: number;
	readonly warnings: readonly string[];
}

/** Loaded into every request of a session. */
const ALWAYS_ON_FILES = ["AGENTS.md", "CLAUDE.md"] as const;
const ALWAYS_ON_BUDGET_CHARS = 24_000;
const MAX_FILE_BYTES = 256 * 1024;

/** Reads a small regular file. A link could point outside the workspace, so it is not followed. */
function readSmallFile(path: string): string | undefined {
	try {
		const stat = lstatSync(path);
		return stat.isFile() && stat.size <= MAX_FILE_BYTES ? readFileSync(path, "utf8") : undefined;
	} catch {
		return undefined;
	}
}

function subdirectories(path: string): string[] {
	try {
		return readdirSync(path, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name)
			.sort();
	} catch {
		return [];
	}
}

function skillWarning(directory: string, body: string): string | undefined {
	const file = `.omk/skills/${directory}/SKILL.md`;
	let frontmatter: Record<string, unknown>;
	try {
		({ frontmatter } = parseFrontmatter(body));
	} catch {
		return `${file} has frontmatter that is not valid YAML, so the skill cannot load.`;
	}
	if (!frontmatter.description) return `${file} has no \`description:\`, so the model cannot know when to use it.`;
	return undefined;
}

export function auditHarnessFiles(workspace: string): HarnessFileAudit {
	const alwaysOn = ALWAYS_ON_FILES.flatMap((name) => {
		const text = readSmallFile(join(workspace, name));
		return text === undefined ? [] : [{ name, chars: text.length }];
	});
	const alwaysOnChars = alwaysOn.reduce((sum, file) => sum + file.chars, 0);
	const skillsDirectory = join(workspace, ".omk", "skills");
	const skills = subdirectories(skillsDirectory).flatMap((directory) => {
		const body = readSmallFile(join(skillsDirectory, directory, "SKILL.md"));
		return body === undefined ? [] : [{ directory, body }];
	});
	return {
		alwaysOnFiles: alwaysOn.map((file) => file.name),
		alwaysOnChars,
		skillCount: skills.length,
		warnings: [
			...(alwaysOnChars > ALWAYS_ON_BUDGET_CHARS
				? [
						`Always-on files hold ${alwaysOnChars} characters (budget ${ALWAYS_ON_BUDGET_CHARS}). Every request pays for them; move procedures into skills.`,
					]
				: []),
			...skills.flatMap((skill) => skillWarning(skill.directory, skill.body) ?? []),
		],
	};
}
