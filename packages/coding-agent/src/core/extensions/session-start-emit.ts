import type { Extension, ExtensionContext, SessionStartEvent } from "./types.ts";

const SESSION_START_CONCURRENCY = 6;

/** Run session_start across extensions with bounded concurrency while keeping per-extension handler order. */
export async function emitSessionStart(
	extensions: readonly Extension[],
	event: SessionStartEvent,
	ctx: ExtensionContext,
	onError: (extensionPath: string, error: unknown) => void,
): Promise<void> {
	const queue = extensions.filter((ext) => (ext.handlers.get("session_start")?.length ?? 0) > 0);
	let next = 0;
	const worker = async () => {
		while (next < queue.length) {
			const ext = queue[next++];
			for (const handler of ext.handlers.get("session_start") ?? []) {
				try {
					await handler(event, ctx);
				} catch (err) {
					onError(ext.path, err);
				}
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(SESSION_START_CONCURRENCY, queue.length) }, worker));
}
