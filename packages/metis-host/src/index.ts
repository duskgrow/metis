import type { Context } from "@deepseek-ai/cordis";

import { GitService } from "./git.js";
import { HostControlService } from "./host-control.js";
import { ProjectService } from "./project.js";
import { WorkPlugin } from "./work-plugin.js";
import { WorkService, type WorkServiceConfig } from "./work.js";

export type MetisHostConfig = WorkServiceConfig;

export {
  type ActiveVerificationSummary,
  boundNoticeSummary,
  type CapturedQueuedPrompt,
  consumeRestartRecoverySnapshot,
  DEFAULT_RESTART_RECOVERY_TTL_MS,
  HOST_RESTART_NOTICE_KIND,
  type HostActivityResponse,
  HostControlService,
  type HostPendingInputKind,
  type HostPendingInputSummary,
  type HostRunningJobSummary,
  type HostRunningSessionSummary,
  NOTICE_SUMMARY_MAX_CHARS,
  type PrepareRestartRequest,
  type PrepareRestartResponse,
  recoverFromRestartSnapshot,
  RESTART_RECOVERY_VERSION,
  type RestartRecoveryOutcome,
  restartRecoveryPath,
  type RestartRecoverySession,
  type RestartRecoverySnapshot,
} from "./host-control.js";
export { AGENT_WORK_TOOL_NAMES, WORK_AGENT_CONTRACT, WORK_CONTRACT_SECTION_NAME, WorkPlugin } from "./work-plugin.js";

export const name = "metis-host";
export const loadMarker = "[metis] host plugin loaded";

export function apply(ctx: Context, config?: MetisHostConfig): void {
  ctx.plugin(ProjectService);
  ctx.plugin(GitService);
  ctx.plugin(WorkService, config);
  ctx.plugin(WorkPlugin);
  ctx.plugin(HostControlService, config);
  console.log(loadMarker);
}
