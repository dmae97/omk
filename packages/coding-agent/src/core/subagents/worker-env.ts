import { RUN_LOG_ROLE_ENV } from "../run-log.ts";

/** Settings that describe the lead's own run; a worker shares the process but not that run. */
const LEAD_RUN_VARS = [
	"OMK_TIME_BUDGET_SEC",
	"OMK_FINISH_CHECK_SNAPSHOT_DIR",
	"OMK_FINISH_CHECK_SNAPSHOT_TIMEOUT_SEC",
	"OMK_FINISH_CHECK_REVERIFY",
];

/**
 * What a native worker session reads in place of the lead's environment, the same as a worker process gets:
 * no skills or effort picked for it, and a finish check only when `OMK_FINISH_CHECK_WORKERS` asks for one.
 */
export function workerSessionEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const worker: NodeJS.ProcessEnv = {
		...env,
		OMK_FINISH_CHECK: env.OMK_FINISH_CHECK_WORKERS?.trim() || "0",
		OMK_SKILL_AUTO_LOAD: "0",
		OMK_SKILL_SEARCH_SUGGEST: "0",
		OMK_ADAPTIVE_EFFORT: "0",
		OMK_TODO_VERIFY: "0",
		[RUN_LOG_ROLE_ENV]: "worker",
	};
	for (const name of LEAD_RUN_VARS) delete worker[name];
	return worker;
}
