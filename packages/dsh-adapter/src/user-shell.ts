import { lstatSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { win32 as win32Path } from "node:path";

export type UserShellDialect = "posix" | "fish" | "pwsh" | "cmd";

export type UserShellSource = "override" | "env" | "platform-default";

export interface ResolvedUserShell {
  readonly executable: string;
  readonly basename: string;
  readonly dialect: UserShellDialect;
  readonly source: UserShellSource;
  readonly isZsh: boolean;
}

export interface ResolveUserShellOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly shellOverride?: string;
  readonly pathExists?: (candidate: string) => boolean;
}

export interface BuildShellExecArgvOptions {
  readonly login?: boolean;
  readonly interactive?: boolean;
}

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
  ["ash", { dialect: "posix", displayName: "ash" }],
  ["nu", { dialect: "posix", displayName: "nu" }],
]);

const MINIMAL_POSIX_SHELLS = new Set(["sh", "dash", "ash"]);

function shellExecutableName(shellPath: string): string {
  const trimmed = shellPath.trim();
  const normalized = trimmed.replaceAll("\\", "/").replace(/\/+$/u, "");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  return base.toLowerCase().replace(/\.exe$/u, "");
}

/**
 * Classify a shell executable path or name into its command-syntax dialect.
 * Normalizes path separators, case, and `.exe` suffixes so both POSIX and
 * Windows executables classify consistently on any host OS.
 */
export function classifyShellDialect(shellExecutable: string): UserShellDialect {
  const base = shellExecutableName(shellExecutable);
  if (base === "fish") return "fish";
  if (base === "pwsh" || base === "powershell") return "pwsh";
  if (base === "cmd") return "cmd";
  return "posix";
}

function buildResolvedUserShell(
  executable: string,
  source: UserShellSource,
): ResolvedUserShell {
  const basename = shellExecutableName(executable);
  return {
    executable,
    basename,
    dialect: classifyShellDialect(executable),
    source,
    isZsh: basename === "zsh",
  };
}

function getEnvCaseInsensitive(
  env: NodeJS.ProcessEnv,
  key: string,
): string | undefined {
  const direct = env[key];
  if (typeof direct === "string") return direct;
  const target = key.toLowerCase();
  for (const [entryKey, value] of Object.entries(env)) {
    if (entryKey.toLowerCase() === target && typeof value === "string") {
      return value;
    }
  }
  return undefined;
}

function defaultPathExistsForPlatform(platform: NodeJS.Platform): (candidate: string) => boolean {
  if (platform === "win32") {
    return (candidate: string): boolean => {
      try {
        const info = lstatSync(candidate);
        return info.isFile() || info.isSymbolicLink();
      } catch {
        return false;
      }
    };
  }
  return (candidate: string): boolean => {
    try {
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  };
}

function splitWindowsPathEntries(rawPath: string | undefined): string[] {
  if (!rawPath) return [];
  const entries: string[] = [];
  for (const rawEntry of rawPath.split(";")) {
    const cleaned = rawEntry.trim().replace(/^"|"$/gu, "");
    if (cleaned.length > 0) entries.push(cleaned);
  }
  return entries;
}

function buildWindowsPowerShellCandidates(env: NodeJS.ProcessEnv): string[] {
  const programFiles =
    getEnvCaseInsensitive(env, "ProgramFiles")?.trim() || "C:\\Program Files";
  const systemRoot =
    getEnvCaseInsensitive(env, "SystemRoot")?.trim() || "C:\\Windows";
  const pathEntries = splitWindowsPathEntries(getEnvCaseInsensitive(env, "PATH"));

  const rawCandidates = [
    win32Path.join(programFiles, "PowerShell", "7", "pwsh.exe"),
    ...pathEntries.map((dir) => win32Path.join(dir, "pwsh.exe")),
    ...pathEntries.map((dir) => win32Path.join(dir, "powershell.exe")),
    win32Path.join(
      systemRoot,
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    ),
  ];

  const seen = new Set<string>();
  const unique: string[] = [];
  for (const candidate of rawCandidates) {
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(candidate);
  }
  return unique;
}

/**
 * Cross-platform user shell resolution SSOT.
 *
 * Precedence:
 * 1. Explicit `shellOverride` when non-empty and not `'auto'` -> `source: 'override'`.
 * 2. Windows (`platform === 'win32'`):
 *    a. Explicit `env.SHELL` (e.g. Git Bash / MSYS2) -> `source: 'env'`.
 *    b. Probe `pwsh.exe` (PowerShell 7 install + `PATH`) -> `powershell.exe`
 *       (`PATH` + Windows PowerShell 5.1) -> `env.ComSpec` / `env.COMSPEC` ->
 *       `'cmd.exe'` -> `source: 'platform-default'`.
 * 3. POSIX (`platform !== 'win32'`):
 *    a. Non-empty `env.SHELL` -> `source: 'env'`.
 *    b. Platform default probe: `/bin/zsh` (on `darwin` if present), then
 *       `/bin/bash` (if present), finally `/bin/sh` -> `source: 'platform-default'`.
 */
export function resolveUserShell(
  options: ResolveUserShellOptions = {},
): ResolvedUserShell {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const pathExists = options.pathExists ?? defaultPathExistsForPlatform(platform);

  const override = options.shellOverride?.trim();
  if (override && override.toLowerCase() !== "auto") {
    return buildResolvedUserShell(override, "override");
  }

  if (platform === "win32") {
    const envShell = getEnvCaseInsensitive(env, "SHELL")?.trim();
    if (envShell) {
      return buildResolvedUserShell(envShell, "env");
    }

    for (const candidate of buildWindowsPowerShellCandidates(env)) {
      if (pathExists(candidate)) {
        return buildResolvedUserShell(candidate, "platform-default");
      }
    }

    const comSpec = getEnvCaseInsensitive(env, "ComSpec")?.trim();
    if (comSpec) {
      return buildResolvedUserShell(comSpec, "platform-default");
    }

    return buildResolvedUserShell("cmd.exe", "platform-default");
  }

  const envShell = env.SHELL?.trim();
  if (envShell) {
    return buildResolvedUserShell(envShell, "env");
  }

  const posixCandidates =
    platform === "darwin"
      ? ["/bin/zsh", "/bin/bash", "/bin/sh"]
      : ["/bin/bash", "/bin/sh"];
  for (const candidate of posixCandidates) {
    if (pathExists(candidate)) {
      return buildResolvedUserShell(candidate, "platform-default");
    }
  }
  return buildResolvedUserShell("/bin/sh", "platform-default");
}

/**
 * Build shell execution arguments (excluding the executable itself) for the
 * given resolved shell and command.
 */
export function buildShellExecArgv(
  shell: ResolvedUserShell,
  command: string,
  options: BuildShellExecArgvOptions = {},
): string[] {
  const login = options.login === true;
  const interactive = options.interactive === true;

  switch (shell.dialect) {
    case "cmd":
      return ["/d", "/s", "/c", command];
    case "pwsh":
      return login
        ? ["-NoLogo", "-NonInteractive", "-Command", command]
        : ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command];
    case "fish": {
      const args: string[] = [];
      if (login) args.push("-l");
      if (interactive) args.push("-i");
      args.push("-c", command);
      return args;
    }
    case "posix": {
      if (shell.basename === "nu") {
        return login ? ["-l", "-c", command] : ["-c", command];
      }
      const allowInteractive =
        interactive && !MINIMAL_POSIX_SHELLS.has(shell.basename);
      if (allowInteractive && login) return ["-ilc", command];
      if (allowInteractive) return ["-ic", command];
      if (login) return ["-lc", command];
      return ["-c", command];
    }
  }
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

/** Convert a `ResolvedUserShell` into a `UserShellDescriptor` for tool adaptation. */
export function toUserShellDescriptor(
  shell: ResolvedUserShell,
): UserShellDescriptor {
  const supported = SUPPORTED_SHELLS.get(shell.basename);
  if (supported !== undefined) {
    return {
      id: shell.basename,
      toolName: shell.basename,
      displayName: supported.displayName,
      dialect: supported.dialect,
      shellPath: shell.executable,
    };
  }
  const id = shell.basename || "sh";
  return {
    id,
    toolName: id,
    displayName: id,
    dialect: shell.dialect,
    shellPath: shell.executable,
  };
}

function buildSyntaxNote(shell: UserShellDescriptor): string {
  if (shell.dialect === "fish") {
    return " Use fish syntax (for example `set NAME value`, `$NAME`, and `(command)` command substitution).";
  }
  if (shell.dialect === "pwsh") {
    return " Use PowerShell syntax (for example `$env:NAME` for environment variables).";
  }
  if (shell.dialect === "cmd") {
    return " Use Windows Command Prompt (`cmd.exe`) syntax.";
  }
  if (shell.id === "bash" || shell.id === "zsh") return "";
  if (shell.id === "nu") return " Use Nushell syntax.";
  return " Use POSIX shell syntax.";
}

export function buildUserShellToolDescription(shell: UserShellDescriptor): string {
  const name = shell.displayName;
  if (shell.dialect === "fish") {
    return `Execute a ${name} command (\`${name} -c\`) and return its stdout/stderr. Each call runs in a fresh ${name} shell that loads your ${name} startup files, so your shell aliases, functions, and exported environment variables are available; pass \`workdir\` instead of using \`cd\`.${buildSyntaxNote(shell)} Managed \`DSH_*\` environment variables expose current harness environment facts. Long output is truncated to its tail; the full output is saved to a file whose path is reported when available. Provide \`description\` before \`command\` in the arguments. Before any delete or move, verify that the resolved absolute target path is the intended one; never run it against a computed path you have not checked. An unset variable expands to an empty string, so guard variables in such paths with \`\${VAR:?}\`. Commands may run under a file sandbox; a blocked file operation is reported as \`[sandbox: file access denied under <mode> mode]\`, a policy denial: do not retry another way.`;
  }
  if (shell.dialect === "pwsh") {
    return `Execute a ${name} command (\`${name} -Command\`) and return its stdout/stderr. Each call runs in a fresh ${name} process; pass \`workdir\` instead of using \`cd\`.${buildSyntaxNote(shell)} Managed \`DSH_*\` environment variables expose current harness environment facts. Long output is truncated to its tail; the full output is saved to a file whose path is reported when available. Provide \`description\` before \`command\` in the arguments. Before any delete or move, verify that the resolved absolute target path is the intended one; never run it against a computed path you have not checked. Commands may run under a file sandbox; a blocked file operation is reported as \`[sandbox: file access denied under <mode> mode]\`, a policy denial: do not retry another way.`;
  }
  if (shell.dialect === "cmd") {
    return `Execute a ${name} command (\`${name} /c\`) and return its stdout/stderr. Each call runs in a fresh ${name} process; pass \`workdir\` instead of using \`cd\`.${buildSyntaxNote(shell)} Managed \`DSH_*\` environment variables expose current harness environment facts. Long output is truncated to its tail; the full output is saved to a file whose path is reported when available. Provide \`description\` before \`command\` in the arguments. Before any delete or move, verify that the resolved absolute target path is the intended one; never run it against a computed path you have not checked. Commands may run under a file sandbox; a blocked file operation is reported as \`[sandbox: file access denied under <mode> mode]\`, a policy denial: do not retry another way.`;
  }
  if (MINIMAL_POSIX_SHELLS.has(shell.id) || shell.id === "nu") {
    return `Execute a ${name} command (\`${name} -c\`) and return its stdout/stderr. Each call runs in a fresh ${name} shell; pass \`workdir\` instead of using \`cd\`.${buildSyntaxNote(shell)} Managed \`DSH_*\` environment variables expose current harness environment facts. Long output is truncated to its tail; the full output is saved to a file whose path is reported when available. Provide \`description\` before \`command\` in the arguments. Before any delete or move, verify that the resolved absolute target path is the intended one; never run it against a computed path you have not checked. An unset variable expands to an empty string, so guard variables in such paths with \`\${VAR:?}\`. Commands may run under a file sandbox; a blocked file operation is reported as \`[sandbox: file access denied under <mode> mode]\`, a policy denial: do not retry another way.`;
  }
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

/**
 * Build a full argv (`[executable, ...args]`) to probe `PATH` from a login
 * shell for host PATH discovery. Returns `undefined` for `cmd` where login
 * profile PATH probing does not apply.
 */
export function buildShellPathProbeArgv(
  shell: ResolvedUserShell,
): string[] | undefined {
  switch (shell.dialect) {
    case "cmd":
      return undefined;
    case "pwsh": {
      const command = `Write-Output ('${USER_SHELL_PATH_BEGIN}' + $env:PATH + '${USER_SHELL_PATH_END}')`;
      return [
        shell.executable,
        ...buildShellExecArgv(shell, command, { login: true }),
      ];
    }
    case "fish": {
      const command = `printf '${USER_SHELL_PATH_BEGIN}'; string join : $PATH; printf '${USER_SHELL_PATH_END}'`;
      return [
        shell.executable,
        ...buildShellExecArgv(shell, command, { login: true }),
      ];
    }
    case "posix": {
      if (shell.basename === "nu") {
        const command = `print $"${USER_SHELL_PATH_BEGIN}($env.PATH | str join ':')${USER_SHELL_PATH_END}"`;
        return [
          shell.executable,
          ...buildShellExecArgv(shell, command, { login: true }),
        ];
      }
      const command = `printf '${USER_SHELL_PATH_BEGIN}%s${USER_SHELL_PATH_END}' "$PATH"`;
      const interactive = !MINIMAL_POSIX_SHELLS.has(shell.basename);
      return [
        shell.executable,
        ...buildShellExecArgv(shell, command, { login: true, interactive }),
      ];
    }
  }
}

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
