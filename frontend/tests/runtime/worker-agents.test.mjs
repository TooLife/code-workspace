import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AcpSession,
  DesktopHandoffSession,
  WorkerDriverRegistry,
  WorkerSessionManager,
  antigravityWorkerDriver,
  claudeWorkerDriver,
  codexWorkerDriver,
  grokWorkerDriver,
} from "../../client/runtime/index.ts";

function writeMockAcpAgent(dir) {
  const mjsPath = path.join(dir, "mock-acp-agent.mjs");
  const src = `#!/usr/bin/env node
import readline from "node:readline";

let nextServerId = 1;
const pendingClientRequests = new Map();
let currentSessionId = "acp-sess-1";
let currentMode = "edit";
let cancelled = false;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

function sendClientRequest(method, params) {
  const id = nextServerId++;
  return new Promise((resolve, reject) => {
    pendingClientRequests.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    const waiter = pendingClientRequests.get(msg.id);
    if (waiter) {
      pendingClientRequests.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message));
      else waiter.resolve(msg.result);
    }
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mock-acp-worker", version: "1.0.0" },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    const mcpServers = msg.params?.mcpServers ?? [];
    const addDirs = msg.params?.additionalDirectories ?? [];
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: currentSessionId,
        meta: { pid: process.pid, mcpServers, addDirs },
      },
    });
    return;
  }

  if (msg.method === "session/set_mode") {
    currentMode = msg.params?.modeId || "edit";
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/cancel") {
    cancelled = true;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/prompt") {
    cancelled = false;
    const text = (msg.params?.prompt ?? []).map((p) => p.text || "").join(" ");

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: currentSessionId,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "分析任务上下文..." },
        },
      },
    });

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: currentSessionId,
        update: {
          sessionUpdate: "plan",
          entries: [
            { content: "读取代码", priority: "high", status: "completed" },
            { content: "修改核心实现", priority: "high", status: "in_progress" },
          ],
        },
      },
    });

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: currentSessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-1",
          title: "执行数据库迁移命令",
          kind: "execute",
          status: "pending",
          locations: [{ path: "src/app.ts" }],
        },
      },
    });

    if (text.includes("NEED_PERMISSION")) {
      const decision = await sendClientRequest("session/request_permission", {
        sessionId: currentSessionId,
        toolCall: {
          toolCallId: "tc-1",
          title: "运行 rm -rf dist && npm run build",
          kind: "execute",
          rawInput: { command: "rm -rf dist && npm run build" },
          locations: [{ path: "src/app.ts" }],
        },
        options: [
          { optionId: "allow_once", name: "允许一次", kind: "allow_once" },
          { optionId: "reject_once", name: "拒绝本次", kind: "reject_once" },
        ],
      });
      const outcomeText =
        decision?.outcome?.outcome === "selected"
          ? "PERM:" + decision.outcome.optionId
          : "PERM:cancelled";
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: currentSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "PID=" + process.pid + " " + outcomeText },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn" },
      });
      return;
    }

    if (text.includes("WAIT_CANCEL")) {
      for (let i = 0; i < 40 && !cancelled; i++) {
        await new Promise((r) => setTimeout(r, 30));
      }
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: cancelled ? "cancelled" : "end_turn" },
      });
      return;
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: currentSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "PID=" + process.pid + " ECHO:" + text },
        },
      },
    });

    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn" },
    });
  }
});
`;
  fs.writeFileSync(mjsPath, src, { mode: 0o755 });
  if (process.platform === "win32") {
    const cmdPath = path.join(dir, "mock-acp-agent.cmd");
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${mjsPath}" %*\r\n`, "utf8");
    return cmdPath;
  }
  return mjsPath;
}

test("AcpSession 完整双向 JSON-RPC 2.0 握手、流式事件、三档权限策略、常驻多轮复用与中断取消", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-acp-rt-"));
  const mockAcp = writeMockAcpAgent(tmp);

  try {
    // 1. plan 模式：自动拒绝高危执行权限，且收到 thought / plan / tool_call / message 事件
    const planEvents = [];
    const planSession = await AcpSession.connect(mockAcp, [], {
      agentId: "antigravity",
      cwd: tmp,
      additionalDirectories: [path.join(tmp, "extra-repo")],
      permissionMode: "plan",
      callbackEndpoint: {
        url: "http://127.0.0.1:4318/local/orchestrations/mcp/dsp-1",
        token: "tok-1",
      },
      onEvent: (ev) => planEvents.push(ev),
    });
    assert.equal(planSession.transport, "acp");
    assert.equal(planSession.isPersistent, true);
    assert.equal(planSession.externalSessionId, "acp-sess-1");

    const r1 = await planSession.sendTurn("NEED_PERMISSION 检查代码");
    assert.equal(r1.status, "succeeded");
    assert.match(r1.summary, /PERM:reject_once/);
    assert.ok(planEvents.some((e) => e.kind === "thought_delta"));
    assert.ok(planEvents.some((e) => e.kind === "plan_update" && e.entries.length === 2));
    assert.ok(planEvents.some((e) => e.kind === "tool_call" && e.toolCallId === "tc-1"));

    // 常驻进程第二轮复用：PID 完全一致，零进程冷启动
    const r2 = await planSession.sendTurn("第二轮追问");
    assert.equal(r2.status, "succeeded");
    const pid1 = /PID=(\d+)/.exec(r1.summary)?.[1];
    const pid2 = /PID=(\d+)/.exec(r2.summary)?.[1];
    assert.ok(pid1 && pid1 === pid2, `常驻 ACP 会话两轮应复用同一进程 PID (${pid1} vs ${pid2})`);

    // session/cancel 中断测试
    const cancelPromise = planSession.sendTurn("WAIT_CANCEL 耗时任务");
    await new Promise((r) => setTimeout(r, 80));
    await planSession.cancelTurn();
    const rCancel = await cancelPromise;
    assert.equal(rCancel.status, "cancelled");
    await planSession.close();

    // 2. edit 模式：高危 execute 桥接至 onPermissionRequest（Decision Gate）
    const permissionPrompts = [];
    const editSession = await AcpSession.connect(mockAcp, [], {
      agentId: "claude",
      cwd: tmp,
      permissionMode: "edit",
      onEvent: () => {},
      onPermissionRequest: async (prompt) => {
        permissionPrompts.push(prompt);
        return { outcome: "selected", optionId: "allow_once" };
      },
    });
    const rEdit = await editSession.sendTurn("NEED_PERMISSION 构造构建");
    assert.equal(permissionPrompts.length, 1);
    assert.match(permissionPrompts[0].title, /rm -rf dist/);
    assert.match(rEdit.summary, /PERM:allow_once/);
    await editSession.close();

    // 3. auto 模式：免交互自动放行
    const autoSession = await AcpSession.connect(mockAcp, [], {
      agentId: "codex",
      cwd: tmp,
      permissionMode: "auto",
      onEvent: () => {},
    });
    const rAuto = await autoSession.sendTurn("NEED_PERMISSION 自动执行");
    assert.match(rAuto.summary, /PERM:allow_once/);
    await autoSession.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("WorkerDriverRegistry 四引擎能力探测、WorkerSessionManager 落盘与 DesktopHandoffSession 透明交接", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-worker-reg-"));
  const home = path.join(tmp, "home");
  const mockAcp = writeMockAcpAgent(tmp);

  try {
    const registry = new WorkerDriverRegistry([
      claudeWorkerDriver,
      grokWorkerDriver,
      codexWorkerDriver,
      antigravityWorkerDriver,
    ]);
    const catalog = registry.detectAll({
      antigravity: { acpCommand: mockAcp },
      grok: { acpCommand: mockAcp },
    });
    assert.equal(catalog.length, 4);
    const agy = catalog.find((c) => c.agentId === "antigravity");
    const grok = catalog.find((c) => c.agentId === "grok");
    assert.equal(agy?.available, true);
    assert.equal(agy?.activeTransport, "acp");
    assert.equal(agy?.capabilities.interactivePermissions, true);
    assert.equal(grok?.available, true);
    assert.equal(grok?.activeTransport, "acp");

    const manager = new WorkerSessionManager(registry);
    let finishedRecord = null;
    const donePromise = new Promise((resolve) => {
      manager.startTurn({
        home,
        workspaceId: "ws-1",
        agentId: "antigravity",
        cwd: tmp,
        prompt: "实现统一驱动层",
        permissionMode: "edit",
        overrides: { antigravity: { acpCommand: mockAcp } },
        onTurnFinished: (rec) => {
          finishedRecord = rec;
          resolve(rec);
        },
      });
    });
    await donePromise;
    assert.ok(finishedRecord);
    assert.equal(finishedRecord.status, "succeeded");
    assert.equal(finishedRecord.transport, "acp");
    assert.equal(finishedRecord.planEntries?.length, 2);
    const persisted = manager.getSession(home, finishedRecord.sessionId);
    assert.equal(persisted?.sessionId, finishedRecord.sessionId);
    await manager.dispose();

    // DesktopHandoffSession 透明交接回执（不伪造无头流式完成）
    let launchedCwd = "";
    const handoffEvents = [];
    const handoffSession = new DesktopHandoffSession(
      "Antigravity App",
      async (cwd) => {
        launchedCwd = cwd;
      },
      {
        agentId: "antigravity",
        cwd: tmp,
        permissionMode: "edit",
        onEvent: (ev) => handoffEvents.push(ev),
      },
    );
    const handoffRes = await handoffSession.sendTurn("请帮我审查接口改动");
    assert.equal(handoffRes.status, "succeeded");
    assert.equal(handoffRes.stopReason, "desktop_handoff");
    assert.match(handoffRes.summary, /Antigravity App/);
    assert.equal(launchedCwd, tmp);
    assert.ok(
      handoffEvents.some((e) => e.kind === "session_ready" && e.transport === "desktop_handoff"),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("WorkerSessionManager 合并连续 message_delta 并保底留存早期 tool_call 不被 240 事件环挤掉", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-worker-coalesce-"));
  const home = path.join(tmp, "home");

  const fakeDriver = {
    id: "claude",
    agentId: "claude",
    displayName: "Fake Claude",
    shortLabel: "Claude",
    detect: () => ({
      agentId: "claude",
      displayName: "Fake Claude",
      shortLabel: "Claude",
      available: true,
      activeTransport: "acp",
      transports: [{ kind: "acp", available: true }],
      capabilities: {
        streaming: true,
        nativePlanStream: true,
        interactivePermissions: true,
        mcpInjection: true,
        multiTurnPersistent: true,
      },
    }),
    createSession: async (opts) => ({
      agentId: "claude",
      transport: "acp",
      isPersistent: false,
      sendTurn: async () => {
        const now = () => new Date().toISOString();
        opts.onEvent?.({
          seq: 1,
          timestamp: now(),
          kind: "session_ready",
          transport: "acp",
          externalSessionId: "ext-1",
        });
        opts.onEvent?.({
          seq: 2,
          timestamp: now(),
          kind: "tool_call",
          toolCallId: "tc-read-router",
          title: "Read src/router/index.js",
          status: "completed",
          filePaths: ["src/router/index.js"],
        });
        for (let i = 0; i < 320; i += 1) {
          opts.onEvent?.({
            seq: 3 + i,
            timestamp: now(),
            kind: "message_delta",
            text: `片段${i} `,
          });
        }
        opts.onEvent?.({
          seq: 325,
          timestamp: now(),
          kind: "turn_completed",
          stopReason: "end_turn",
          summary: "ok",
        });
        return { status: "succeeded", stopReason: "end_turn", summary: "ok" };
      },
      cancelTurn: async () => {},
      close: async () => {},
    }),
  };

  try {
    const manager = new WorkerSessionManager(new WorkerDriverRegistry([fakeDriver]));
    const rec = await new Promise((resolve) => {
      manager.startTurn({
        home,
        workspaceId: "ws-1",
        agentId: "claude",
        cwd: tmp,
        prompt: "读源码",
        permissionMode: "plan",
        onTurnFinished: (snapshot) => resolve(snapshot),
      });
    });
    assert.ok(
      rec.events.some((e) => e.kind === "tool_call" && e.toolCallId === "tc-read-router"),
      "320 次 message_delta 流式输出后，早期 tool_call 事件必须完整留存",
    );
    const deltaEvents = rec.events.filter((e) => e.kind === "message_delta");
    assert.ok(
      deltaEvents.length <= 5,
      `连续 message_delta 应合并为少量块（实际 ${deltaEvents.length} 条）`,
    );
    assert.match(deltaEvents.map((e) => e.text).join(""), /片段0 .*片段319/);
    await manager.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
