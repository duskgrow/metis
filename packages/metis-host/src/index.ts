import type { Context } from "@deepseek-ai/cordis";

import { GitService } from "./git.js";
import { ProjectService } from "./project.js";
import { WorkPlugin } from "./work-plugin.js";
import { WorkService, type WorkServiceConfig } from "./work.js";

export type MetisHostConfig = WorkServiceConfig;

export { AGENT_WORK_TOOL_NAMES, WORK_AGENT_CONTRACT, WORK_CONTRACT_SECTION_NAME, WorkPlugin } from "./work-plugin.js";

export const name = "metis-host";
export const loadMarker = "[metis] host plugin loaded";

export function apply(ctx: Context, config?: MetisHostConfig): void {
  ctx.plugin(ProjectService);
  ctx.plugin(GitService);
  ctx.plugin(WorkService, config);
  ctx.plugin(WorkPlugin);
  console.log(loadMarker);
}
