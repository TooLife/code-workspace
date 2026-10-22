export interface ConfigurationDraft {
  scope: string;
  root: string;
  git: string;
  dirty: { root: boolean; git: boolean };
}
export type ConfigurationAction =
  | { type: "hydrate"; scope: string; root: string; git: string }
  | { type: "change"; field: "root" | "git"; value: string }
  | { type: "saved"; scope: string; root: string; git: string };

export const emptyConfigurationDraft: ConfigurationDraft = {
  scope: "",
  root: "",
  git: "git",
  dirty: { root: false, git: false },
};

/** Heartbeats update saved values without overwriting unsaved user input. */
export function configurationDraft(
  draft: ConfigurationDraft,
  action: ConfigurationAction,
): ConfigurationDraft {
  if (action.type === "change")
    return {
      ...draft,
      [action.field]: action.value,
      dirty: { ...draft.dirty, [action.field]: true },
    };
  if (action.type === "saved") {
    if (draft.scope !== action.scope) return draft;
    return {
      ...draft,
      dirty: {
        root: draft.dirty.root && draft.root !== action.root,
        git: draft.dirty.git && draft.git !== action.git,
      },
    };
  }
  if (draft.scope !== action.scope)
    return {
      scope: action.scope,
      root: action.root,
      git: action.git,
      dirty: { root: false, git: false },
    };
  return {
    ...draft,
    root: draft.dirty.root ? draft.root : action.root,
    git: draft.dirty.git ? draft.git : action.git,
  };
}
