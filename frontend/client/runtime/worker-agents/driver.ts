/**
 * 声明式 Worker Agent Driver 注册中心。
 * 统一对外暴露所有已注册引擎的能力目录与会话工厂，消除上层调度与 UI 的硬编码分支。
 */
import { antigravityWorkerDriver } from "./drivers/antigravity.ts";
import { claudeWorkerDriver } from "./drivers/claude.ts";
import { codexWorkerDriver } from "./drivers/codex.ts";
import { grokWorkerDriver } from "./drivers/grok.ts";
import type {
  WorkerAgentAvailability,
  WorkerAgentDriver,
  WorkerAgentId,
  WorkerAgentOverrides,
  WorkerSession,
  WorkerSessionInitOptions,
} from "./types.ts";

export class WorkerDriverRegistry {
  private readonly drivers = new Map<WorkerAgentId, WorkerAgentDriver>();

  constructor(initialDrivers: WorkerAgentDriver[] = []) {
    for (const driver of initialDrivers) {
      this.register(driver);
    }
  }

  register(driver: WorkerAgentDriver): void {
    this.drivers.set(driver.id, driver);
  }

  get(agentId: WorkerAgentId): WorkerAgentDriver {
    const found = this.drivers.get(agentId);
    if (!found) {
      throw new Error(`未注册的 Worker Agent 驱动：${agentId}`);
    }
    return found;
  }

  listIds(): WorkerAgentId[] {
    return [...this.drivers.keys()];
  }

  detectAll(overrides?: WorkerAgentOverrides): WorkerAgentAvailability[] {
    return [...this.drivers.values()].map((driver) => driver.detect(overrides?.[driver.id]));
  }

  detect(agentId: WorkerAgentId, overrides?: WorkerAgentOverrides): WorkerAgentAvailability {
    return this.get(agentId).detect(overrides?.[agentId]);
  }

  async createSession(
    options: WorkerSessionInitOptions,
    overrides?: WorkerAgentOverrides,
  ): Promise<WorkerSession> {
    return await this.get(options.agentId).createSession(options, overrides?.[options.agentId]);
  }
}

export function createDefaultWorkerDriverRegistry(): WorkerDriverRegistry {
  return new WorkerDriverRegistry([
    claudeWorkerDriver,
    grokWorkerDriver,
    codexWorkerDriver,
    antigravityWorkerDriver,
  ]);
}

export const defaultWorkerDriverRegistry = createDefaultWorkerDriverRegistry();
