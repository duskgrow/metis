import assert from "node:assert/strict";
import test from "node:test";
import { Context } from "@deepseek-ai/cordis";
import NullSkillRegistry from "../dist/null-skills.js";

test("NullSkillRegistry satisfies ctx.skills without invoking provider.list() and aborts cleanly on dispose", async () => {
  const ctx = new Context();
  const fork = ctx.plugin(NullSkillRegistry);

  let injectedSkills: NullSkillRegistry | undefined;
  ctx.inject(["skills"], (sub) => {
    injectedSkills = (sub as unknown as { skills: NullSkillRegistry }).skills;
  });

  await new Promise((resolve) => setTimeout(resolve, 10));

  const skills = (ctx.get("skills") ?? injectedSkills) as NullSkillRegistry | undefined;
  assert.ok(skills);
  assert.ok(injectedSkills);
  assert.equal(typeof skills.registerProvider, "function");

  let created = false;
  let listCalls = 0;
  let getCalls = 0;
  let aborted = false;

  const disposeProvider = skills.registerProvider((control) => {
    created = true;
    control.signal.addEventListener("abort", () => {
      aborted = true;
    });
    control.invalidate();
    return {
      name: "filesystem",
      list: async () => {
        listCalls += 1;
        return [];
      },
      get: async () => {
        getCalls += 1;
        return undefined;
      },
    };
  });

  assert.equal(created, true);
  assert.deepEqual(await skills.list({ cwd: process.cwd() }), []);
  assert.deepEqual(await skills.snapshot({ cwd: process.cwd() }), {
    skills: [],
    complete: true,
  });
  assert.equal(await skills.get("any-skill"), undefined);
  assert.equal(listCalls, 0);
  assert.equal(getCalls, 0);

  const disposeRuntimeSkill = skills.register({
    name: "ignored",
    description: "ignored",
    content: "ignored",
  });
  assert.equal(typeof disposeRuntimeSkill, "function");
  disposeRuntimeSkill();

  disposeProvider();
  assert.equal(aborted, true);

  await fork.dispose();
});
