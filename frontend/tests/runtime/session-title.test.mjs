import assert from "node:assert/strict";
import test from "node:test";
import {
  refineSessionTitleFromProposals,
  summarizeSessionTitle,
} from "../../client/runtime/index.ts";

test("summarizeSessionTitle 按研发业务语义准确提炼简短会话标题", () => {
  assert.equal(
    summarizeSessionTitle({
      content: "加到2026-12-24的版本中，之后再把2026-12-24归档",
      mentions: [
        { type: "requirement", id: "r1", label: "D-041 渠道商品固定税率改成取税收分类定义" },
        { type: "requirement", id: "r2", label: "D-040 特殊商品策略恢复到策略计算果粉限价差额" },
      ],
    }),
    "2026-12-24版本排期",
  );

  assert.equal(
    summarizeSessionTitle({ content: "/config-user", skillId: "config-user" }),
    "团队身份配置",
  );

  assert.equal(
    summarizeSessionTitle({ content: "增加 @erpBasedata 校验" }),
    "增加 erpBasedata 校验",
  );

  assert.equal(
    summarizeSessionTitle({
      content: "录入需求：特殊商品策略恢复到策略计算果粉限价差额",
    }),
    "特殊商品策略恢复到策略…",
  );

  assert.equal(
    summarizeSessionTitle({
      content: "/staging-review",
      skillId: "staging-review",
      mentions: [{ type: "release", id: "rel-1", label: "V1.9.24" }],
    }),
    "V1.9.24审查",
  );
});

test("refineSessionTitleFromProposals 根据排期与归档提案二次校准会话标题", () => {
  assert.equal(
    refineSessionTitleFromProposals(
      [
        {
          intent: "schedule_requirement",
          title: "排期",
          payload: { release_date: "2026-12-25" },
          preview: {},
        },
      ],
      "把需求安排下周五",
    ),
    "2026-12-25版本排期",
  );

  assert.equal(
    refineSessionTitleFromProposals(
      [
        {
          intent: "archive_release",
          title: "归档",
          payload: { release_name: "V1.9.24" },
          preview: {},
        },
      ],
      "归档旧版本",
    ),
    "V1.9.24版本归档",
  );

  assert.equal(
    refineSessionTitleFromProposals(
      [
        {
          intent: "dispatch_workers",
          title: "配送库销比移动端页面调研（H5 + Serverless BFF）",
          payload: { workspace_slug: "requirement-d-039" },
          preview: {},
        },
      ],
      "基于 requirement-d-039 调研配送库销比",
    ),
    "配送库销比移动端页面调研",
  );
});
