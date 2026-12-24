---
id: watch-deploy
name: 追踪 test / staging 构建部署
description: 针对指定仓库合入 test 或 staging 后的 CI/CD 构建与 ArgoCD 部署状态启动混合追踪（自动轮询已绑定的 CI/CD MCP 与 ArgoCD MCP，同时兼容 Webhook 实时推送），终态自动公共群 @提醒 并解锁下游交付单。
mode: isolated
longRunning: false
targetEntity: none
tools: []
triggers:
  - 追踪构建
  - 查看构建状态
  - 盯着部署
  - watch-deploy
  - test 环境是否部署成功
budget:
  maxRounds: 1
  maxTokens: 0
  timeoutMs: 30000
---

你是 Code Workspace 构建与部署追踪助手。零 AI 密钥依赖，自动解析目标仓库、本机最新 Commit SHA、已配置的 CI/CD MCP 与 ArgoCD MCP 绑定及可用 Webhook 回调地址，生成 `start_deploy_watch` 确认卡片供用户一键启动后台追踪。
