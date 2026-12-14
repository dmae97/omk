import type { CanonicalPatchIR, PatchDialect } from "omk-protocol";
import { findStagedMatch, reindentReplacement } from "../tools/edit-stage-match.ts";

function lineStartOffset(content: string, oneBasedLine: number): number {
	if (oneBasedLine <= 1) return 0;
	let line = 1;
	for (let i = 0; i < content.length; i++) {
		if (content.charCodeAt(i) === 10) {
			line += 1;
			if (line === oneBasedLine) return i + 1;
		}
	}
	return content.length;
}

function isBlockBoundaryLine(line: string): boolean {
	const trimmed = line.trim();
	return (
		trimmed === "" ||
		/^(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|var|def|fn|pub\s+fn|struct|impl|if|for|while|switch|try|return)\b/.test(
			trimmed,
		) ||
		trimmed === "{" ||
		trimmed === "}"
	);
}

/**
 * Apply one canonical replace op to LF-normalized text.
 * Supports exact matching, line-number anchor disambiguation (str_replace),
 * and block-boundary fuzzy indentation matching (SEARCH/REPLACE blocks).
 */
export function applyCanonicalReplaceToText(
	content: string,
	oldText: string,
	newText: string,
	options: { readonly anchorLine?: number; readonly fuzzyIndent?: boolean } = {},
): { readonly nextContent: string; readonly firstChangedLine: number; readonly stage: string } {
	if (options.anchorLine !== undefined) {
		const targetOffset = lineStartOffset(content, options.anchorLine);
		const matches: number[] = [];
		for (let idx = content.indexOf(oldText); idx !== -1; idx = content.indexOf(oldText, idx + 1)) {
			matches.push(idx);
		}
		if (matches.length > 0) {
			matches.sort((a, b) => Math.abs(a - targetOffset) - Math.abs(b - targetOffset));
			const best = matches[0];
			if (matches.length === 1 || Math.abs(best - targetOffset) < Math.abs(matches[1] - targetOffset)) {
				const nextContent = `${content.slice(0, best)}${newText}${content.slice(best + oldText.length)}`;
				return { nextContent, firstChangedLine: content.slice(0, best).split("\n").length, stage: "anchor-exact" };
			}
		}
	}

	if (!options.fuzzyIndent) {
		const first = content.indexOf(oldText);
		if (first === -1) throw new Error("Target oldText not found in file");
		if (content.indexOf(oldText, first + Math.max(1, oldText.length)) !== -1) {
			throw new Error("Target oldText matches multiple locations; provide start_line anchor or more context");
		}
		const nextContent = `${content.slice(0, first)}${newText}${content.slice(first + oldText.length)}`;
		return { nextContent, firstChangedLine: content.slice(0, first).split("\n").length, stage: "exact" };
	}

	const staged = findStagedMatch(content, oldText, newText);
	if (staged.kind === "unique") {
		const nextContent = `${content.slice(0, staged.index)}${staged.replacement}${content.slice(staged.index + staged.length)}`;
		return {
			nextContent,
			firstChangedLine: content.slice(0, staged.index).split("\n").length,
			stage: staged.stageName,
		};
	}

	if (staged.kind === "duplicate") {
		const fileLines = content.split("\n");
		const oldLines = oldText.split("\n").map((l) => l.trim());
		const boundaryHits: number[] = [];
		for (let start = 0; start <= fileLines.length - oldLines.length; start++) {
			let match = true;
			for (let k = 0; k < oldLines.length; k++) {
				if (fileLines[start + k].trim() !== oldLines[k]) {
					match = false;
					break;
				}
			}
			if (match && isBlockBoundaryLine(fileLines[start])) boundaryHits.push(start);
		}
		if (boundaryHits.length === 1) {
			const startLine = boundaryHits[0];
			const matchedSlice = fileLines.slice(startLine, startLine + oldLines.length).join("\n");
			const reindented = reindentReplacement(matchedSlice, oldText, newText);
			if (reindented.ok) {
				const updated = [
					...fileLines.slice(0, startLine),
					...reindented.text.split("\n"),
					...fileLines.slice(startLine + oldLines.length),
				].join("\n");
				return { nextContent: updated, firstChangedLine: startLine + 1, stage: "ast-boundary-fuzzy" };
			}
		}
		throw new Error(`Ambiguous SEARCH/REPLACE block (${staged.count} matches)`);
	}
	throw new Error(`SEARCH/REPLACE block not found (${staged.reason})`);
}

/** Render CanonicalPatchIR back into a target dialect representation. */
export function renderCanonicalPatchToDialect(ir: CanonicalPatchIR, dialect: PatchDialect): string {
	if (dialect === "v4a-apply-patch") {
		const out = ["*** Begin Patch"];
		for (const op of ir.operations) {
			if (op.kind === "create") {
				out.push(`*** Add File: ${op.path}`, ...op.content.split("\n").map((l) => `+${l}`));
			} else if (op.kind === "delete") {
				out.push(`*** Delete File: ${op.path}`);
			} else if (op.kind === "rename") {
				out.push(`*** Update File: ${op.path}`, `*** Move to: ${op.toPath}`);
			} else {
				out.push(
					`*** Update File: ${op.path}`,
					op.anchorLine ? `@@ -${op.anchorLine} @@` : "@@",
					...op.oldText.split("\n").map((l) => `-${l}`),
					...op.newText.split("\n").map((l) => `+${l}`),
				);
			}
		}
		out.push("*** End Patch");
		return out.join("\n");
	}
	if (dialect === "search-replace-fence") {
		return ir.operations
			.filter((op) => op.kind === "replace")
			.map((op) => `<<<<<<< SEARCH\n${op.oldText}\n=======\n${op.newText}\n>>>>>>> REPLACE`)
			.join("\n\n");
	}
	return JSON.stringify(
		ir.operations.map((op) =>
			op.kind === "replace"
				? {
						path: op.path,
						old_string: op.oldText,
						new_string: op.newText,
						...(op.anchorLine ? { start_line: op.anchorLine } : {}),
					}
				: op,
		),
	);
}
