export type FocusRegionId =
  | "sidebar"
  | "stream"
  | "composer"
  | "bottom-dock"
  | "inspector"
  | "terminal"
  | "quick-summon"
  | "sidecar-ask";

export type ApprovalRiskLevel = "none" | "standard" | "destructive";

export interface KeyContext {
  region: FocusRegionId;
  isTextInput: boolean;
  isComposing: boolean;
  hasOverlay: boolean;
  hasPendingApproval: boolean;
  approvalRisk: ApprovalRiskLevel;
  hasPendingQuestion: boolean;
  isStreaming: boolean;
  chordPrefix: string | null;
  readonly quickSummonOpen?: boolean;
  readonly nodePeekOpen?: boolean;
  readonly inDecisionQueue?: boolean;
  readonly keyCode?: number;
}

export type CommandCategory =
  "导航" | "会话" | "输入" | "审批" | "审阅" | "视图" | "连接与同步";

export interface CommandDefinition {
  id: string;
  title: string;
  category: CommandCategory;
  defaultBindings: readonly string[];
  description?: string;
  keywords?: readonly string[];
  chordLabel?: string;
  paletteHidden?: boolean;
  when?: (ctx: KeyContext) => boolean;
  regions?: readonly FocusRegionId[];
  priority?: number;
  terminalSafe?: boolean;
  inputSafe?: boolean;
  readonly allowRepeat?: boolean;
  run: () => void;
}

export interface KeyEventLike {
  key: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

export type EscapeAction =
  | "noop"
  | "close-overlay"
  | "close-quick-summon"
  | "cancel-chord"
  | "close-node-peek"
  | "close-sidecar"
  | "blur-input"
  | "confirm-stop"
  | "stop-run"
  | "return-stream";

export interface ChordHintEntry {
  key: string;
  label: string;
  binding: string;
}
