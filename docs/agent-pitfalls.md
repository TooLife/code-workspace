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
- **正确模式**：主对话工具输出统一走 `serializeToolOutput()`，超限（`28_000` 字符）时包装为合法 JSON `{ truncated: true, original_chars, hint, preview }`；子循环 `runAgentLoop()` 同样应采用合法 JSON 截断包装（当前仍为 `JSON.stringify(result).slice(0, 6000)`，需后续收敛一致）。
- **护栏落地**：`[已落地][代码]` `frontend/client/runtime/ai/chat-agent.ts`（`serializeToolOutput`）；`[已落地][单测]` `frontend/tests/client/agent.test.ts`（校验工具输出可 `JSON.parse`）；`[待补][代码+单测]` `frontend/client/runtime/ai/agent-loop.ts` 超 6000 字符截断改为合法 JSON 包装。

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
- **正确模式**：`longRunning: true` 的 Skill 走独立后台 Job（`startSkillChatJob` 中对 `longRunning` 剥离 HTTP `abort` 信号），SSE 仅作为事件订阅通道；结束后由 `onFinished` 直接落库或写回快照，并通过 `/local/skill-runs/:jobId`（及 `/local/staging-reviews/:jobId`）支持状态查询与恢复。
- **护栏落地**：`[已落地][代码]` `frontend/client/skills/runner.ts`（`startSkillChatJob`）、`frontend/client/skills/skill-routes.ts`、`frontend/client/skills/builtin/staging-review/SKILL.md`（`longRunning: true`）、`frontend/client/skills/builtin/branch-review/SKILL.md`（`longRunning: true`）；`[待补][单测]` `frontend/tests/client/agent.test.ts` 模拟中途断开 SSE 后校验后台 Job 仍完成并落库。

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
- **正确模式**：主对话设置 `MAX_AGENT_ROUNDS = 8`、`MAX_TOOL_CALLS_PER_ROUND = 8`（超限返回 `{ skipped: true, hint }`），末轮 `forceAnswer` 摘掉 `tools` 强制总结；审查子循环设置 `MAX_TOOL_ROUNDS = 200`、`MAX_TOOL_FAILURES = 6`、`MAX_TOKENS = 80_000`、`MAX_DURATION_MS = 300_000`，同轮相同 `(name, arguments)` 去重复用且参数被拒不消耗成功配额。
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

---

## 新增记录模板

后续每次修完棘手 Agent 问题或做完风险预判，按下面 5 字段追加（编号顺延为 `[P-14]`、……）：

```markdown
#### [P-XX] 一句话说清问题或风险

- **分类**：上下文与 Token 治理 / 长任务与生命周期 / 工具设计与查询下推 / 输出解析与防幻觉 / 写操作安全与部分失败 / 架构边界与设备隔离
- **踩坑现象 / 风险**：可观察到的故障现象或潜在危害。
- **根因**：从架构、生命周期或协议契约解释为什么必然发生。
- **正确模式**：长期可复用的正确设计与边界约定（附关键代码坐标）。
- **护栏落地**：`[已落地/待补][门禁/代码/单测]` 精确文件路径与校验点。
```
