import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const rendererRoot = fileURLToPath(new URL("../renderer", import.meta.url));

function collectSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(dir)) {
    const fullPath = join(dir, name);
    if (statSync(fullPath).isDirectory()) {
      files.push(...collectSourceFiles(fullPath));
    } else if (fullPath.endsWith(".ts") || fullPath.endsWith(".tsx")) {
      files.push(fullPath);
    }
  }
  return files.sort();
}

function hookName(callee: ts.Expression): string {
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return "";
}

/**
 * React identifies hooks by call order across renders. A hook called after an
 * early return changes the hook count when the branch flips (for example when
 * the initial empty snapshot hydrates into an active session), which throws
 * React #310 and unmounts the whole tree (black screen). SSR snapshot tests
 * cannot observe that transition, so guard the source directly.
 */
function findHookOrderViolations(filePath: string): string[] {
  const source = readFileSync(filePath, "utf8");
  const sourceFile = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const violations: string[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node) && node.body) {
      const fnBody = node.body;
      let earlyReturnLine: number | null = null;
      const scan = (current: ts.Node): void => {
        if (current !== fnBody && ts.isFunctionLike(current)) return;
        if (ts.isReturnStatement(current) && earlyReturnLine === null) {
          earlyReturnLine =
            sourceFile.getLineAndCharacterOfPosition(
              current.getStart(sourceFile),
            ).line + 1;
        }
        if (ts.isCallExpression(current)) {
          const name = hookName(current.expression);
          if (earlyReturnLine !== null && /^use[A-Z0-9]/.test(name)) {
            const line =
              sourceFile.getLineAndCharacterOfPosition(
                current.getStart(sourceFile),
              ).line + 1;
            violations.push(
              `${relative(rendererRoot, filePath)}:${line} calls ${name}() after an early return at line ${earlyReturnLine}`,
            );
          }
        }
        ts.forEachChild(current, scan);
      };
      scan(fnBody);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return violations;
}

test("renderer components never call hooks after an early return (React #310 guard)", () => {
  const files = collectSourceFiles(rendererRoot);
  assert.ok(files.length > 0, "expected renderer source files");
  const violations = files.flatMap(findHookOrderViolations);
  assert.deepEqual(
    violations,
    [],
    `Hooks called after an early return can crash the renderer with React #310:\n${violations.join("\n")}`,
  );
});
