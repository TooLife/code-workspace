import type { ChatMention } from "../api/chat.ts";

export type ChatHandoffState = {
  prefillSkillId?: string;
  prefillMentions?: ChatMention[];
  prefillInput?: string;
};

export function buildChatHandoffState(state: ChatHandoffState): ChatHandoffState {
  return state;
}
