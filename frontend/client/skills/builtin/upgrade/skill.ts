import type { ChatActionProposal, ChatAgentStep } from "../../../runtime/index.ts";
import type {
  LoadedSkillDocument,
  RegisteredSkillHandler,
  SkillChatInvocation,
} from "../../types.ts";

function extractRequestedTag(userMessage: string): string | undefined {
  const match = /\b(v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(userMessage);
  return match?.[1];
}

function backendModeLabel(mode: string): string {
  if (mode === "local_source") return "同机源码后端（可自动同步依赖、迁移并重启）";
  if (mode === "docker_local") return "本机 Docker 容器（需手动拉取镜像并执行 make migrate）";
  if (mode === "remote") return "远程服务端机器（需由服务端同步升级并执行 make migrate）";
  return "未识别 / 离线后端";
}

function restartModeLabel(mode: string): string {
  if (mode === "launcher") return "内置托管启动器（npm start，支持无锁原地重启）";
  if (mode === "launchd") return "macOS launchd 守护进程";
  if (mode === "detached") return "独立进程自重启模式";
  return "开发热重载模式（dev:client）";
}

export const upgradeSkillHandler: RegisteredSkillHandler = {
  id: "upgrade",
  async executeFromChat(ctx: SkillChatInvocation, _doc: LoadedSkillDocument) {
    const manager = ctx.updateManager;
    if (!manager) {
      throw new Error("当前客户端实例未启用系统更新管理器");
    }

    const stepCheckId = "step-upgrade-check";
    const startedCheck = Date.now();
    const stepCheckBase: ChatAgentStep = {
      id: stepCheckId,
      kind: "tool",
      title: "检查 GitHub 最新版本与本机环境",
      subtitle: "System Updater",
      tool_name: "check_system_update",
      duration_ms: 0,
      status: "running",
      summary: "正在连接 GitHub Releases 并探测本机与服务端拓扑…",
      detail: "",
    };
    ctx.emitStep.start(stepCheckBase);

    const status = await manager.checkNow();
    const requestedTag = extractRequestedTag(ctx.userMessage);
    const hasTarget = Boolean(requestedTag || status.latestRelease?.tagName);

    ctx.emitStep.done({
      ...stepCheckBase,
      duration_ms: Math.max(1, Date.now() - startedCheck),
      status: status.checkError && !requestedTag ? "error" : "completed",
      summary: status.checkError
        ? status.checkError
        : status.hasUpdate && status.latestRelease
          ? `发现新版本 ${status.latestRelease.tagName}（当前 v${status.currentVersion}）`
          : status.noReleases
            ? `当前 v${status.currentVersion}（仓库尚未发布正式 Release）`
            : `当前已是最新版本 v${status.currentVersion}`,
      detail: JSON.stringify(
        {
          repo: status.repo,
          currentVersion: status.currentVersion,
          currentCommit: status.currentCommit,
          latestRelease: status.latestRelease?.tagName || null,
          restartMode: status.preflight.restartMode,
          backend: {
            mode: status.backend.mode,
            version: status.backend.version,
            alembicCurrent: status.backend.alembicCurrent,
            alembicHead: status.backend.alembicHead,
            schemaStatus: status.backend.schemaStatus,
          },
        },
        null,
        2,
      ),
    });

    if (status.checkError && !requestedTag) {
      const md = [
        `### 系统更新检查失败`,
        "",
        `- **当前客户端版本**：\`v${status.currentVersion}\`（\`${status.currentCommit || "unknown"}\`）`,
        `- **检查源**：\`${status.repo}\``,
        `- **错误信息**：${status.checkError}`,
        "",
        "请确认本机网络可访问 GitHub（或配置环境变量 `CWM_GITHUB_TOKEN` 提升接口配额）后再次运行 `/upgrade`。",
      ].join("\n");
      ctx.onTextDelta?.(md);
      return { markdown: md, proposals: [], usageTokens: 0 };
    }

    if (!requestedTag && !status.hasUpdate) {
      const lines = [
        `### 当前已是最新版本`,
        "",
        `- **客户端版本**：\`v${status.currentVersion}\`（\`${status.currentCommit || "unknown"}\`）`,
        `- **重启托管模式**：${restartModeLabel(status.preflight.restartMode)}`,
        `- **服务端状态**：${backendModeLabel(status.backend.mode)}${status.backend.version ? `（当前 \`v${status.backend.version}\`）` : ""}`,
      ];
      if (status.noReleases) {
        lines.push(
          `- **发布状态**：\`${status.repo}\` 尚未发布正式 GitHub Release（推送 \`vX.Y.Z\` 标签即可触发自动发布）。`,
        );
      } else if (
        status.latestRelease &&
        status.settings.ignoredVersion === status.latestRelease.version
      ) {
        lines.push(
          `- **提示**：最新版本 \`${status.latestRelease.tagName}\` 已被设为忽略，可在「设置 → 系统更新」恢复提醒或直接输入 \`/upgrade ${status.latestRelease.tagName}\` 升级。`,
        );
      }
      if (status.backend.schemaStatus === "pending_migration") {
        lines.push(
          "",
          `> **注意**：检测到服务端数据库当前版本（\`${status.backend.alembicCurrent || "未知"}\`）落后于代码最新迁移（\`${status.backend.alembicHead || "未知"}\`），请及时在服务端执行 \`make migrate\`。`,
        );
      } else if (status.backend.versionMismatch && status.backend.version) {
        lines.push(
          "",
          `> **注意**：服务端版本（\`v${status.backend.version}\`）与本机客户端（\`v${status.currentVersion}\`）不一致。${status.backend.upgradeHint}`,
        );
      }
      const md = lines.join("\n");
      ctx.onTextDelta?.(md);
      return { markdown: md, proposals: [], usageTokens: 0 };
    }

    if (!hasTarget) {
      const md = "未找到可用的目标 Release 标签。";
      ctx.onTextDelta?.(md);
      return { markdown: md, proposals: [], usageTokens: 0 };
    }

    const stepPlanId = "step-upgrade-plan";
    const startedPlan = Date.now();
    const stepPlanBase: ChatAgentStep = {
      id: stepPlanId,
      kind: "tool",
      title: "拉取目标标签并分析依赖与表结构变更",
      subtitle: "System Updater",
      tool_name: "inspect_upgrade_plan",
      duration_ms: 0,
      status: "running",
      summary: `正在只读获取 ${requestedTag || status.latestRelease?.tagName} 并扫描 Alembic 迁移脚本…`,
      detail: "",
    };
    ctx.emitStep.start(stepPlanBase);

    const plan = await manager.inspectUpgradePlan(requestedTag);

    ctx.emitStep.done({
      ...stepPlanBase,
      duration_ms: Math.max(1, Date.now() - startedPlan),
      status: plan.canProceed ? "completed" : "error",
      summary: plan.canProceed
        ? `变更分析完成：改动 ${plan.diff?.changedFilesCount ?? 0} 个文件，含 ${plan.diff?.migrations.length ?? 0} 个表结构迁移`
        : plan.blockers[0]?.message || "升级前置检查未通过",
      detail: JSON.stringify(
        {
          targetTag: plan.targetTag,
          canProceed: plan.canProceed,
          blockers: plan.blockers,
          warnings: plan.warnings,
          diff: plan.diff,
          needsOfflineHandoff: plan.needsOfflineHandoff,
        },
        null,
        2,
      ),
    });

    const mdLines: string[] = [
      `### 系统升级诊断报告：\`v${plan.currentVersion}\` → \`${plan.targetTag}\``,
      "",
      `- **运行托管模式**：${restartModeLabel(plan.preflight.restartMode)}`,
      `- **后端运行拓扑**：${backendModeLabel(plan.backend.mode)}${plan.backend.version ? `（当前 \`v${plan.backend.version}\`）` : ""}`,
    ];

    if (plan.diff) {
      mdLines.push(
        `- **代码变更规模**：共 **${plan.diff.changedFilesCount}** 个文件` +
          `（前端依赖锁：${plan.diff.lockfileChanged ? "有变更，将执行 `npm ci`" : "无变更"}；` +
          `后端代码：${plan.diff.backendChanged ? "有变更" : "无变更"}；` +
          `数据库表结构迁移：**${plan.diff.migrations.length} 个**）`,
      );
      if (plan.needsOfflineHandoff) {
        mdLines.push(
          "- **无锁安装策略**：由于依赖锁文件有变更，将由零依赖离线执行器先释放句柄后完成 `npm ci` 与构建再自动重启。",
        );
      }
    }

    if (plan.diff && plan.diff.migrations.length > 0) {
      mdLines.push("", "#### 数据库表结构变更预览（Alembic）", "");
      for (const item of plan.diff.migrations) {
        const riskTag = item.riskLevel === "destructive" ? " **[高危 DDL]**" : "";
        mdLines.push(`- \`${item.revision}\`（\`${item.file}\`）：${item.summary}${riskTag}`);
        if (item.destructiveOps.length > 0) {
          mdLines.push(`  - 涉及高危操作：${item.destructiveOps.join("、")}`);
        }
      }
      if (plan.backend.mode === "local_source") {
        mdLines.push(
          "",
          "> 同机源码后端将严格按「依赖与前端构建 → 尝试 `pg_dump` 逻辑备份 → 停旧后端 → 单事务 `alembic upgrade head` → 起新后端」顺序执行；若前序或迁移失败会自动回滚。",
        );
      } else {
        mdLines.push(
          "",
          `> **重要提醒**：当前后端处于 \`${plan.backend.mode}\` 模式，客户端**不会越权修改远端/容器数据库**。请在服务端同步更新并执行 \`make migrate\`。`,
        );
      }
    }

    if (plan.release?.body) {
      mdLines.push("", "#### Release Notes", "", plan.release.body);
    }

    if (plan.warnings.length > 0) {
      mdLines.push("", "#### 注意事项", "");
      for (const warn of plan.warnings) {
        mdLines.push(`- ${warn.message}`);
      }
    }

    if (!plan.canProceed) {
      mdLines.push("", "#### 已拦截自动升级（需先处理以下阻塞项）", "");
      for (const blocker of plan.blockers) {
        mdLines.push(`- **${blocker.code}**：${blocker.message}`);
        if (blocker.details?.length) {
          for (const item of blocker.details) {
            mdLines.push(`  - \`${item}\``);
          }
        }
      }
      const md = mdLines.join("\n");
      ctx.onTextDelta?.(md);
      return { markdown: md, proposals: [], usageTokens: 0 };
    }

    mdLines.push("", "前置检查全部通过，请核对下方升级确认卡片后点击执行。");
    const md = mdLines.join("\n");
    ctx.onTextDelta?.(md);

    const requiresRemoteSchemaAck = Boolean(
      plan.diff && plan.diff.migrations.length > 0 && plan.backend.mode !== "local_source",
    );
    const proposal: ChatActionProposal = {
      intent: "system_upgrade",
      title: `系统升级：v${plan.currentVersion} → ${plan.targetTag}`,
      payload: {
        target_tag: plan.targetTag,
        sync_backend: plan.backend.mode === "local_source" && Boolean(plan.diff?.backendChanged),
        force_cancel_active_tasks: false,
        confirm_remote_schema: !requiresRemoteSchemaAck,
      },
      preview: {
        from_version: plan.currentVersion,
        target_tag: plan.targetTag,
        target_version: plan.targetVersion,
        target_commit: plan.diff?.targetCommit.slice(0, 7) || "",
        changed_files_count: plan.diff?.changedFilesCount ?? 0,
        lockfile_changed: Boolean(plan.diff?.lockfileChanged),
        backend_changed: Boolean(plan.diff?.backendChanged),
        uv_lock_changed: Boolean(plan.diff?.uvLockChanged),
        needs_offline_handoff: plan.needsOfflineHandoff,
        restart_mode: plan.preflight.restartMode,
        backend_mode: plan.backend.mode,
        backend_version: plan.backend.version,
        backend_upgrade_hint: plan.backend.upgradeHint,
        migrations: plan.diff?.migrations ?? [],
        has_destructive_migration: Boolean(plan.diff?.hasDestructiveMigration),
        requires_remote_schema_ack: requiresRemoteSchemaAck,
        active_tasks: plan.activeTasks,
        release_url: plan.release?.htmlUrl || "",
      },
    };
    ctx.emitProposal(proposal);
    return {
      markdown: md,
      proposals: [proposal],
      usageTokens: 0,
      data: { targetTag: plan.targetTag, migrations: plan.diff?.migrations ?? [] },
    };
  },
};
