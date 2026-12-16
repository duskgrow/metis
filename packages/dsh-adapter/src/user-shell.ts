import { userInfo } from "node:os";

export type UserShellDialect = "posix" | "fish";

export interface UserShellDescriptor {
  /** Canonical executable name used as the shell identity (for example `zsh`). */
  readonly id: string;
  /** Model-facing tool name registered for this shell. */
  readonly toolName: string;
  readonly displayName: string;
  readonly dialect: UserShellDialect;
  /** Detected shell executable path, used as the spawn target. */
  readonly shellPath: string;
}

export interface ShellToolDefinitionLike {
  readonly name: string;
  readonly description: string;
  readonly parameters?: unknown;
  readonly [key: string]: unknown;
}

export interface DetectUserShellOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly accountShell?: string;
}

const SUPPORTED_SHELLS: ReadonlyMap<
  string,
  { readonly dialect: UserShellDialect; readonly displayName: string }
> = new Map([
  ["bash", { dialect: "posix", displayName: "bash" }],
  ["zsh", { dialect: "posix", displayName: "zsh" }],
  ["fish", { dialect: "fish", displayName: "fish" }],
  ["sh", { dialect: "posix", displayName: "sh" }],
  ["dash", { dialect: "posix", displayName: "dash" }],
  ["ksh", { dialect: "posix", displayName: "ksh" }],
  ["ksh93", { dialect: "posix", displayName: "ksh93" }],
  ["mksh", { dialect: "posix", displayName: "mksh" }],
]);

function shellExecutableName(shellPath: string): string {
  const normalized = shellPath.replaceAll("\\", "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  return base.toLowerCase().replace(/\.exe$/u, "");
}

function readAccountShell(): string | undefined {
  try {
    const shell = userInfo().shell;
    return typeof shell === "string" && shell.trim().length > 0 ? shell.trim() : undefined;
  } catch {
    return undefined;
  }
}

function fallbackShell(): UserShellDescriptor {
  return {
    id: "bash",
    toolName: "bash",
    displayName: "bash",
    dialect: "posix",
    shellPath: "bash",
  };
}

/**
 * Resolve the user's shell from the same sources as the interactive terminal:
 * `$SHELL` first, then the account login shell. Unsupported or missing values
 * fall back to bash so command execution keeps working.
 */
export function detectUserShell(options: DetectUserShellOptions = {}): UserShellDescriptor {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") return fallbackShell();

  const env = options.env ?? process.env;
  const candidate =
    env.SHELL?.trim() ||
    options.accountShell?.trim() ||
    readAccountShell() ||
    "";
  if (candidate.length === 0) return fallbackShell();

  const name = shellExecutableName(candidate);
  const entry = SUPPORTED_SHELLS.get(name);
  if (entry === undefined) return fallbackShell();

  return {
    id: name,
    toolName: name,
    displayName: entry.displayName,
    dialect: entry.dialect,
    shellPath: candidate,
  };
}

function buildSyntaxNote(shell: UserShellDescriptor): string {
  if (shell.dialect === "fish") {
    return " Use fish syntax (for example `set NAME value`, `$NAME`, and `(command)` command substitution).";
  }
  if (shell.id === "bash" || shell.id === "zsh") return "";
  return " Use POSIX shell syntax.";
}

export function buildUserShellToolDescription(shell: UserShellDescriptor): string {
  const name = shell.displayName;
  return `Execute a ${name} command (\`${name} -i -c\`) and return its stdout/stderr. Each call runs in a fresh interactive ${name} shell that loads your ${name} startup files, so your shell aliases, functions, and exported environment variables are available; pass \`workdir\` instead of using \`cd\`.${buildSyntaxNote(shell)} Managed \`DSH_*\` environment variables expose current harness environment facts. Long output is truncated to its tail; the full output is saved to a file whose path is reported when available. Provide \`description\` before \`command\` in the arguments. Before any delete or move, verify that the resolved absolute target path is the intended one; never run it against a computed path you have not checked. An unset variable expands to an empty string, so guard variables in such paths with \`\${VAR:?}\`. Commands may run under a file sandbox; a blocked file operation is reported as \`[sandbox: file access denied under <mode> mode]\`, a policy denial: do not retry another way.`;
}

export function buildUserShellCommandDescription(shell: UserShellDescriptor): string {
  return `The ${shell.displayName} command to execute.`;
}

export function buildUserShellArgv(executablePath: string, command: string): string[] {
  return [executablePath, "-i", "-c", command];
}

const USER_SHELL_PATH_BEGIN = "__METIS_USER_SHELL_PATH_BEGIN__";
const USER_SHELL_PATH_END = "__METIS_USER_SHELL_PATH_END__";

/** Build an argv that prints PATH as seen by the user's login interactive shell. */
export function buildUserShellPathProbeArgv(shell: UserShellDescriptor): string[] {
  const command =
    shell.dialect === "fish"
      ? `printf '${USER_SHELL_PATH_BEGIN}'; string join : $PATH; printf '${USER_SHELL_PATH_END}'`
      : `printf '${USER_SHELL_PATH_BEGIN}%s${USER_SHELL_PATH_END}' "$PATH"`;
  return [shell.shellPath, "-l", "-i", "-c", command];
}

/** Extract PATH from user shell startup output, ignoring rc-file banner noise. */
export function parseUserShellPathProbeOutput(output: string): string | undefined {
  const begin = output.indexOf(USER_SHELL_PATH_BEGIN);
  if (begin === -1) return undefined;
  const valueStart = begin + USER_SHELL_PATH_BEGIN.length;
  const end = output.indexOf(USER_SHELL_PATH_END, valueStart);
  if (end === -1) return undefined;
  const value = output.slice(valueStart, end).trim();
  return value.length > 0 ? value : undefined;
}

/** Upstream one-shot shell tools say each call runs in a fresh shell/process; persistent tools do not. */
export function isFreshShellToolDefinition(definition: ShellToolDefinitionLike): boolean {
  return (
    typeof definition.description === "string" &&
    definition.description.includes("Each call runs in a fresh")
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function patchCommandParameterDescription(
  parameters: unknown,
  description: string,
): unknown {
  if (!isRecord(parameters)) return parameters;
  let cloned: Record<string, unknown>;
  try {
    cloned = structuredClone(parameters);
  } catch {
    return parameters;
  }
  const properties = cloned.properties;
  if (!isRecord(properties)) return cloned;
  const command = properties.command;
  if (!isRecord(command)) return cloned;
  properties.command = { ...command, description };
  return cloned;
}

/** Clone a shell tool definition under the detected shell's name and dialect-specific wording. */
export function adaptShellToolDefinition<T extends ShellToolDefinitionLike>(
  definition: T,
  shell: UserShellDescriptor,
): T {
  const adapted: Record<string, unknown> = {
    ...definition,
    name: shell.toolName,
    description: buildUserShellToolDescription(shell),
  };
  const parameters = patchCommandParameterDescription(
    definition.parameters,
    buildUserShellCommandDescription(shell),
  );
  if (parameters !== undefined) adapted.parameters = parameters;
  return adapted as T;
}
