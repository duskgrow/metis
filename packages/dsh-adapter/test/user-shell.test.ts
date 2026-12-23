import assert from "node:assert/strict";
import test from "node:test";
import {
  buildShellExecArgv,
  buildShellPathProbeArgv,
  buildUserShellPathProbeArgv,
  classifyShellDialect,
  detectUserShell,
  parseUserShellPathProbeOutput,
  resolveUserShell,
} from "../dist/index.js";
import {
  adaptShellToolDefinition,
  buildUserShellArgv,
  isFreshShellToolDefinition,
} from "../dist/user-shell.js";

test("detectUserShell uses $SHELL first and derives a matching tool identity", () => {
  const shell = detectUserShell({
    platform: "linux",
    env: { SHELL: "/run/current-system/sw/bin/zsh" },
    accountShell: "/bin/bash",
  });
  assert.deepEqual(shell, {
    id: "zsh",
    toolName: "zsh",
    displayName: "zsh",
    dialect: "posix",
    shellPath: "/run/current-system/sw/bin/zsh",
  });
});

test("detectUserShell falls back to the account shell and supports fish", () => {
  const fromAccount = detectUserShell({
    platform: "linux",
    env: {},
    accountShell: "/usr/bin/bash",
  });
  assert.equal(fromAccount.toolName, "bash");
  assert.equal(fromAccount.shellPath, "/usr/bin/bash");

  const fish = detectUserShell({
    platform: "linux",
    env: { SHELL: "/usr/local/bin/fish" },
    accountShell: "/bin/zsh",
  });
  assert.equal(fish.toolName, "fish");
  assert.equal(fish.dialect, "fish");
});

test("detectUserShell falls back to bash for missing, unsupported, or Windows shells", () => {
  const unsupported = detectUserShell({
    platform: "linux",
    env: { SHELL: "/usr/bin/tcsh" },
    accountShell: "/usr/bin/tcsh",
  });
  assert.equal(unsupported.toolName, "bash");
  assert.equal(unsupported.shellPath, "bash");

  const windows = detectUserShell({
    platform: "win32",
    env: { SHELL: "/usr/bin/zsh" },
    accountShell: "/bin/zsh",
  });
  assert.equal(windows.toolName, "bash");
});

test("isFreshShellToolDefinition matches one-shot shell tools but not persistent ones", () => {
  assert.equal(
    isFreshShellToolDefinition({
      name: "bash",
      description: "Execute a bash command. Each call runs in a fresh shell; pass workdir.",
    }),
    true,
  );
  assert.equal(
    isFreshShellToolDefinition({
      name: "bash",
      description: "Run commands in a persistent bash shell.",
    }),
    false,
  );
});

test("adaptShellToolDefinition renames the tool with dialect wording while preserving behavior", () => {
  const shell = detectUserShell({
    platform: "linux",
    env: { SHELL: "/bin/zsh" },
  });
  const execute = () => Promise.resolve("ok");
  const original = {
    name: "bash",
    description: "Execute a bash command. Each call runs in a fresh shell; pass workdir.",
    parameters: {
      type: "object",
      properties: {
        description: { type: "string", description: "Short summary" },
        command: { type: "string", description: "The bash command to execute." },
      },
      required: ["command"],
    },
    output: { schema: { type: "string" } },
    execute,
  };

  const adapted = adaptShellToolDefinition(original, shell);

  assert.equal(adapted.name, "zsh");
  assert.match(adapted.description, /Execute a zsh command \(`zsh -i -c`\)/);
  assert.match(adapted.description, /loads your zsh startup files/);
  const adaptedCommand = (
    adapted.parameters as {
      properties: { command: { description: string } };
    }
  ).properties.command;
  assert.equal(adaptedCommand.description, "The zsh command to execute.");
  assert.equal(adapted.execute, execute);
  assert.deepEqual(adapted.output, original.output);

  const originalCommand = (
    original.parameters as {
      properties: { command: { description: string } };
    }
  ).properties.command;
  assert.equal(originalCommand.description, "The bash command to execute.");
});

test("buildUserShellArgv starts the user shell directly in interactive mode", () => {
  assert.deepEqual(buildUserShellArgv("/usr/bin/zsh", "echo hi"), [
    "/usr/bin/zsh",
    "-i",
    "-c",
    "echo hi",
  ]);
});

test("buildUserShellPathProbeArgv prints PATH from the user's login interactive shell", () => {
  const zsh = detectUserShell({ platform: "linux", env: { SHELL: "/bin/zsh" } });
  const zshArgv = buildUserShellPathProbeArgv(zsh);
  assert.deepEqual(zshArgv.slice(0, 4), ["/bin/zsh", "-l", "-i", "-c"]);
  assert.match(zshArgv[4] ?? "", /\$PATH/);

  const fish = detectUserShell({ platform: "linux", env: { SHELL: "/usr/bin/fish" } });
  const fishArgv = buildUserShellPathProbeArgv(fish);
  assert.match(fishArgv[4] ?? "", /string join : \$PATH/);
});

test("parseUserShellPathProbeOutput extracts PATH while ignoring rc-file noise", () => {
  assert.equal(
    parseUserShellPathProbeOutput(
      "welcome banner\n__METIS_USER_SHELL_PATH_BEGIN__/opt/bin:/usr/bin__METIS_USER_SHELL_PATH_END__\n",
    ),
    "/opt/bin:/usr/bin",
  );
  assert.equal(parseUserShellPathProbeOutput("no markers"), undefined);
  assert.equal(
    parseUserShellPathProbeOutput(
      "__METIS_USER_SHELL_PATH_BEGIN____METIS_USER_SHELL_PATH_END__",
    ),
    undefined,
  );
});

test("classifyShellDialect normalizes POSIX and Windows shell paths, casing, and .exe suffixes", () => {
  for (const posixShell of [
    "/bin/zsh",
    "/bin/bash",
    "/bin/sh",
    "/bin/dash",
    "/usr/bin/ksh",
    "/usr/bin/ksh93",
    "/usr/bin/mksh",
    "/bin/ash",
    "/usr/bin/nu",
    "C:\\Program Files\\Git\\bin\\bash.exe",
  ]) {
    assert.equal(classifyShellDialect(posixShell), "posix", posixShell);
  }

  for (const fishShell of ["/usr/local/bin/fish", "fish", "FISH.EXE"]) {
    assert.equal(classifyShellDialect(fishShell), "fish", fishShell);
  }

  for (const pwshShell of [
    "pwsh",
    "pwsh.exe",
    "C:\\Program Files\\PowerShell\\7\\PWSH.EXE",
    "/usr/local/bin/pwsh",
    "powershell",
    "powershell.exe",
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  ]) {
    assert.equal(classifyShellDialect(pwshShell), "pwsh", pwshShell);
  }

  for (const cmdShell of ["cmd", "cmd.exe", "C:\\Windows\\System32\\CMD.EXE"]) {
    assert.equal(classifyShellDialect(cmdShell), "cmd", cmdShell);
  }
});

test("resolveUserShell honors override > env > platform-default on Linux and macOS", () => {
  const override = resolveUserShell({
    platform: "linux",
    env: { SHELL: "/bin/bash" },
    shellOverride: "/usr/local/bin/fish",
  });
  assert.deepEqual(override, {
    executable: "/usr/local/bin/fish",
    basename: "fish",
    dialect: "fish",
    source: "override",
    isZsh: false,
  });

  // 'auto' (any case) and empty strings defer to env/platform default.
  const autoZsh = resolveUserShell({
    platform: "linux",
    env: { SHELL: "/run/current-system/sw/bin/zsh" },
    shellOverride: "AUTO",
  });
  assert.deepEqual(autoZsh, {
    executable: "/run/current-system/sw/bin/zsh",
    basename: "zsh",
    dialect: "posix",
    source: "env",
    isZsh: true,
  });

  const darwinZshDefault = resolveUserShell({
    platform: "darwin",
    env: {},
    pathExists: (candidate) => candidate === "/bin/zsh" || candidate === "/bin/sh",
  });
  assert.deepEqual(darwinZshDefault, {
    executable: "/bin/zsh",
    basename: "zsh",
    dialect: "posix",
    source: "platform-default",
    isZsh: true,
  });

  const darwinBashFallback = resolveUserShell({
    platform: "darwin",
    env: {},
    pathExists: (candidate) => candidate === "/bin/bash",
  });
  assert.equal(darwinBashFallback.executable, "/bin/bash");
  assert.equal(darwinBashFallback.source, "platform-default");
  assert.equal(darwinBashFallback.isZsh, false);

  const linuxBashDefault = resolveUserShell({
    platform: "linux",
    env: {},
    pathExists: (candidate) => candidate === "/bin/zsh" || candidate === "/bin/bash",
  });
  assert.deepEqual(linuxBashDefault, {
    executable: "/bin/bash",
    basename: "bash",
    dialect: "posix",
    source: "platform-default",
    isZsh: false,
  });

  const linuxShFallback = resolveUserShell({
    platform: "linux",
    env: {},
    pathExists: () => false,
  });
  assert.deepEqual(linuxShFallback, {
    executable: "/bin/sh",
    basename: "sh",
    dialect: "posix",
    source: "platform-default",
    isZsh: false,
  });
});

test("resolveUserShell handles Windows precedence: override > env.SHELL > pwsh.exe > powershell.exe > ComSpec > cmd.exe", () => {
  const override = resolveUserShell({
    platform: "win32",
    env: {
      SHELL: "C:\\Program Files\\Git\\bin\\bash.exe",
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
    },
    shellOverride: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    pathExists: () => false,
  });
  assert.deepEqual(override, {
    executable: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    basename: "pwsh",
    dialect: "pwsh",
    source: "override",
    isZsh: false,
  });

  const gitBashEnv = resolveUserShell({
    platform: "win32",
    env: {
      SHELL: "C:\\Program Files\\Git\\bin\\bash.exe",
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
    },
    pathExists: () => true,
  });
  assert.deepEqual(gitBashEnv, {
    executable: "C:\\Program Files\\Git\\bin\\bash.exe",
    basename: "bash",
    dialect: "posix",
    source: "env",
    isZsh: false,
  });

  const pwshDefault = resolveUserShell({
    platform: "win32",
    env: {
      ProgramFiles: "C:\\Program Files",
      Path: "C:\\Tools;C:\\Windows\\System32",
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
    },
    pathExists: (candidate) => candidate === "C:\\Tools\\pwsh.exe",
  });
  assert.deepEqual(pwshDefault, {
    executable: "C:\\Tools\\pwsh.exe",
    basename: "pwsh",
    dialect: "pwsh",
    source: "platform-default",
    isZsh: false,
  });

  const powershellFallback = resolveUserShell({
    platform: "win32",
    env: {
      SystemRoot: "C:\\Windows",
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
    },
    pathExists: (candidate) =>
      candidate ===
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  });
  assert.deepEqual(powershellFallback, {
    executable:
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    basename: "powershell",
    dialect: "pwsh",
    source: "platform-default",
    isZsh: false,
  });

  const comSpecFallback = resolveUserShell({
    platform: "win32",
    env: { COMSPEC: "C:\\Windows\\System32\\cmd.exe" },
    pathExists: () => false,
  });
  assert.deepEqual(comSpecFallback, {
    executable: "C:\\Windows\\System32\\cmd.exe",
    basename: "cmd",
    dialect: "cmd",
    source: "platform-default",
    isZsh: false,
  });

  const bareCmdFallback = resolveUserShell({
    platform: "win32",
    env: {},
    pathExists: () => false,
  });
  assert.deepEqual(bareCmdFallback, {
    executable: "cmd.exe",
    basename: "cmd",
    dialect: "cmd",
    source: "platform-default",
    isZsh: false,
  });
});

test("buildShellExecArgv formats dialect-appropriate flags across posix, fish, pwsh, and cmd", () => {
  const zsh = resolveUserShell({
    platform: "linux",
    shellOverride: "/bin/zsh",
  });
  assert.deepEqual(buildShellExecArgv(zsh, "echo hi"), ["-c", "echo hi"]);
  assert.deepEqual(buildShellExecArgv(zsh, "echo hi", { login: true }), [
    "-lc",
    "echo hi",
  ]);
  assert.deepEqual(buildShellExecArgv(zsh, "echo hi", { interactive: true }), [
    "-ic",
    "echo hi",
  ]);
  assert.deepEqual(
    buildShellExecArgv(zsh, "echo hi", { login: true, interactive: true }),
    ["-ilc", "echo hi"],
  );

  for (const minimal of ["/bin/sh", "/bin/dash", "/bin/ash"]) {
    const shell = resolveUserShell({
      platform: "linux",
      shellOverride: minimal,
    });
    assert.deepEqual(
      buildShellExecArgv(shell, "echo hi", { interactive: true }),
      ["-c", "echo hi"],
    );
    assert.deepEqual(
      buildShellExecArgv(shell, "echo hi", { login: true, interactive: true }),
      ["-lc", "echo hi"],
    );
  }

  const nu = resolveUserShell({ platform: "linux", shellOverride: "/usr/bin/nu" });
  assert.deepEqual(buildShellExecArgv(nu, "echo hi"), ["-c", "echo hi"]);
  assert.deepEqual(
    buildShellExecArgv(nu, "echo hi", { login: true, interactive: true }),
    ["-l", "-c", "echo hi"],
  );

  const fish = resolveUserShell({
    platform: "linux",
    shellOverride: "/usr/bin/fish",
  });
  assert.deepEqual(buildShellExecArgv(fish, "echo hi"), ["-c", "echo hi"]);
  assert.deepEqual(buildShellExecArgv(fish, "echo hi", { login: true }), [
    "-l",
    "-c",
    "echo hi",
  ]);
  assert.deepEqual(buildShellExecArgv(fish, "echo hi", { interactive: true }), [
    "-i",
    "-c",
    "echo hi",
  ]);

  const pwsh = resolveUserShell({
    platform: "win32",
    shellOverride: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
  });
  assert.deepEqual(buildShellExecArgv(pwsh, "Get-Location"), [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "Get-Location",
  ]);
  assert.deepEqual(buildShellExecArgv(pwsh, "Get-Location", { login: true }), [
    "-NoLogo",
    "-NonInteractive",
    "-Command",
    "Get-Location",
  ]);

  const cmd = resolveUserShell({
    platform: "win32",
    shellOverride: "C:\\Windows\\System32\\cmd.exe",
  });
  assert.deepEqual(
    buildShellExecArgv(cmd, "dir", { login: true, interactive: true }),
    ["/d", "/s", "/c", "dir"],
  );
});

test("buildShellPathProbeArgv builds login PATH probe argv per dialect and returns undefined for cmd", () => {
  const zsh = resolveUserShell({ platform: "linux", shellOverride: "/bin/zsh" });
  const zshProbe = buildShellPathProbeArgv(zsh);
  assert.ok(zshProbe);
  assert.deepEqual(zshProbe.slice(0, 2), ["/bin/zsh", "-ilc"]);
  assert.match(zshProbe[2] ?? "", /\$PATH/);

  const dash = resolveUserShell({ platform: "linux", shellOverride: "/bin/dash" });
  const dashProbe = buildShellPathProbeArgv(dash);
  assert.ok(dashProbe);
  assert.deepEqual(dashProbe.slice(0, 2), ["/bin/dash", "-lc"]);

  const fish = resolveUserShell({ platform: "linux", shellOverride: "/usr/bin/fish" });
  const fishProbe = buildShellPathProbeArgv(fish);
  assert.ok(fishProbe);
  assert.deepEqual(fishProbe.slice(0, 3), ["/usr/bin/fish", "-l", "-c"]);
  assert.match(fishProbe[3] ?? "", /string join : \$PATH/);

  const pwsh = resolveUserShell({
    platform: "win32",
    shellOverride: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
  });
  const pwshProbe = buildShellPathProbeArgv(pwsh);
  assert.ok(pwshProbe);
  assert.deepEqual(pwshProbe.slice(0, 4), [
    "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    "-NoLogo",
    "-NonInteractive",
    "-Command",
  ]);
  assert.match(pwshProbe[4] ?? "", /\$env:PATH/);

  const cmd = resolveUserShell({
    platform: "win32",
    shellOverride: "C:\\Windows\\System32\\cmd.exe",
  });
  assert.equal(buildShellPathProbeArgv(cmd), undefined);
});
