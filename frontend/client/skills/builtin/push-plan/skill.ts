import {
  completeChat,
  estimateTokens,
  type AiSettings,
  type ChatAgentStep,
  type FlightRecorder,
} from "../../../runtime/index.ts";
import { getBuiltinSkillDocument } from "../../registry.ts";
import { fetchAllSkillPages, resolveTargetRelease } from "../../shared-tools/target-resolver.ts";
import type {
  LoadedSkillDocument,
  RegisteredSkillHandler,
  SkillChatInvocation,
} from "../../types.ts";

export type PushPlanSource = {
  projectName: string;
  versionName: string;
  versionType: string;
  releaseDate: string | null;
  requirements: Array<{ key: string; title: string; contentMd?: string }>;
  repositories: Array<{ alias: string; branches: string[] }>;
};

export type PushPlanSuggestion = { wiki: string; scripts: string; configs: string };

export function pushPlanPrompt(source: PushPlanSource): string {
  const requirements = source.requirements.length
    ? source.requirements
        .map(
          (item) =>
            "### 【" +
            item.key +
            "】" +
            item.title +
            "\n" +
            (item.contentMd?.trim() || "（正文为空）"),
        )
        .join("\n\n")
    : "（本版本没有关联需求）";
  const repositories = source.repositories.length
    ? source.repositories
        .map((repository) => "- " + repository.alias + "：" + repository.branches.join("、"))
        .join("\n")
    : "（没有关联仓库）";
  return [
    "版本信息",
    "项目名称：" + source.projectName,
    "版本号：" + source.versionName,
    "版本类型：" + source.versionType,
    "发版日期：" + (source.releaseDate || "待定"),
    "",
    "仓库与分支",
    repositories,
    "",
    "需求正文",
    requirements,
  ].join("\n");
}

/** Models wrap JSON in prose or a fence often enough that parsing cannot assume a bare object. */
export function parsePushPlanSuggestion(content: string): PushPlanSuggestion {
  const start = content.indexOf("{");
  const end = content.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("模型返回内容不是 JSON，请重试或更换模型");
  let value: unknown;
  try {
    value = JSON.parse(content.slice(start, end + 1));
  } catch {
    throw new Error("模型返回内容不是合法 JSON，请重试或更换模型");
  }
  const record = (value ?? {}) as Record<string, unknown>;
  const text = (key: string) => (typeof record[key] === "string" ? (record[key] as string) : "");
  return {
    wiki: text("wiki").trim(),
    scripts: text("scripts").trim(),
    configs: text("configs").trim(),
  };
}

export async function suggestPushPlan(
  settings: AiSettings,
  source: PushPlanSource,
  systemPrompt?: string,
  signal?: AbortSignal,
  recorder?: FlightRecorder,
  parentAgentId?: string,
): Promise<PushPlanSuggestion & { tokensUsed?: number }> {
  const prompt = systemPrompt || getBuiltinSkillDocument("push-plan").prompt;
  const userText = pushPlanPrompt(source);
  const agentId = "skill:push-plan";
  recorder?.emit({
    agentId,
    ...(parentAgentId ? { parentAgentId } : {}),
    kind: "context_assembled",
    title: `push-plan 输入组装完成（${source.versionName} · ${source.requirements.length} 需求）`,
    source: {
      file: "frontend/client/skills/builtin/push-plan/skill.ts",
      fn: "suggestPushPlan",
    },
    data: {
      versionName: source.versionName,
      projectName: source.projectName,
      versionType: source.versionType,
      releaseDate: source.releaseDate,
      requirementsCount: source.requirements.length,
      repositoriesCount: source.repositories.length,
      systemPrompt: prompt,
      userPrompt: userText,
    },
  });
  const completion = await completeChat(
    settings,
    [
      { role: "system", content: prompt },
      { role: "user", content: userText },
    ],
    90_000,
    {
      signal,
      onWireRequest: (req) => {
        recorder?.emit({
          agentId,
          ...(parentAgentId ? { parentAgentId } : {}),
          round: 1,
          kind: "llm_request",
          title: "LLM 请求 · push-plan 单轮抽取",
          source: {
            file: "frontend/client/runtime/ai/llm-client.ts",
            fn: "completeChat",
          },
          data: {
            url: req.url,
            method: req.method,
            headers: req.headers,
            timeoutMs: req.timeoutMs,
            estimatedPromptTokens: estimateTokens(JSON.stringify(req.body)),
            body: req.body,
          },
        });
      },
      onWireResponse: (res) => {
        recorder?.emit({
          agentId,
          ...(parentAgentId ? { parentAgentId } : {}),
          round: 1,
          durationMs: res.durationMs,
          kind: "llm_response",
          title: `LLM 响应 · push-plan（HTTP ${res.status}）`,
          source: {
            file: "frontend/client/runtime/ai/llm-client.ts",
            fn: "completeChat",
          },
          data: {
            ok: res.ok,
            status: res.status,
            contentType: res.contentType,
            stream: res.stream,
            thinking: res.completion?.thinking || "",
            content: res.completion?.content || "",
            ...(res.completion?.finishReason ? { finishReason: res.completion.finishReason } : {}),
            usage: {
              ...(res.completion?.tokensIn === undefined
                ? {}
                : { promptTokens: res.completion.tokensIn }),
              ...(res.completion?.tokensOut === undefined
                ? {}
                : { completionTokens: res.completion.tokensOut }),
            },
          },
        });
      },
    },
  );
  const parsed = parsePushPlanSuggestion(completion.content);
  recorder?.emit({
    agentId,
    ...(parentAgentId ? { parentAgentId } : {}),
    round: 1,
    kind: "guardrail_event",
    title: "push-plan 容错 JSON 提取完成",
    source: {
      file: "frontend/client/skills/builtin/push-plan/skill.ts",
      fn: "parsePushPlanSuggestion",
    },
    data: {
      rule: "P-08_push_plan_json_extract",
      rawContent: completion.content,
      extracted: parsed,
    },
  });
  const tokensUsed =
    (completion.tokensIn ?? estimateTokens(prompt) + estimateTokens(userText)) +
    (completion.tokensOut ?? estimateTokens(completion.content));
  return { ...parsed, tokensUsed };
}

type PushPlanApiDto = {
  version_name: string;
  release_date: string | null;
  project_name: string;
  version_type: string;
  wiki: string;
  scripts: string;
  configs: string;
  requirements: Array<{ key: string; title: string }>;
  repositories: Array<{ alias: string; branches: string[] }>;
};

type RequirementApiDto = {
  id: string;
  key: string;
  title: string;
  content_md?: string;
};

export const pushPlanSkillHandler: RegisteredSkillHandler = {
  id: "push-plan",
  async executeFromChat(ctx: SkillChatInvocation, doc: LoadedSkillDocument) {
    const { release, candidates } = await resolveTargetRelease(ctx);
    if (!release) {
      const list = candidates.length
        ? candidates
            .slice(0, 8)
            .map((item) => `- **${item.name}**（${item.release_date || "待定"}）`)
            .join("\n")
        : "当前暂无未归档的发布版本。";
      return {
        markdown: `请指定需要起草推送计划的版本（可输入 \`@\` 选择版本）。当前活跃版本：\n\n${list}`,
        proposals: [],
      };
    }

    const fetchStep: ChatAgentStep = {
      id: "skill-push-plan-fetch",
      kind: "tool",
      title: "读取版本需求与推送计划底稿",
      subtitle: "Skill · push-plan",
      tool_name: "push-plan",
      duration_ms: 0,
      status: "running",
      summary: `正在读取 ${release.name} 的关联需求正文与仓库分支…`,
      detail: "",
    };
    const t0 = Date.now();
    ctx.emitStep.start(fetchStep);

    const planRes = await fetch(
      `${ctx.apiOrigin}/api/releases/${encodeURIComponent(release.id)}/push-plan`,
    );
    if (!planRes.ok) {
      const err = `读取版本 ${release.name} 推送计划失败（HTTP ${planRes.status}）`;
      ctx.emitStep.done({
        ...fetchStep,
        duration_ms: Math.max(1, Date.now() - t0),
        status: "error",
        summary: err,
      });
      throw new Error(err);
    }
    const existing = (await planRes.json()) as PushPlanApiDto;
    const allReqs = await fetchAllSkillPages<RequirementApiDto>(ctx.apiOrigin, "/api/requirements");
    const reqByKey = new Map(allReqs.map((item) => [item.key, item]));
    const source: PushPlanSource = {
      projectName: existing.project_name || "",
      versionName: existing.version_name || release.name,
      versionType: existing.version_type || "小版本",
      releaseDate: existing.release_date ?? release.release_date ?? null,
      requirements: (existing.requirements || []).map((item) => ({
        key: item.key,
        title: item.title,
        contentMd: reqByKey.get(item.key)?.content_md || "",
      })),
      repositories: existing.repositories || [],
    };

    ctx.emitStep.done({
      ...fetchStep,
      duration_ms: Math.max(1, Date.now() - t0),
      status: "completed",
      summary: `已读取 ${source.requirements.length} 条需求与 ${source.repositories.length} 个仓库`,
      detail: JSON.stringify(
        {
          version: source.versionName,
          requirements: source.requirements.map((r) => r.key),
          repositories: source.repositories.map((r) => r.alias),
        },
        null,
        2,
      ),
    });

    const aiStep: ChatAgentStep = {
      id: "skill-push-plan-ai",
      kind: "thinking",
      title: "AI 抽取 wiki / SQL 脚本 / 配置项",
      subtitle: ctx.settings.model,
      duration_ms: 0,
      status: "running",
      summary: "正在分析需求正文并整理发布交接项…",
      detail: "",
    };
    const t1 = Date.now();
    ctx.emitStep.start(aiStep);

    const suggestion = await suggestPushPlan(
      ctx.settings,
      source,
      doc.prompt,
      ctx.signal,
      ctx.recorder,
      ctx.parentAgentId,
    );
    ctx.emitStep.done({
      ...aiStep,
      duration_ms: Math.max(1, Date.now() - t1),
      status: "completed",
      summary: `已完成抽取（约 ${suggestion.tokensUsed || 0} tokens）`,
      detail: JSON.stringify(
        {
          wiki: suggestion.wiki,
          scripts: suggestion.scripts,
          configs: suggestion.configs,
        },
        null,
        2,
      ),
    });

    const proposal = {
      intent: "save_push_plan" as const,
      title: `保存推送计划：${source.versionName}`,
      payload: {
        release_id: release.id,
        version_name: source.versionName,
        project_name: source.projectName,
        version_type: source.versionType,
        wiki: suggestion.wiki || existing.wiki || "",
        scripts: suggestion.scripts || existing.scripts || "",
        configs: suggestion.configs || existing.configs || "",
      },
      preview: {
        release_id: release.id,
        version_name: source.versionName,
        release_date: source.releaseDate,
        requirement_count: source.requirements.length,
        repository_count: source.repositories.length,
      },
    };
    ctx.emitProposal(proposal);

    const lines = [
      `已为版本 **${source.versionName}**（${source.releaseDate || "待定"}）起草推送计划，请核对下方确认卡片后点击保存：`,
      "",
      `- **项目名称**：${source.projectName || "（未填）"} · **版本类型**：${source.versionType}`,
      `- **涉及需求**：${source.requirements.length} 条 · **涉及仓库**：${source.repositories.length} 个`,
      `- **Wiki / 文档**：${suggestion.wiki ? "\n" + suggestion.wiki : "无"}`,
      `- **SQL / 数据脚本**：${suggestion.scripts ? "\n```sql\n" + suggestion.scripts + "\n```" : "无"}`,
      `- **配置变更**：${suggestion.configs ? "\n" + suggestion.configs : "无"}`,
      "",
      `[前往版本详情 ${source.versionName}](/versions/${release.id})`,
    ];

    return {
      markdown: lines.join("\n"),
      proposals: [proposal],
      usageTokens: suggestion.tokensUsed,
      data: suggestion,
    };
  },
};
