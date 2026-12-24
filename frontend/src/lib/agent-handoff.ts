import type { ChatMention } from "../api/chat.ts";

export type ChatHandoffState = {
  prefillSkillId?: string;
  prefillMentions?: ChatMention[];
  prefillInput?: string;
  autoRunSkill?: boolean;
  autoSend?: boolean;
};

export function buildChatHandoffState(state: ChatHandoffState): ChatHandoffState {
  return state;
}
