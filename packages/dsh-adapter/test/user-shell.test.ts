import assert from "node:assert/strict";
import test from "node:test";
import {
  adaptShellToolDefinition,
  buildUserShellArgv,
  detectUserShell,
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
