import type { ChatMention } from "../api/chat.ts";
import type { ManagedCliPermissionMode } from "../api/local.ts";
import type { WorkerAgentId } from "../api/workspace-artifacts.ts";

export type ChatHandoffState = {
  prefillSkillId?: string;
  prefillMentions?: ChatMention[];
  prefillInput?: string;
  prefillWorkerAgents?: WorkerAgentId[];
  prefillPermissionMode?: ManagedCliPermissionMode;
  prefillAutoDispatch?: boolean;
  autoRunSkill?: boolean;
  autoSend?: boolean;
};

export function buildChatHandoffState(state: ChatHandoffState): ChatHandoffState {
  return state;
}
