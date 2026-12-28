import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { ToolCallItem } from "../renderer/bridge/types.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.endsWith(".css") &&
      context.parentURL?.includes("/renderer/")
    ) {
      return {
        url: "data:text/javascript,export default {};",
        shortCircuit: true,
      };
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[cm]?[jt]sx?$/i.test(specifier) &&
      context.parentURL?.includes("/renderer/")
    ) {
      for (const ext of [".ts", ".tsx"]) {
        try {
          const candidate = new URL(`${specifier}${ext}`, context.parentURL);
          if (existsSync(fileURLToPath(candidate))) {
            return {
              url: pathToFileURL(fileURLToPath(candidate)).href,
              shortCircuit: true,
            };
          }
        } catch {
          // Fall through.
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file:") && url.endsWith(".tsx")) {
      const filePath = fileURLToPath(url);
      const source = readFileSync(filePath, "utf8");
      const compiled = ts.transpileModule(source, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true,
        },
      });
      return {
        format: "module",
        source: compiled.outputText,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const { createMockBridge } = await import("../renderer/bridge/mock-bridge.ts");
const { MOCK_DSH_COMMANDS } = await import("../renderer/bridge/mock-fixtures.ts");
const {
  filterSlashCommands,
  formatSlashCommandSourceLabel,
  slashCommandsSignature,
} = await import("../renderer/bridge/slash-commands.ts");
const { enrichToolCallFields } = await import(
  "../renderer/bridge/tool-call-classifier.ts"
);
const { SkillToolCard } = await import(
  "../renderer/components/ToolCallCards.tsx"
);
const { SettingsSkillsTab } = await import(
  "../renderer/components/SettingsSkillsTab.tsx"
);

test("filterSlashCommands filters skill commands by role allowedRoles and formats scope labels", () => {
  const orchCmds = filterSlashCommands(MOCK_DSH_COMMANDS, "", {
    roleId: "orchestrator",
    roleArchetype: "orchestrator",
  });
  assert.ok(orchCmds.some((c) => c.name === "metis-config"));
  assert.ok(orchCmds.some((c) => c.name === "firecrawl-search"));
  assert.ok(orchCmds.some((c) => c.name === "ui-design"));

  const explorerCmds = filterSlashCommands(MOCK_DSH_COMMANDS, "", {
    roleId: "explorer",
    roleArchetype: "explorer",
  });
  assert.ok(
    !explorerCmds.some((c) => c.name === "metis-config"),
    "metis-config is restricted to orchestrator and must be hidden for explorer",
  );
  assert.ok(explorerCmds.some((c) => c.name === "firecrawl-search"));
  assert.ok(explorerCmds.some((c) => c.name === "ui-design"));

  const reviewerCmds = filterSlashCommands(MOCK_DSH_COMMANDS, "", {
    roleId: "reviewer",
    roleArchetype: "reviewer",
  });
  assert.ok(!reviewerCmds.some((c) => c.name === "metis-config"));
  assert.ok(!reviewerCmds.some((c) => c.name === "firecrawl-search"));
  assert.ok(reviewerCmds.some((c) => c.name === "ui-design"));

  const uiDesignCmd = MOCK_DSH_COMMANDS.find((c) => c.name === "ui-design")!;
  const firecrawlCmd = MOCK_DSH_COMMANDS.find((c) => c.name === "firecrawl-search")!;
  const configCmd = MOCK_DSH_COMMANDS.find((c) => c.name === "metis-config")!;
  assert.equal(
    formatSlashCommandSourceLabel(uiDesignCmd.source, uiDesignCmd.skillScope),
    "工作区技能",
  );
  assert.equal(
    formatSlashCommandSourceLabel(firecrawlCmd.source, firecrawlCmd.skillScope),
    "全局技能",
  );
  assert.equal(
    formatSlashCommandSourceLabel(configCmd.source, configCmd.skillScope),
    "内置技能",
  );

  // Signature changes when skillScope or allowedRoles changes
  const sigA = slashCommandsSignature([configCmd]);
  const sigB = slashCommandsSignature([
    { ...configCmd, allowedRoles: ["orchestrator", "worker"] },
  ]);
  assert.notEqual(sigA, sigB);
});

test("SkillToolCard renders skill_load metadata without dumping raw SKILL.md body or metis-skills MCP badge", () => {
  const secretBodyLine = "UNIQUE_RAW_SKILL_BODY_LINE_SHOULD_NEVER_BE_DUMPED_IN_CARD";
  const outputPayload = {
    ok: true,
    name: "ui-design",
    scope: "workspace",
    description: "Metis 桌面端界面设计规范",
    path: ".agents/skills/ui-design/SKILL.md",
    trustStatus: "trusted",
    resources: ["references/tokens.md"],
    inlineCommandsExecuted: 0,
    content: `---\nname: ui-design\ndescription: Metis 桌面端界面设计规范\n---\n\n${secretBodyLine}`,
  };
  const rawTool: ToolCallItem = {
    id: "tc-skill-load-1",
    name: "mcp_metis-skills_skill_load",
    mcpServer: "metis-skills",
    mcpTool: "skill_load",
    status: "done",
    input: JSON.stringify({ name: "ui-design" }),
    rawInput: { name: "ui-design" },
    output: JSON.stringify(outputPayload),
  };

  const enriched = enrichToolCallFields({
    ...rawTool,
    rawOutput: outputPayload,
  });
  assert.equal(enriched.viewPayload?.kind, "skill");

  const html = renderToStaticMarkup(
    React.createElement(SkillToolCard, {
      tool: { ...rawTool, ...enriched },
      isExpanded: true,
      onToggle: () => {},
    }),
  );

  assert.match(html, /加载技能/);
  assert.match(html, /ui-design/);
  assert.match(html, /工作区/);
  assert.match(html, /references\/tokens\.md/);
  assert.ok(
    !html.includes(secretBodyLine),
    "SkillToolCard must never dump raw SKILL.md markdown body",
  );
  assert.ok(
    !html.includes("metis-skills"),
    "Built-in metis-skills MCP origin badge must be hidden",
  );
});

test("SkillToolCard renders skill_run with script path, args, trust status, terminal output and exit code", () => {
  const outputPayload = {
    ok: true,
    name: "firecrawl-search",
    scope: "user",
    script: "scripts/fetch.mjs",
    args: ["https://example.com"],
    trustStatus: "trusted",
    exitCode: 0,
    stdout: "Fetched: https://example.com\n# Example Domain",
  };
  const rawTool: ToolCallItem = {
    id: "tc-skill-run-1",
    name: "skill_run",
    status: "done",
    input: JSON.stringify({
      name: "firecrawl-search",
      script: "scripts/fetch.mjs",
      args: ["https://example.com"],
    }),
    rawInput: {
      name: "firecrawl-search",
      script: "scripts/fetch.mjs",
      args: ["https://example.com"],
    },
    output: JSON.stringify(outputPayload),
    exitCode: 0,
  };

  const enriched = enrichToolCallFields({
    ...rawTool,
    rawOutput: outputPayload,
  });
  assert.equal(enriched.viewPayload?.kind, "skill");
  if (enriched.viewPayload?.kind === "skill") {
    assert.equal(enriched.viewPayload.action, "run");
    assert.equal(enriched.viewPayload.script, "scripts/fetch.mjs");
    assert.equal(enriched.viewPayload.exitCode, 0);
    assert.match(enriched.viewPayload.stdout ?? "", /Example Domain/);
  }

  const html = renderToStaticMarkup(
    React.createElement(SkillToolCard, {
      tool: { ...rawTool, ...enriched },
      isExpanded: true,
      onToggle: () => {},
    }),
  );

  assert.match(html, /运行技能脚本/);
  assert.match(html, /firecrawl-search/);
  assert.match(html, /scripts\/fetch\.mjs/);
  assert.match(html, /已信任/);
  assert.match(html, /Example Domain/);

  const failedHtml = renderToStaticMarkup(
    React.createElement(SkillToolCard, {
      tool: {
        ...rawTool,
        ...enriched,
        status: "error",
        exitCode: 2,
        viewPayload: {
          ...enriched.viewPayload!,
          exitCode: 2,
        } as typeof enriched.viewPayload,
      },
      isExpanded: true,
      onToggle: () => {},
    }),
  );
  assert.match(failedHtml, /exit 2/);
});

test("SettingsSkillsTab SSR renders Master-Detail split without raw <select> or banned jargon", async () => {
  const bridge = createMockBridge("normal");
  const snapshot = await bridge.getSnapshot();
  const nodeId = snapshot.hosts[0]!.id;

  const html = renderToStaticMarkup(
    React.createElement(
      MetisBridgeContext.Provider,
      { value: { bridge, snapshot } },
      React.createElement(SettingsSkillsTab, {
        snapshot,
        nodeId,
        onChangeNodeId: () => {},
      }),
    ),
  );

  assert.match(html, /data-testid="settings-skills-tab"/);
  assert.match(html, /data-testid="skills-master-list"/);
  assert.match(html, /data-testid="skills-install-menu-btn"/);
  assert.match(html, /data-testid="skills-check-updates-btn"/);
  assert.ok(!html.includes("<select"), "SettingsSkillsTab must not render raw <select>");
  const visibleText = html.replace(/<[^>]+>/g, " ");
  for (const banned of ["玻璃箱", "L0", "L1", "L2", "L3", "塑形", "堆肥"]) {
    assert.ok(
      !visibleText.includes(banned),
      `SettingsSkillsTab must not leak banned jargon: ${banned}`,
    );
  }
});
