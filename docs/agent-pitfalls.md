# Agent 工程风险与踩坑台账

本文是本项目 Agent 能力的长期结构化台账，配套「**1 份台账 + 3 级自动化护栏**」沉淀体系，避免踩坑复盘沦为吃灰文档。

- **何时更新**：每次修复棘手 Agent 缺陷，或完成一轮新能力架构风险预判后，立即按 [5 字段模板](#新增记录模板) 追加一条编号记录，并尽量把护栏下沉到门禁或单测。
- **状态诚实原则**：护栏列严格区分 `[已落地]` 与 `[待补]`，只记录仓库内真实存在的代码、门禁与测试坐标，不把规划项写成已验证项。

---

## Agent 新功能上线前 10 问（L2 设计评审 Checklist）

每次新增 Agent 工具、Skill、确认卡片或流式交互前，逐条核对以下 10 项：

1. **上下文隔离**：多仓 diff、源码扫描、大列表等重型分析是否走 `mode: "isolated"` 子执行或确定性工具摘要，而非直接塞进主对话窗口？
2. **截断合法性**：超长工具返回截断后是否仍是合法 JSON，且携带明确的缩小筛选提示（如 `truncated` + `hint`），避免模型解析失败或死循环？
3. **Token 可观测**：新增 System Prompt、Rules、Tool Schema 或 Skill 索引是否纳入 `/local/agent/context-meta` 与 `Context Usage` 统计？
4. **长任务断流**：耗时可能超过 15~30s 的能力是否声明 `longRunning: true` 并脱离 HTTP SSE `abort` 信号，由后台 Job 完成并持久化结果？
5. **前置依赖自愈**：依赖本机快照、本机克隆或预览 token 时，能否自动复用/补建/刷新，或给出带跳转链接的可执行引导，而不是裸抛 404/409？
6. **查询下推与预算**：读工具是否把高频筛选维度（如 `release_date`、`release_name`、`keyword`、`ids`）下推到参数，且循环有单轮调用上限、总轮次、Token 与墙钟预算？
7. **空回复与格式漂移**：面对推理模型只吐 `reasoning_content` 不吐正文、或把 JSON 包进 Markdown 代码块/自然语言时，是否有兜底合成与容错解析？
8. **防幻觉与手工修订保护**：模型引用的 SHA、分支、文件路径是否经过确定性白名单校验？重新生成摘要/草稿时是否保留用户的手工修订？
9. **写操作确认与部分失败**：所有写/删意图是否强制经 `propose_*` 生成可编辑确认卡片（高危删改支持二次确认）？跨后端+本机两阶段操作是否支持 `partial_failed` 单点重试？
10. **设备边界与密钥隔离**：Git、目录、工具、模型调用是否严格留在客户端 `/local/*`（后端返回 `409 LOCAL_EXECUTION_REQUIRED`），AI 密钥永不进后端/Trace，本地状态按设备 `state.json` 覆盖？

---

## 3 级自动化护栏体系

| 层级               | 护栏形态                       | 落点与机制                                                                                                                                                                              | 适用范围                                                                                  |
| ------------------ | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| **L1（最高级）**   | 代码契约 / 静态门禁 / 回归单测 | `frontend/scripts/check-structure.mjs`、FastAPI `LocalExecutionRequired (409)`、`agent-routes.ts` / `chat-agent.ts` / `skills/` 边界校验与 `frontend/tests/`、`backend/tests/` 回归单测 | 凡是能用编译、静态检查、运行时校验或自动化测试写死的坑，一律下沉到 L1，让错误写法合不进去 |
| **L2（中级）**     | 设计评审前置 Checklist         | 本文顶部「Agent 新功能上线前 10 问」                                                                                                                                                    | 方案评审与新建 Agent 能力 / Skill 前强制逐条自检                                          |
| **L3（跨项目级）** | Agent 长期记忆（Rule / Skill） | 通过 `/learn` 提炼沉淀到用户级 `~/.gemini/config/` Rule 或 Skill                                                                                                                        | 多个项目都会复现的通用 Agent 工程规范与避坑经验                                           |

---

## 结构化台账（按 6 大维度）

### 1. 上下文与 Token 治理

#### [P-01] 工具结果暴力截断破坏合法 JSON，诱发模型误判与重试死循环

- **分类**：上下文与 Token 治理
- **踩坑现象 / 风险**：列表查询或提交详情输出过长时，直接对序列化后的 JSON 字符串做 `.slice()` 会截出半截非法 JSON，模型读到残缺结果后难以定位目标，容易反复调用或猜参穷举。
- **根因**：把长度上限直接裁在原始 JSON 字符串尾部，而不是包装成带截断元信息和收敛建议的结构化对象。
- **正确模式**：主对话工具输出统一走 `serializeToolOutput()`，超限（`28_000` 字符）时包装为合法 JSON `{ truncated: true, original_chars, hint, preview }`；子循环 `runAgentLoop()` 统一走 `serializeLoopToolOutput()`，超限（`10_000` 字符）时同样包装为合法 JSON 截断对象。
- **护栏落地**：`[已落地][代码]` `frontend/client/runtime/ai/chat-agent.ts`（`serializeToolOutput`）、`frontend/client/runtime/ai/agent-loop.ts`（`serializeLoopToolOutput`）；`[已落地][单测]` `frontend/tests/client/agent.test.ts`、`frontend/tests/runtime/code-search.test.mjs`（校验主对话与子循环工具超长输出均可 `JSON.parse`）。

#### [P-02] 多仓 diff / 源码扫描直接塞进主对话窗口，挤爆上下文

- **分类**：上下文与 Token 治理
- **踩坑现象 / 风险**：在主对话直接执行多仓 Staging 审查、分支审查或仓库扫描时，数十轮工具调用与 diff 细节滞留在对话历史里，迅速占满模型上下文窗口并干扰后续问答。
- **根因**：重型分析与日常对话共用同一条 `messages` 上下文，且缺少各分项 Token 占用的实时观测手段。
- **正确模式**：重型分析声明为 `mode: "isolated"` 的独立子执行 Skill，在独立循环和预算内跑完，只把精炼结论与确认卡片写回主对话；主对话限定滑动窗口 `CHAT_HISTORY_WINDOW = 16`，并通过 `/local/agent/context-meta` 与前端 `Context Usage` 面板实时展示估算与网关实测 `usage`。
- **护栏落地**：`[已落地][代码]` `frontend/client/runtime/ai/context-usage.ts`、`frontend/client/agent-routes.ts`（`/local/agent/context-meta`）、`frontend/src/pages/chat/ChatContextUsage.tsx`、`frontend/client/skills/types.ts`、`frontend/client/skills/runner.ts`；`[已落地][单测]` `frontend/tests/client/agent.test.ts`（`context-meta` 与网关 `usage` 记录）、`frontend/tests/web/chat.test.tsx`（`Context Usage` 与 `View Report`）。

---

### 2. 长任务与生命周期

#### [P-03] 长耗时审查挂在普通 SSE 上，切页或刷新即断流丢结果

- **分类**：长任务与生命周期
- **踩坑现象 / 风险**：用户触发多仓 Staging 审查或分支代码审查（耗时 60~120s），中途切换页面或刷新浏览器，SSE 断开触发 `request.raw.on("close", () => controller.abort())`，导致任务被中止、结果丢失。
- **根因**：HTTP SSE 连接生命周期与前端路由组件强绑定，未把后台任务执行与前端事件订阅解耦。
- **正确模式**：所有对话回合（含普通主对话、`/compact`、显式与 `run_skill` 间接调用的 Skill 以及 `/resume` 断点恢复）均由 `AgentTurnManager` 脱离 HTTP SSE 生命周期独立执行并落库，`raw.on("close")` 仅解除订阅不中止任务；`GET /local/agent/sessions/:id/stream` 先推 `snapshot` 再接续增量供切页/刷新重连，`POST /local/agent/sessions/:id/cancel` 作为唯一显式取消入口并向 `startSkillChatJob` 透传取消信号（同时保留 `/local/skill-runs/:jobId` 查询）。
- **护栏落地**：`[已落地][代码]` `frontend/client/agent-turn-runner.ts`、`frontend/client/agent-routes.ts`、`frontend/client/agent-run-routes.ts`、`frontend/client/skills/runner.ts`、`frontend/src/api/chat.ts`、`frontend/src/pages/chat/ChatPage.tsx`；`[已落地][单测]` `frontend/tests/client/agent-turn-lifecycle.test.ts`、`frontend/tests/client/architecture-regressions.test.ts`、`frontend/tests/web/chat-turn-lifecycle.test.tsx`。

#### [P-04] 多步骤前置依赖缺失直接裸抛错误，割裂对话流程

- **分类**：长任务与生命周期
- **踩坑现象 / 风险**：Staging 审查与分支审查依赖本机已生成最新审查快照 `snapshot.json`（`formatVersion >= 5`），仓库摘要依赖仓库已克隆到本机；对话入口若假设用户已手工完成前置步骤，会直接报错或返回 404。
- **根因**：把多页面手工操作顺序隐含成了对话触发的前置不变量，未在 Skill 编排层收口前置准备。
- **正确模式**：可自动补齐的前置步骤（如版本审查快照）由对话调用上下文注入 `ensureReleaseAudit(releaseId)` 自动复用或先建快照再进 AI 审查；不可静默代劳的前置步骤（如仓库未克隆）返回带详情页链接的明确指引，同时底层单步入口保留严格校验防止绕过。
- **护栏落地**：`[已落地][代码]` `frontend/client/skills/builtin/staging-review/skill.ts`（`ensureReleaseAudit` + `startStagingReview` 校验）、`frontend/client/skills/builtin/branch-review/skill.ts`、`frontend/client/skills/builtin/repo-summary/skill.ts`；`[已落地][单测]` `frontend/tests/client/staging-review.test.ts`（无快照拒绝启动）；`[待补][单测]` 对话触发 `staging-review` 自动先跑/复用本机快照的端到端单测。

---

### 3. 工具设计与查询下推

#### [P-05] 列表查询工具不带业务筛选条件，诱导模型猜编号穷举

- **分类**：工具设计与查询下推
- **踩坑现象 / 风险**：用户按发布日期或版本号查需求内容时，若 `search_requirements` / `list_releases` 缺少 `release_date`、`release_name`、`ids` 等参数或默认不带正文，模型会凭猜测编号反复发工具调用穷举。
- **根因**：工具参数设计停留在「全量列表 + 单一关键词」，未覆盖高频业务查询维度与关联正文。
- **正确模式**：将 `release_date`、`release_name`、`release_id`、`keyword`、`ids` 作为工具一等筛选参数下推；命中有明确筛选条件时默认带出截断保护后的 `content_md` 与 `acceptance_items`，版本查询直接内嵌版本内需求与取消计数，并在 System Prompt 与截断提示中明禁逐条穷举。
- **护栏落地**：`[已落地][代码]` `frontend/client/agent-tools.ts`（`search_requirements`、`list_releases`、System Prompt 规则 2）；`[已落地][单测]` `frontend/tests/client/agent.test.ts`（验证按 `release_date` 下推筛选、剔除取消项并带出正文与验收项）。

#### [P-06] 单轮工具调用扇出失控或重复错误调用，耗尽 Token 与超时预算

- **分类**：工具设计与查询下推
- **踩坑现象 / 风险**：模型单轮并发吐出大量细碎 `tool_calls`，或在参数持续报错时不断重试同一工具，导致快速触达网关超时或烧光 Token 预算。
- **根因**：循环编排层缺少单轮调用上限、同轮重复调用去重、连续失败熔断和末轮强制收口机制。
- **正确模式**：主对话设置 `MAX_AGENT_ROUNDS = 30`、`MAX_TOOL_CALLS_PER_ROUND = 8`（超限返回 `{ skipped: true, hint }`），末轮 `forceAnswer` 摘掉 `tools` 强制总结；审查子循环设置 `MAX_TOOL_ROUNDS = 200`、`MAX_TOOL_FAILURES = 6`、`MAX_TOKENS = 80_000`、`MAX_DURATION_MS = 300_000`，同轮相同 `(name, arguments)` 去重复用且参数被拒不消耗成功配额。
- **护栏落地**：`[已落地][代码]` `frontend/client/runtime/ai/chat-agent.ts`、`frontend/client/runtime/ai/agent-loop.ts`；`[已落地][单测]` `frontend/tests/runtime/ai-branch-review.test.mjs`（校验达到 `MAX_TOOL_ROUNDS` 停止、重复调用去重与 `MAX_TOOL_FAILURES` 熔断）。

---

### 4. 输出解析与防幻觉

#### [P-07] 推理模型只输出 `reasoning_content` 不出正文，导致空回复

- **分类**：输出解析与防幻觉
- **踩坑现象 / 风险**：推理类模型在工具调用后有时只流式返回 `reasoning_content` / `reasoning` 而 `content` 为空，用户看到空白回复或整轮直接失败。
- **根因**：默认假设模型结束 `tool_calls` 后必定返回非空 `delta.content`，且不同网关对思考字段及非 SSE 响应的封装不统一。
- **正确模式**：流式客户端同时兼容 `reasoning_content`、`reasoning` 与非 SSE JSON 降级；当无后续 `toolCalls` 且正文为空时，若已产生确认卡片则回填标准引导文案，否则追加无 `tools` 的收口提示自动触发一次补全合成，仍为空才报错。
- **护栏落地**：`[已落地][代码]` `frontend/client/runtime/ai/llm-client.ts`、`frontend/client/runtime/ai/chat-agent.ts`；`[已落地][单测]` `frontend/tests/client/agent.test.ts`（模拟仅输出 `reasoning_content` 触发空回复兜底合成）。

#### [P-08] 模型编造不存在的 SHA / 路径，或输出非标准 JSON / 漏段标记

- **分类**：输出解析与防幻觉
- **踩坑现象 / 风险**：审查结果中模型可能编造未出现过的提交 SHA、输出绝对路径或 `../` 越界路径；或者把 JSON 包进 Markdown 围栏/自然语言，或在 Staging 审查中漏写 `---script-changes---` 分隔符。
- **根因**：直接信任模型原始文本，缺少工具层沙箱校验与结果层确定性白名单过滤。
- **正确模式**：工具层执行前严格校验仓库/远端分支/`rev-parse --verify` SHA 与 `safeRelativePath` 防越界；解析层用 `acceptFindings()` 丢弃 `allowed` 集合外 SHA 和绝对路径，用 `splitScriptChangesOutput()` 缺标记时降级为 `incomplete`，并用容错 JSON 提取（剥离围栏与前后闲话）解析结构化输出。
- **护栏落地**：`[已落地][代码]` `frontend/client/skills/shared-tools/review-tools.ts`、`frontend/client/skills/shared-tools/repo-fs-tools.ts`、`frontend/client/skills/builtin/branch-review/skill.ts`（`acceptFindings`、`parseBranchReview`）、`frontend/client/runtime/reviews/script-changes.ts`（`splitScriptChangesOutput`）、`frontend/client/skills/builtin/push-plan/skill.ts`；`[已落地][单测]` `frontend/tests/runtime/ai-branch-review.test.mjs`（未知 SHA 丢弃、越界参数拦截、非 JSON 报错、缺标记降级）。

#### [P-09] 重新生成仓库 AI 摘要冲掉用户手工修订的业务画像

- **分类**：输出解析与防幻觉
- **踩坑现象 / 风险**：人工补充过仓库业务边界、领域术语和强/弱匹配词后，再次触发 AI 生成仓库摘要，新结果可能更空泛并覆盖掉已有手工修订。
- **根因**：把摘要重生当成无状态全量覆盖，未把上一版人工修订纳入输入与合并逻辑。
- **正确模式**：先由 `acceptRepoSummaryPrior()` 提取旧版修订写入 Prompt `priorRevision`；模型返回后由 `mergeRepoSummaryPrior()` 对 `matchTerms`、`matchHints.strong/weak` 取并集并在新结果字段为空时回退到用户版；对话内通过 `save_repo_summary` 确认卡片由用户二次核对后保存。
- **护栏落地**：`[已落地][代码]` `frontend/client/skills/builtin/repo-summary/skill.ts`（`acceptRepoSummaryPrior`、`mergeRepoSummaryPrior`）；`[已落地][单测]` `frontend/tests/runtime/repo-summary-scan.test.mjs`（`mergeRepoSummaryPrior keeps user match terms across regeneration`）。

---

### 5. 写操作安全与部分失败

#### [P-10] 写/删操作跳过确认，或因模糊匹配与本地脏改动误删数据

- **分类**：写操作安全与部分失败
- **踩坑现象 / 风险**：自然语言里一句「删掉库存需求」或「移除这个 Workspace」若直接落库/删盘，容易因名称歧义删错目标、误删已归档版本数据，或静默丢失本机未提交代码与 stash。
- **根因**：写操作直接绑定在模型 tool call 上，缺乏人工确认卡片、严格消歧、默认可逆策略和本地 Git 脏检查。
- **正确模式**：所有写/删意图仅允许调用 `propose_*` 工具生成可编辑确认卡片，执行权完全留给用户点击；删除类强制严格消歧（`resolveRequirementStrict` / `resolveWorkspaceStrict`）、拦截已归档内容、默认最小破坏（需求默认 `cancel` 进归档中心、本地 Workspace 默认只移除本机副本）；移除本机目录发现未提交/未推送改动时先返回 `requires_confirmation: true` 与 `warnings`，勾选风险确认前按钮保持禁用。
- **护栏落地**：`[已落地][代码]` `frontend/client/agent-tools.ts`、`frontend/client/agent-routes.ts`、`frontend/src/pages/chat/ChatActionCard.tsx`；`[已落地][单测]` `frontend/tests/client/agent.test.ts`（歧义拦截、已归档拦截、本地脏改动二次确认）、`frontend/tests/web/chat.test.tsx`（未勾选前按钮禁用断言）、`backend/tests/api/test_chats.py`。

#### [P-11] 双阶段操作中途失败，缺乏部分完成态与单点重试

- **分类**：写操作安全与部分失败
- **踩坑现象 / 风险**：创建本地 Workspace（写后端定义 → 本机挂载）、登记并克隆仓库（写后端 → 本机 clone）、删除本地 Workspace 及定义（清本机目录 → 删后端定义）及排期提交（预检 token 冲突 409）均跨越两阶段；第二阶段失败若只记 `failed` 重头再跑，会重复建记录或丢掉已完成阶段的状态。
- **根因**：动作卡片状态机缺少中间可恢复状态，也未记录第一阶段产物供幂等续跑。
- **正确模式**：动作卡片引入 `partial_failed` 状态并持久化第一阶段产物（如 `id`、`local_removed: true`），前端提供单点重试按钮透传 `retryMaterialize` / `retryClone` / `retryDeleteDefinition` 跳过已完成步骤；排期遇 `409` 时自动重拉 `schedule-preview` 刷新 `token` 并退回 `pending` 卡片供用户再确认。
- **护栏落地**：`[已落地][代码]` `backend/app/modules/chats/schemas.py`、`frontend/client/agent-routes.ts`、`frontend/src/pages/chat/ChatActionCard.tsx`；`[已落地][单测]` `frontend/tests/client/agent.test.ts`（排期 409 自动刷新预览、本地已删后端 503 进入 `partial_failed` 并单点重试成功）。

---

### 6. 架构边界与设备隔离

#### [P-12] 服务端误接管本机执行/AI 推理，或泄露 AI 密钥与本机路径

- **分类**：架构边界与设备隔离
- **踩坑现象 / 风险**：若把目录选择、Git 克隆、worktree 创建、工具启动或 AI 对话推理放到 FastAPI 后端执行，跨机部署时会作用在服务端机器而非用户电脑；同时若将 AI 密钥传进后端或把本机绝对路径写入明文 Trace，会导致凭证与环境泄露。
- **根因**：混淆「服务端机器（API 与持久化）」和「用户本机（客户端进程）」职责边界，或跨层反向导入破坏分层隔离。
- **正确模式**：所有本机操作与 AI 推理收敛在客户端 `/local/*`，FastAPI 对应路由统一抛 `LocalExecutionRequired`（HTTP `409 LOCAL_EXECUTION_REQUIRED`）；AI 密钥仅留在本机 `state.json`（对外只返回 `apiKeySet`）；审查轨迹通过 `openTrace(..., secretPaths)` 脱敏本机路径并设为 `0o600` 权限；静态门禁禁止 `frontend/src`、`frontend/client`、`frontend/client/runtime` 越界导入。
- **护栏落地**：`[已落地][门禁]` `frontend/scripts/check-structure.mjs`（`npm run structure:check`）；`[已落地][代码]` `backend/app/core/exceptions.py`、`backend/app/modules/{chats,settings,releases,repositories,workspaces}/router.py`、`frontend/client/state.ts`、`frontend/client/runtime/ai/trace.ts`；`[已落地][单测]` `backend/tests/api/test_chats.py`、`backend/tests/api/test_requirements.py`、`frontend/tests/client/server.test.ts`、`frontend/tests/client/state.test.ts`、`frontend/tests/client/agent.test.ts`（密钥永不进后端断言）、`frontend/tests/runtime/ai-branch-review.test.mjs`（Trace 脱敏与 `0o600` 权限）。

#### [P-13] 跨设备共用 Workspace 虚拟/本地状态或仓库本地路径，导致误判

- **分类**：架构边界与设备隔离
- **踩坑现象 / 风险**：A 电脑挂载了本地 Workspace 或克隆了仓库，B 电脑连接同一后端时，若直接信任数据库里的 `workspace.kind = "local"`，页面和 Agent 会误判 B 电脑存在本地副本，导致工具启动失败、目录缺失或删除确认提案出错。
- **根因**：将设备私有状态（本地挂载目录、本机克隆路径）当成了多设备共享的实体字段。
- **正确模式**：后端只存共享定义，当前电脑的虚拟/本地状态与仓库克隆状态一律以本机 `state.json`（`/local/mounts`、`state.mounts[ws.id]`、`state.repositoryPaths[repo.id]`）实时覆盖计算；浏览器统一经 `effectiveWorkspaceKind()` 判定，Agent 工具与执行路由实时读取当前设备 `state.mounts`（本机无副本时自动切换提示）。
- **护栏落地**：`[已落地][代码]` `frontend/client/state.ts`、`frontend/src/api/local.ts`（`effectiveWorkspaceKind`）、`frontend/client/agent-tools.ts`、`frontend/client/agent-routes.ts`；`[已落地][单测]` `frontend/tests/client/server.test.ts`（`/local/mounts`）、`frontend/tests/client/agent.test.ts`（按当前设备 `mounts` 区分虚拟与本地删除策略）。

#### [P-14] 磁盘热读 Skill 索引与进程内存 `run_skill` 枚举/处理器脱节，诱发模型误选枚举首项

- **分类**：架构边界与设备隔离
- **踩坑现象 / 风险**：新落盘的 `mode: "isolated"` Skill（或旧客户端进程未重启时）被 `loadSkillRegistry()` 实时读进 System Prompt 索引，但内存中的 `run_skill` 硬编码枚举与 `BUILTIN_HANDLERS` 尚未包含该 Skill；模型在思考中正确命中新 Skill 后，受工具枚举约束被迫夹逼落入 `enum[0]`（如 `staging-review`）并反复重试。
- **根因**：技能发现（实时扫盘 `SKILL.md`）与技能可执行列表（手写枚举 + 静态 `BUILTIN_HANDLERS`）维护了两套脱节数据源，未按当前进程实际可执行能力建立单一事实源。
- **正确模式**：由 `runner.ts` 导出 `listActiveSkillSummaries()` 与 `listRunnableIsolatedSkillIds()` 作为唯一事实源——`inline` Skill 全量暴露，`isolated` Skill 仅在当前进程 `BUILTIN_HANDLERS` 已注册时暴露；`run_skill` 的 `skill_id.enum`、System Prompt 索引、`/local/skills` 与 `/local/agent/context-meta` 全部从该单一源派生；空态快捷引导卡片同步支持 `skillId` 直挂隔离 Skill。
- **护栏落地**：`[已落地][代码]` `frontend/client/skills/runner.ts`（`listActiveSkillSummaries`、`listRunnableIsolatedSkillIds`）、`frontend/client/skills/skill-routes.ts`、`frontend/client/agent-routes.ts`、`frontend/src/pages/chat/ChatPage.tsx`；`[已落地][单测]` `frontend/tests/client/skills.test.ts`（无 handler 的 `isolated` Skill 不得进入 Prompt/枚举/`/local/skills`，同时校验 `inline` Skill 正例）、`frontend/tests/web/chat.test.tsx`。

#### [P-15] 子循环按累计 Token 硬中断、或超时误把 `tool_call` 过场话当终稿并因非流式 30s 断尾

- **分类**：长任务与生命周期
- **踩坑现象 / 风险**：多仓 `code-search` 与仓级 Sub-Agent 在 `runAgentLoop()` 中反复重发全量历史，按每轮 `prompt_tokens` 累加很快触发上限；此前达 `maxTokens` 或 `deadline` 时直接 `return { content, stop }`，既会丢弃刚读完的真实源码证据，又会把上一轮 `tool_call` 伴随的“发起第二波：”过场话误当成最终报告；同时最终合成 1.5 万字长报告若走非流式 30s 超时会在最后一步断连。
- **根因**：预算中断路径缺少“清零工具过场话 + 预留收口窗口（`reserveMs`）+ 携带完整工具历史的无工具流式收口”闭环，且混淆了主动优雅收口与硬超时中断。
- **正确模式**：每当一轮产出 `toolCalls` 时清零 `content`；支持 `LoopBudget.reserveMs` 在接近 `deadline` 或触达 `maxTokens` 且已有工具证据时，保留完整 `messages` 历史、摘掉 `tools` 并以 120s 流式 `streamChatCompletion` 完成最终收口，实时透传 `onContentDelta` 到 SSE 且标记 `graceful: true` 区分主动收口与硬超时；多仓初始目录超过 8 仓自动裁剪精简，按需由 `list_repos` 补查。
- **护栏落地**：`[已落地][代码]` `frontend/client/runtime/ai/agent-loop.ts`、`frontend/client/skills/builtin/code-search/skill.ts`、`frontend/client/skills/builtin/code-search/repo-worker.ts`、`frontend/client/skills/runner.ts`、`frontend/client/agent-routes.ts`；`[已落地][单测]` `frontend/tests/runtime/code-search.test.mjs`（`maxTokens` 无工具收口、`reserveMs` 不返回过场话、`graceful` 标记与流式 `onContentDelta` 透传）、`frontend/tests/client/code-search-skill.test.ts`（Sub-Agent 预算优雅收口与多仓精简目录）。

#### [P-16] 多仓聚合工具输出被默认上限截断、同仓换词重复派发，以及长路径 `...` 缩写诱发证据误报

- **分类**：输出解析与防幻觉
- **踩坑现象 / 风险**：4 仓并发的 `analyze_repos` 聚合 JSON 超过 10KB 默认单工具截断上限切掉第 4 仓成果，诱导协调器误判并重开新一波；仅按 `(repo, objective)` 去重容易被改写措辞绕过导致同一仓库重复跑两遍；模型在表格里把长 Java 包路径缩写为 `ms-service/.../Foo.java` 会被证据白名单误判为“本机仓库中不存在该文件”。
- **根因**：单工具截断未区分单文件工具与多仓聚合工具；波次去重粒度绑定易变文案而非仓库实体；证据校验未区分路径省略号缩写与真实编造。
- **正确模式**：`AgentTool` 支持按工具覆盖 `maxOutputChars`（`analyze_repos` 设为 `28_000`）并在总剩余时间不足 `55_000ms` 时拒绝再开新一波；同任务默认按仓库维度 `repoDispatchCount` 防重派（仅显式 `allow_revisit: true` 允许复查 1 次）；Prompt 严禁路径使用 `...` 省略号，同时 `EvidenceLedger.verifyMarkdownCitations()` 对含 `...` 的缩写坐标尝试唯一匹配本轮实读记录并归入 `abbreviatedRefs`，避免与真实编造混淆。
- **护栏落地**：`[已落地][代码]` `frontend/client/runtime/ai/agent-loop.ts`、`frontend/client/runtime/code-search/evidence.ts`、`frontend/client/skills/builtin/code-search/repo-worker.ts`、`frontend/client/skills/builtin/code-search/SKILL.md`、`frontend/client/skills/builtin/code-search/skill.ts`；`[已落地][单测]` `frontend/tests/runtime/code-search.test.mjs`（28KB 聚合输出不截断、缩写路径与假文件区分）、`frontend/tests/client/code-search-skill.test.ts`（按仓防重复派发）。

#### [P-17] Agent 全链路内部状态（逐轮报文、Sub-Agent 内部、静默护栏与动作轨迹）默认隐身，排查与学习全链路成为黑盒

- **分类**：架构边界与设备隔离
- **踩坑现象 / 风险**：主对话没有落盘 Trace、Sub-Agent 内部不回传步骤、工具原始返回与截断后给模型的版本差异不可见、分支审查丢弃的幻觉项与 `$task:*` 绑定解析全在内存静默完成，导致无法直观排查多轮 Token 膨胀、护栏触发原因和 Multi-Agent 编排细节。
- **根因**：此前仅面向最终用户渲染压缩后的步骤条，缺少独立于主 SSE 与业务数据库的本机全量事件飞行记录仪（Flight Recorder）。
- **正确模式**：在 `frontend/client/runtime/ai/flight-recorder.ts` 实现本机无截断 JSONL 飞行记录仪（`~/.cwm-client/agent-runs/`，POSIX `0o600`，FIFO 保留最近 500 次运行，仅由 `127.0.0.1` 本机 `/local/agent/runs/*` 暴露，绝不进 FastAPI/PostgreSQL）；按用户 0 隐藏 0 过滤要求保留完整请求头、本机路径、逐轮 `messages[]`、双版本工具输出、Sub-Agent 内部全循环、`EvidenceLedger` 全量明细与 `ActionCard`/`TaskPlan` 执行轨迹，并通过独立 `/local/agent/runs/:runId/stream` SSE 与 5 视图前端透视台（执行树 / Wire 报文 / 原始流 / 护栏与账本 / 8 层知识图谱）按需呈现（关闭时零开销）。
- **护栏落地**：`[已落地][代码]` `frontend/client/runtime/ai/flight-recorder.ts`、`frontend/client/agent-run-routes.ts`、`frontend/client/runtime/ai/{llm-client,chat-agent,agent-loop}.ts`、`frontend/client/skills/builtin/{code-search,staging-review,branch-review,repo-summary,push-plan}/`、`frontend/client/agent-action-executor.ts`、`frontend/src/lib/agent-xray-concepts.ts`、`frontend/src/pages/chat/xray/`；`[已落地][单测]` `frontend/tests/client/xray.test.ts`（主对话、Sub-Agent、护栏、TaskPlan 及 `apiKey` 永不进后端断言）、`frontend/tests/web/xray.test.tsx`（5 视图与 0 隐藏交互断言）。

#### [P-18] 会话自动压缩模型故障、MCP 写操作越权直调或声明式自定义 Skill 滥用写工具

- **分类**：上下文与 Token 治理 / 写操作安全与部分失败
- **踩坑现象 / 风险**：长会话触发自动 Compaction 时若摘要模型超时或报错直接抛异常会阻断正常对话；接入外部 MCP 服务器后若不区分只读与写操作会绕过人工确认卡片；开放自定义 `mode: isolated` Skill 若不限制声明工具白名单会导致未注册的孤儿内置 Skill 脑裂复发（P-14）或越权修改数据。
- **根因**：把扩展能力（摘要压缩、外部 MCP、声明式 Skill）当成无约束直通路径，缺少降级回退、读写分层门禁和显式白名单校验。
- **正确模式**：Compaction 模型调用失败时降级为确定性摘录 `buildExtractiveFallbackSummary()` 并记录 `P-18_compaction_fallback` 护栏，绝不阻断主对话；本机 MCP 客户端按 `ToolAnnotations` 与 `approvalPolicy` 判定只读，所有非只读 MCP 工具统一收口为 `call_mcp_tool` 确认卡片，且敏感 Header/Env 凭证对外脱敏；声明式自定义隔离 Skill 仅在显式声明 `runner: declarative` 或非空受控只读工具白名单时才生效，空 `tools` 的孤儿隔离 Skill 仍按 P-14 保持隔离过滤。
- **护栏落地**：`[已落地][代码]` `frontend/client/runtime/ai/compaction.ts`、`frontend/client/runtime/mcp/{types,client}.ts`、`frontend/client/mcp-routes.ts`、`frontend/client/skills/declarative-runner.ts`、`frontend/client/skills/runner.ts`；`[已落地][单测]` `frontend/tests/client/agent-extensions.test.ts`、`frontend/tests/client/skills.test.ts`、`backend/tests/api/test_chats.py`。

#### [P-19] 模型传参漂移绕过工具前置校验，导致脏参数直达业务处理函数或报错信息模糊

- **分类**：工具设计与查询下推
- **踩坑现象 / 风险**：LLM 在 Function Calling 中偶尔遗漏 `required` 字段、传入错误类型（如把 `integer`/`array` 写成 `string`）或超出枚举/边界，若不按工具声明的 JSON Schema 在执行前统一拦截，脏参数会穿透到业务函数或外部接口导致难排查的隐式失败。
- **根因**：仅依赖 `JSON.parse()` 校验对象结构，缺少运行时 JSON Schema 统一前置校验层。
- **正确模式**：在 `frontend/client/runtime/ai/schema-validator.ts` 提供轻量零依赖 JSON Schema 校验器，并在 `runChatAgentTurn` 与 `runAgentLoop` 调用 `tool.execute(args)` 前强制校验；不通过时不执行工具、直接返回包含 `validationErrors` 的结构化纠偏错误并记录 `P-19_tool_schema_validation` 透视台事件，引导模型下一轮自动修正。
- **护栏落地**：`[已落地][代码]` `frontend/client/runtime/ai/schema-validator.ts`、`frontend/client/runtime/ai/{chat-agent,agent-loop}.ts`；`[已落地][单测]` `frontend/tests/client/agent-core-pillars.test.ts`。

#### [P-20] LLM 网关或幂等 MCP 遇到 429/5xx 瞬态抖动直接中断多轮长任务

- **分类**：长任务与生命周期
- **踩坑现象 / 风险**：多轮 ReAct 或波次并发 Sub-Agent 运行中遇到模型网关限流（HTTP 429）或 502/503 网关抖动时，单次失败即抛出异常导致前面十几轮已取证成果作废；反之若无差别重试 401/400 或忽略 `deadline`，又会导致无效重试与超时雪崩。
- **根因**：HTTP 客户端缺少按状态码/网络异常分类的指数退避与随机抖动（Exponential Backoff + Jitter）重试策略。
- **正确模式**：在 `frontend/client/runtime/ai/retry.ts` 实现受控退避重试器：仅重试 `408/429/5xx` 与瞬态断链，优先遵循 `Retry-After` 头，绝不重试 `400/401/403/404` 或已取消的 `AbortSignal`，且绝不越过调用方剩余 `deadlineMs`；每次退避通过 `onRetry` 向透视台记录 `P-20_llm_backoff_retry` 事件。
- **护栏落地**：`[已落地][代码]` `frontend/client/runtime/ai/retry.ts`、`frontend/client/runtime/ai/llm-client.ts`、`frontend/client/runtime/mcp/client.ts`；`[已落地][单测]` `frontend/tests/client/agent-core-pillars.test.ts`。

#### [P-21] 跨轮重复参数/空查打转死循环消耗全部预算且缺乏状态机断点与反思闭环

- **分类**：长任务与生命周期 / 输出解析与防幻觉
- **踩坑现象 / 风险**：单轮去重（P-06）无法阻止模型跨多个轮次重复调用相同失败/空查工具，直到耗尽 30 轮上限；重型隔离 Skill 缺少显式 StateGraph 节点快照导致中途失败无法断点续跑；证据账本检出未实读引用后此前仅附页脚告警而未自动反思修订。
- **根因**：缺少跨轮语义死循环检测器、持久化 StateGraph Checkpointer 以及 Evaluator/Critic 有界反思闭环。
- **正确模式**：新增 `DoomLoopDetector`（`doom-loop.ts`）识别跨轮同参重复、连续报错与空查打转，首次注入纠偏提示、再次触发即熔断摘除工具收口（`P-21_doom_loop_detected` / `P-21_doom_loop_forced_close`）；新增 `StateGraph` + `FileCheckpointer`（`state-graph.ts`）为 `/code-search`、`/impact-analysis`、`/conflict-check` 提供条件边短路、HITL `interruptBefore` 与按 `threadId` 磁盘检查点恢复；新增 `runGroundedReflection`（`reflection.ts`）在证据账本检出未核验坐标时有界触发 Critic 修订并坚持无改善不覆盖。
- **护栏落地**：`[已落地][代码]` `frontend/client/runtime/ai/{doom-loop,state-graph,reflection,long-term-memory}.ts`、`frontend/client/skills/builtin/{code-search,impact-analysis,conflict-check}/skill.ts`；`[已落地][单测]` `frontend/tests/client/agent-core-pillars.test.ts`、`frontend/tests/web/xray.test.tsx`。

#### [P-22] 主对话需审批 MCP 工具走终态卡片直接终结回合且丢失观测结果，割裂 Planner-Executor 多步推理

- **分类**：长任务与生命周期 / 写操作安全与部分失败
- **踩坑现象 / 风险**：用户发起依赖多步探索的任务（如通过 MySQL MCP 查库 → 查表 → 查商品基础单位）时，首个需审批工具（如 `execute_sql`）触发 `call_mcp_tool` 确认卡片并立刻结束本轮对话；用户点击确认执行完卡片后，任务停在卡片结果不再自动继续规划下一轮，且即使手工追问，`formatActionCardsForHistory()` 也丢弃了 `call_mcp_tool` 的 `result.text`。
- **根因**：把「推理中途需要拿到真实观测再继续规划的 Tool-level HITL 审批」混同于「终态业务写操作卡片」；主对话 `runChatAgentTurn` 未接入 `StateGraph` + `FileCheckpointer` 的 `interruptBefore` / `resume` 状态机，卡片执行接口 `/local/agent/actions/:cardId/execute` 仅更新卡片状态后即终止，没有将真实输出回填回 `tool_call_id` 并恢复 Planner 循环。
- **正确模式**：主对话 `runChatAgentTurn` 以 `StateGraph("chat-agent-loop")`（`planner → execute_tools → interruptBefore(apply_approval) → planner`）编排并配以 `LazyInterruptFileCheckpointer`（正常对话零磁盘开销，遇 HITL 工具审批中断即原子刷盘完整消息/预算/死循环快照）；通过 `ChatAgentTool.prepareApproval` 区分可恢复工具审批与终态 `propose_*` 卡片，在卡片 `preview` 绑定 `checkpoint_thread_id` 与 `checkpoint_tool_call_id`；新增 `POST /local/agent/sessions/:id/resume` 按真实卡片状态（含用户编辑参数、并行多卡齐备校验与取消/失败回填）恢复同一 `threadId` 续跑，前端在卡片确认成功后自动流式续跑并保留断连/刷新兜底恢复按钮；同时在 `formatActionCardsForHistory()` 中保留 `call_mcp_tool` 参数与输出摘要。
- **护栏落地**：`[已落地][代码]` `frontend/client/runtime/ai/{state-graph,chat-agent,doom-loop}.ts`、`frontend/client/{mcp-routes,agent-routes,agent-action-executor}.ts`、`frontend/src/api/chat.ts`、`frontend/src/pages/chat/{ChatActionCard,ChatPage}.tsx`；`[已落地][单测]` `frontend/tests/client/chat-checkpoint-resume.test.ts`（双断点连续 SQL 推理、跨进程重启持久化恢复、用户改参回填、并行双卡分步审批与取消卡片）、`frontend/tests/client/agent-extensions.test.ts`、`frontend/tests/web/chat.test.tsx`。

#### [P-23] 多模态图片 base64 撑爆 Token 估算/X-Ray/检查点、历史重复视觉解析，以及纯文本模型遇 `image_url` 报错锁死会话

- **分类**：上下文与 Token 治理 / 长任务与生命周期 / 架构边界与设备隔离
- **踩坑现象 / 风险**：在对话中引入 `image_url`（`data:image/...;base64,...`）后，直接对 `req.body` 做 `JSON.stringify` 会把 1MB PNG 的 base64 误估成 ~36 万 Token 并错误触发自动 Compaction；多轮 ReAct 每次将 base64 写入 FlightRecorder JSONL 会迅速撑爆磁盘；StateGraph `safeCloneJson()` 对超 64KB 字符串的截断会直接撕裂 base64 破坏 HITL 断点恢复；每轮追问反复重发历史图片像素既浪费 Token 又会在切回纯文本模型（如 `deepseek-chat`）时引发 HTTP 400 锁死整条会话。
- **根因**：把巨型二进制 base64 当成普通文本透传进 Token 统计、日志落盘、检查点状态与多轮历史，且缺少视觉解析结果的持久化复用层与非视觉模型识别兜底。
- **正确模式**：图片二进制与解析摘要 `vision_summary` / `vision_model` 统一持久化于后端独立表 `chat_attachments`（`defer(data)` 避免列表/会话详情加载大对象）；Token 估算改用 `estimateImageTokens()`（按分辨率 Tile 计费）与 `estimateChatRequestBodyTokens()`；FlightRecorder 落盘与 `ChatAgentGraphState` 统一调用 `foldMessagesImagesForPersistence()` 将 base64 折叠为轻量 `attachment://<id>` 指针（仅在请求 LLM 前通过 `hydrateFoldedMessages()` 内存缓存还原）；支持独立可选 `vision` 角色前置同步解析落库（主纯文本推理模型只收文字解析），原生多模态主模型回合后异步静默落库 `vision_summary`（`inFlight` 去重），后续追问与 Compaction 常态直接复用已落库 `vision_summary` 零重复解析；遇网关拒图 400/422 通过 `VisionNotSupportedError` 转为中文配置引导并记录 `P-23_vision_model_unsupported`。
- **护栏落地**：`[已落地][代码]` `backend/app/modules/chats/{models,schemas,service,router,image_utils}.py`、`frontend/client/proxy.ts`、`frontend/client/agent-attachments.ts`、`frontend/client/runtime/ai/{attachments,vision-analyzer,llm-client,context-usage,wire-helpers,chat-agent,model-router,agent-loop}.ts`、`frontend/src/lib/{chat-image-upload,context-usage}.ts`、`frontend/src/pages/chat/{ChatImageLightbox,ChatAttachmentStrip,ChatComposer,ChatPage}.tsx`、`frontend/src/pages/chat/xray/XRayWireInspector.tsx`；`[已落地][单测]` `backend/tests/api/test_chats.py`、`frontend/tests/client/chat-images.test.ts`、`frontend/tests/web/chat-images.test.tsx`。

---

## 新增记录模板

后续每次修完棘手 Agent 问题或做完风险预判，按下面 5 字段追加（编号顺延为 `[P-17]`、……）：

```markdown
#### [P-XX] 一句话说清问题或风险

- **分类**：上下文与 Token 治理 / 长任务与生命周期 / 工具设计与查询下推 / 输出解析与防幻觉 / 写操作安全与部分失败 / 架构边界与设备隔离
- **踩坑现象 / 风险**：可观察到的故障现象或潜在危害。
- **根因**：从架构、生命周期或协议契约解释为什么必然发生。
- **正确模式**：长期可复用的正确设计与边界约定（附关键代码坐标）。
- **护栏落地**：`[已落地/待补][门禁/代码/单测]` 精确文件路径与校验点。
```
