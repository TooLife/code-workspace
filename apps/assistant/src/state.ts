import {
  ASSISTANT_VERSION,
  type DeviceIdentity,
  type LocalJob,
  type WorkspaceMount,
} from "@code-workspace/contracts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createIdentityKeys } from "../../../packages/runtime/src/assistant/tokens.ts";

import type { MountReceipt } from "./mount-receipts.ts";
import { queueMountReceipt } from "./mount-receipts.ts";

export interface Binding {
  id: string;
  workbenchId: string;
  origin: string;
  userId: string;
  browserId: string;
  secretHash: string;
}
export interface AssistantState {
  identity: DeviceIdentity & { privateKey: string };
  root: string;
  git: string;
  tools: Record<string, string>;
  workbenches: Record<string, { id: string; publicKey: string }>;
  bindings: Binding[];
  repositories: Record<string, string>;
  mounts: Record<string, WorkspaceMount>;
  jobs: Record<string, LocalJob>;
  mountSequence: number;
  mountReceipts: Record<string, MountReceipt>;
  activities: Record<string, LocalActivity>;
  removals: Record<string, WorkspaceMount>;
  pairing?: { hash: string; expiresAt: number; failures: number };
  autostart: boolean;
  /** OpenAI-compatible gateway used for push-plan drafts; it belongs to this machine, not the center. */
  ai?: { baseUrl: string; model: string; apiKey: string };
  /** npm global prefix recorded at install time; the daemon itself has no npm env. */
  installPrefix?: string;
  controlKey: string;
}
export interface LocalActivity {
  id: string;
  userId: string;
  workbenchId: string;
  state: LocalJob["state"];
  input: Record<string, unknown>;
  logs: string[];
  result?: Record<string, unknown>;
  error?: string;
}

export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const scopeKey = (workbenchId: string, userId: string, id: string) =>
  `${workbenchId}:${userId}:${id}`;
export function defaultStateDirectory() {
  return process.env.CWM_ASSISTANT_HOME || path.join(os.homedir(), ".cwm-assistant");
}
export class StateStore {
  readonly file: string;
  readonly state: AssistantState;
  constructor(
    readonly directory = defaultStateDirectory(),
    recoverJobs = false,
  ) {
    this.file = path.join(directory, "state.json");
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const existed = fs.existsSync(this.file);
    this.state = existed
      ? JSON.parse(fs.readFileSync(this.file, "utf8"))
      : {
          identity: {
            ...createIdentityKeys(),
            name: os.hostname(),
            platform: process.platform,
            version: ASSISTANT_VERSION,
          },
          root: "",
          git: "git",
          tools: {},
          workbenches: {},
          bindings: [],
          repositories: {},
          mounts: {},
          jobs: {},
          autostart: false,
        };
    const needsKey = !this.state.controlKey;
    this.state.activities ||= {};
    this.state.removals ||= {};
    this.state.mountReceipts ||= {};
    this.state.mountSequence ||= 0;
    this.state.controlKey ||= randomBytes(32).toString("base64url");
    if (!existed) {
      try {
        fs.writeFileSync(this.file, JSON.stringify(this.state, null, 2) + "\n", {
          flag: "wx",
          mode: 0o600,
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        this.reload();
      }
    } else if (needsKey) this.save();
    if (recoverJobs) this.recover();
  }
  recover() {
    this.state.identity.version = ASSISTANT_VERSION;
    for (const job of Object.values(this.state.jobs)) {
      if (["queued", "running"].includes(job.state)) {
        job.state = "interrupted";
        job.pendingSync = true;
        job.error = "助手已重启，请继续任务；将重新核验实际 Git 状态";
      }
    }
    for (const job of Object.values(this.state.activities)) {
      if (["running", "queued"].includes(job.state)) job.state = "interrupted";
    }
    for (const [key, mount] of Object.entries(this.state.removals)) {
      // Only reconcile a completed removal. Never resume destructive work on restart.
      if (!fs.existsSync(mount.directory)) {
        delete this.state.mounts[key];
        delete this.state.removals[key];
        queueMountReceipt(this, mount, "removed");
      }
    }
    this.save();
  }
  reload() {
    Object.assign(this.state, JSON.parse(fs.readFileSync(this.file, "utf8")));
  }
  save() {
    const temporary = this.file + "." + randomUUID() + ".tmp";
    try {
      fs.writeFileSync(temporary, JSON.stringify(this.state, null, 2) + "\n", {
        flag: "wx",
        mode: 0o600,
      });
      fs.renameSync(temporary, this.file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }
  pairingCode() {
    const code = randomBytes(5).toString("hex").toUpperCase();
    this.state.pairing = { hash: digest(code), expiresAt: Date.now() + 300_000, failures: 0 };
    this.save();
    return code;
  }
}
