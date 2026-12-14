import { type CanonicalPatchIR, type CanonicalPatchOp, createCanonicalPatchIR } from "omk-protocol";

export interface StrReplaceInput {
	readonly path: string;
	readonly old_string: string;
	readonly new_string: string;
	readonly start_line?: number;
}

export function parseStrReplaceCall(input: StrReplaceInput): CanonicalPatchIR {
	return createCanonicalPatchIR("str-replace", [
		{
			kind: "replace",
			path: input.path,
			oldText: input.old_string,
			newText: input.new_string,
			...(input.start_line !== undefined ? { anchorLine: input.start_line } : {}),
		},
	]);
}

/** Parse OpenAI Codex V4A `apply_patch` payloads into CanonicalPatchIR. */
export function parseV4aApplyPatch(patchText: string): CanonicalPatchIR {
	const lines = patchText.replace(/\r\n/g, "\n").split("\n");
	const startIdx = lines.findIndex((line) => line.trim() === "*** Begin Patch");
	if (startIdx === -1) throw new Error("V4A apply_patch missing '*** Begin Patch' header");
	const endIdx = lines.findIndex((line, i) => i > startIdx && line.trim() === "*** End Patch");
	if (endIdx === -1) throw new Error("V4A apply_patch missing '*** End Patch' footer");

	const ops: CanonicalPatchOp[] = [];
	let i = startIdx + 1;
	while (i < endIdx) {
		const line = lines[i] ?? "";
		if (line.startsWith("*** Add File: ")) {
			const path = line.slice("*** Add File: ".length).trim();
			const body: string[] = [];
			i += 1;
			while (i < endIdx && !lines[i].startsWith("*** ")) {
				const row = lines[i];
				if (!row.startsWith("+")) throw new Error(`V4A Add File line must start with '+': ${row}`);
				body.push(row.slice(1));
				i += 1;
			}
			ops.push({ kind: "create", path, content: body.join("\n") });
			continue;
		}
		if (line.startsWith("*** Delete File: ")) {
			ops.push({ kind: "delete", path: line.slice("*** Delete File: ".length).trim() });
			i += 1;
			continue;
		}
		if (line.startsWith("*** Update File: ")) {
			const originalPath = line.slice("*** Update File: ".length).trim();
			let movedPath = originalPath;
			i += 1;
			if (i < endIdx && lines[i].startsWith("*** Move to: ")) {
				movedPath = lines[i].slice("*** Move to: ".length).trim();
				i += 1;
			}
			const oldLines: string[] = [];
			const newLines: string[] = [];
			let anchorLine: number | undefined;
			const flushHunk = (): void => {
				if (oldLines.length === 0 && newLines.length === 0) return;
				ops.push({
					kind: "replace",
					path: originalPath,
					oldText: oldLines.join("\n"),
					newText: newLines.join("\n"),
					...(anchorLine !== undefined ? { anchorLine } : {}),
				});
				oldLines.length = 0;
				newLines.length = 0;
				anchorLine = undefined;
			};
			while (i < endIdx && !lines[i].startsWith("*** ")) {
				const row = lines[i];
				if (row.startsWith("@@")) {
					flushHunk();
					const match = /@@\s*-(\d+)/.exec(row);
					if (match) anchorLine = Number.parseInt(match[1], 10);
					i += 1;
					continue;
				}
				if (row.startsWith(" ")) {
					oldLines.push(row.slice(1));
					newLines.push(row.slice(1));
				} else if (row.startsWith("-")) {
					oldLines.push(row.slice(1));
				} else if (row.startsWith("+")) {
					newLines.push(row.slice(1));
				} else if (row === "") {
					oldLines.push("");
					newLines.push("");
				} else {
					throw new Error(`Unexpected V4A hunk line in ${originalPath}: ${row}`);
				}
				i += 1;
			}
			if (i < endIdx && lines[i].trim() === "*** End of File") i += 1;
			flushHunk();
			if (movedPath !== originalPath) {
				ops.push({ kind: "rename", path: originalPath, toPath: movedPath });
			}
			continue;
		}
		if (line.trim() === "*** End of File") {
			i += 1;
			continue;
		}
		if (line.trim() === "") {
			i += 1;
			continue;
		}
		throw new Error(`Unexpected V4A directive: ${line}`);
	}
	return createCanonicalPatchIR("v4a-apply-patch", ops);
}

const SEARCH_MARKER = /^<{7}\s*SEARCH\s*$/;
const DIVIDER_MARKER = /^={7}\s*$/;
const REPLACE_MARKER = /^>{7}\s*REPLACE\s*$/;

/** Parse Qwen/DeepSeek SEARCH/REPLACE fence blocks into CanonicalPatchIR. */
export function parseSearchReplaceFences(path: string, patchText: string): CanonicalPatchIR {
	const lines = patchText.replace(/\r\n/g, "\n").split("\n");
	const ops: CanonicalPatchOp[] = [];
	let state: "idle" | "search" | "replace" = "idle";
	let searchBuf: string[] = [];
	let replaceBuf: string[] = [];

	for (const line of lines) {
		if (state === "idle") {
			if (SEARCH_MARKER.test(line)) {
				state = "search";
				searchBuf = [];
				replaceBuf = [];
			}
		} else if (state === "search") {
			if (DIVIDER_MARKER.test(line)) state = "replace";
			else searchBuf.push(line);
		} else if (REPLACE_MARKER.test(line)) {
			ops.push({
				kind: "replace",
				path,
				oldText: searchBuf.join("\n"),
				newText: replaceBuf.join("\n"),
				fuzzyIndent: true,
			});
			state = "idle";
		} else {
			replaceBuf.push(line);
		}
	}
	if (state !== "idle") throw new Error("Unclosed SEARCH/REPLACE block");
	if (ops.length === 0) throw new Error("No SEARCH/REPLACE blocks found");
	return createCanonicalPatchIR("search-replace-fence", ops);
}
