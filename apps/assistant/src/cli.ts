import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { ASSISTANT_PORT, ASSISTANT_VERSION } from "@code-workspace/contracts";
import { runGit } from "../../../packages/runtime/src/git/commands.ts";
import { gitExecution } from "../../../packages/runtime/src/git/context.ts";
import { configureAutostart, startAutostart } from "./autostart.ts";
import { buildAssistant } from "./server.ts";
import { StateStore, defaultStateDirectory } from "./state.ts";

export async function cli(args: string[], entry: string) {
  if (["-v", "--version", "version"].includes(args[0])) {
    console.log(ASSISTANT_VERSION);
    return;
  }
  const dirIndex = args.indexOf("--state-dir");
  const directory = dirIndex >= 0 ? path.resolve(args[dirIndex + 1]) : defaultStateDirectory();
  const command = args[0] || "status";
  const store = new StateStore(directory);
  const control = async (action: string) => {
    const response = await fetch(`http://127.0.0.1:${ASSISTANT_PORT}/control`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + store.state.controlKey,
      },
      body: JSON.stringify({ action }),
      signal: AbortSignal.timeout(3000),
    });
    const result = (await response.json()) as { error?: string; busy?: boolean; code?: string };
    if (!response.ok) throw new Error(result.error || "助手控制请求失败");
    return result;
  };
  async function start() {
    try {
      await control("status");
      console.log("Workspace 助手已运行");
      return;
    } catch {}
    if (store.state.autostart) await startAutostart();
    else {
      const log = fs.openSync(path.join(directory, "assistant.log"), "a", 0o600);
      const child = spawn(process.execPath, [entry, "serve", "--state-dir", directory], {
        detached: true,
        windowsHide: true,
        stdio: ["ignore", log, log],
        // Never inherit the package directory: Windows refuses to rename a directory that is
        // some live process's cwd, which makes `npm install -g` fail with EBUSY.
        cwd: directory,
      });
      child.unref();
      fs.closeSync(log);
    }
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      try {
        await control("status");
        console.log("Workspace 助手已启动");
        return;
      } catch {}
    }
    throw new Error("启动失败，请运行 cwm-assistant logs 检查端口和运行环境");
  }
  if (command === "serve") {
    const lock = path.join(directory, "process.lock");
    if (fs.existsSync(lock)) {
      const pid = Number(fs.readFileSync(lock, "utf8"));
      try {
        process.kill(pid, 0);
        throw new Error("Workspace 助手已运行");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        fs.unlinkSync(lock);
      }
    }
    fs.writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
    store.reload();
    store.recover();
    const { app, jobs } = await buildAssistant(store, {}, entry);
    app.post("/control", async (request, reply) => {
      const action = (request.body as { action: string }).action;
      if (action === "status")
        return {
          running: true,
          busy: jobs.busy(),
          version: store.state.identity.version,
          port: ASSISTANT_PORT,
          autostart: store.state.autostart,
        };
      if (action === "pair") return { code: store.pairingCode() };
      if (action === "stop") {
        if (jobs.busy())
          return reply.code(409).send({ error: "本地任务运行中，请等待完成或取消任务" });
        setTimeout(() => void app.close().then(() => process.exit(0)), 100);
        return { ok: true };
      }
      return reply.code(400).send({ error: "控制操作无效" });
    });
    app.addHook("onClose", async () => {
      fs.rmSync(lock, { force: true });
    });
    try {
      await app.listen({ host: "127.0.0.1", port: ASSISTANT_PORT });
    } catch (error) {
      fs.rmSync(lock, { force: true });
      throw error;
    }
    for (const signal of ["SIGTERM", "SIGINT"] as const)
      process.on(signal, () => void app.close().then(() => process.exit(0)));
    return;
  }
  if (command === "start") return start();
  if (command === "install") {
    const prefixIndex = args.indexOf("--prefix");
    // Kept in a local as well: the reloads below rebuild state from disk, and a failed autostart
    // registration skips the branch that would otherwise write this back.
    const installPrefix = prefixIndex >= 0 ? args[prefixIndex + 1] : store.state.installPrefix;
    if (installPrefix) store.state.installPrefix = installPrefix;
    // Driven by scripts/postinstall.mjs: the package was just (re)installed, so make it live
    // without asking the user anything. Working directory and workbench trust are settled later,
    // in the browser dialog.
    const running = await control("status").catch(() => undefined);
    if (running?.busy) {
      console.error(
        "本地任务运行中，已保留当前进程；任务结束后运行 cwm-assistant restart 完成更新。",
      );
      return;
    }
    if (running) {
      await configureAutostart(false, directory, entry).catch(() => {});
      await control("stop").catch(() => {});
      const deadline = Date.now() + 10_000;
      while (fs.existsSync(path.join(directory, "process.lock")) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    let autostart = false;
    try {
      await configureAutostart(true, directory, entry);
      autostart = true;
    } catch {
      // A root-owned HOME or a locked-down policy can reject LaunchAgents. A detached process
      // still gives the user a working assistant; the dialog can retry the login item later.
      console.error("未能注册登录自启动，助手将只作为后台进程运行。");
    }
    store.reload();
    store.state.autostart = autostart;
    if (installPrefix) store.state.installPrefix = installPrefix;
    store.save();
    await start();
    return;
  }
  if (command === "status") {
    try {
      console.log(JSON.stringify(await control("status"), null, 2));
    } catch {
      console.log("Workspace 助手未运行");
      process.exitCode = 1;
    }
    return;
  }
  if (command === "pair") {
    console.log("配对码（5 分钟有效）：" + (await control("pair")).code);
    return;
  }
  if (command === "logs") {
    const file = path.join(directory, "assistant.log");
    console.log(
      fs.existsSync(file)
        ? fs.readFileSync(file, "utf8").split("\n").slice(-100).join("\n")
        : "暂无日志",
    );
    return;
  }
  if (["stop", "restart", "uninstall"].includes(command)) {
    const running = await control("status").catch(() => undefined);
    if (running?.busy) throw new Error("本地任务运行中，暂不能停止或更新");
    const restoreAutostart = store.state.autostart && command === "restart";
    if (store.state.autostart) {
      await configureAutostart(false, directory, entry);
    }
    if (running) {
      await control("stop").catch(() => {});
      const deadline = Date.now() + 10_000;
      while (fs.existsSync(path.join(directory, "process.lock")) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (fs.existsSync(path.join(directory, "process.lock")))
        throw new Error("助手尚未停止，请稍后重试；未修改本地状态");
    }
    store.reload();
    store.state.autostart = restoreAutostart;
    store.save();
    if (restoreAutostart) await configureAutostart(true, directory, entry);
    if (command === "restart") await start();
    if (command === "uninstall") {
      store.state.bindings = [];
      delete store.state.pairing;
      store.save();
      console.log(
        "助手已停止并撤销配对；项目文件已保留。可执行 npm uninstall -g cwm-assistant 移除程序。 ",
      );
    }
    return;
  }
  if (command === "autostart") {
    if (!["enable", "disable"].includes(args[1])) throw new Error("请选择 enable 或 disable");
    if (await control("status").catch(() => undefined))
      throw new Error("请先运行 cwm-assistant stop，再修改自启动设置");
    const enabled = args[1] === "enable";
    await configureAutostart(enabled, directory, entry);
    store.state.autostart = enabled;
    store.save();
    return;
  }
  if (command === "doctor") {
    const gitVersion = await gitExecution
      .run({ executable: store.state.git }, () => runGit(os.homedir(), ["--version"]))
      .catch((error) => "不可用：" + (error as Error).message);
    console.log(
      JSON.stringify(
        {
          node: process.version,
          nodePath: process.execPath,
          entryExists: fs.existsSync(entry),
          git: store.state.git,
          gitVersion,
          platform: process.platform,
          rootExists: Boolean(store.state.root && fs.existsSync(store.state.root)),
          configuredWorkbenches: Object.keys(store.state.workbenches),
          autostart: store.state.autostart,
          process: await control("status").catch(() => "未运行"),
        },
        null,
        2,
      ),
    );
    return;
  }
  if (command === "setup") {
    const running = await control("status").catch(() => undefined);
    if (running)
      throw new Error(
        "助手已经运行。如需新浏览器配对，请执行 cwm-assistant pair；修改服务配置前请先 stop。",
      );
    // --root/--yes make setup a single non-interactive command:
    //   cwm-assistant setup --root ~/code-workspace --yes
    // Workbench origins are not recorded here: the assistant trusts any web workbench that
    // answers its identity endpoint with a valid center key.
    const flag = (name: string) => {
      const index = args.indexOf(name);
      return index >= 0 ? args[index + 1] : undefined;
    };
    const rootArg = flag("--root");
    const assumeYes = args.includes("--yes");
    const wantAutostart = args.includes("--autostart");
    const input = createInterface({ input: process.stdin, output: process.stdout });
    const ask = async (question: string) =>
      assumeYes ? "" : (await input.question(question)).trim();
    try {
      if (!assumeYes) {
        console.log("Node.js：" + process.version);
        try {
          console.log(
            await gitExecution.run({ executable: store.state.git }, () =>
              runGit(os.homedir(), ["--version"]),
            ),
          );
        } catch {
          console.log("尚未检测到 Git，完成配对后请在网页配置 Git 的绝对路径。");
        }
      }
      if (rootArg) {
        if (!path.isAbsolute(rootArg) || !fs.statSync(rootArg).isDirectory())
          throw new Error("工作目录必须是已存在的绝对路径");
        store.state.root = fs.realpathSync(rootArg);
      }
      const auto =
        wantAutostart || (!assumeYes && (await ask("登录电脑时自动启动？[Y/n] ")) !== "n");
      store.save();
      if (auto) {
        store.state.autostart = true;
        store.save();
        try {
          await configureAutostart(true, directory, entry);
        } catch (error) {
          store.reload();
          store.state.autostart = false;
          store.save();
          throw error;
        }
      }
      await start();
      console.log("请返回工作台页面，助手会自动完成连接。");
    } finally {
      input.close();
    }
    return;
  }
  throw new Error(
    "命令：setup | install | start | stop | restart | status | doctor | pair | autostart enable/disable | logs | uninstall",
  );
}
