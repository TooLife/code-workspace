import assert from "node:assert/strict";
import test from "node:test";
import {
  extractTaskDependencies,
  hasTaskExpression,
  resolveTaskExpressions,
  validateTaskDependencyGraph,
} from "../../client/runtime/index.ts";

test("task-plan-expressions 支持深层路径、简写默认字段、字符串插值与依赖拓扑校验", () => {
  const rawParams = {
    workspace: "$task:t1",
    workspace_id: "$task:t1.id",
    slug: "$task:t1.slug",
    note: "为 ${$task:t1.key}（${$task:t2.structured.issueKey}）生成方案",
    nested: [{ target: "$task:t2.structured.count" }],
  };

  assert.equal(hasTaskExpression(rawParams), true);
  assert.equal(hasTaskExpression({ plain: "hello", num: 42 }), false);
  assert.deepEqual(extractTaskDependencies(rawParams), ["t1", "t2"]);

  const resolved = resolveTaskExpressions(rawParams, {
    t1: {
      defaultOutputKey: "slug",
      result: { id: "ws-100", slug: "requirement-d-040", key: "D-040" },
    },
    t2: {
      result: { structured: { issueKey: "ERP-88", count: 3 } },
    },
  });

  assert.equal(resolved.workspace, "requirement-d-040");
  assert.equal(resolved.workspace_id, "ws-100");
  assert.equal(resolved.slug, "requirement-d-040");
  assert.equal(resolved.note, "为 D-040（ERP-88）生成方案");
  assert.deepEqual(resolved.nested, [{ target: 3 }]);

  assert.throws(
    () => resolveTaskExpressions({ id: "$task:t1.missing_field" }, { t1: { result: { id: "x" } } }),
    /missing_field/,
  );

  // 拓扑环检测
  assert.throws(
    () =>
      validateTaskDependencyGraph([
        { id: "t1", depends_on: ["t2"] },
        { id: "t2", depends_on: ["t1"] },
      ]),
    /循环依赖/,
  );
  assert.doesNotThrow(() =>
    validateTaskDependencyGraph([
      { id: "t1", depends_on: [] },
      { id: "t2", depends_on: ["t1"] },
    ]),
  );
});
