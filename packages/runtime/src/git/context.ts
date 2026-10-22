import { AsyncLocalStorage } from "node:async_hooks";

export const gitExecution = new AsyncLocalStorage<{ executable: string; signal?: AbortSignal }>();
