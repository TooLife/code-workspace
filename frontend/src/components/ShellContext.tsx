import { createContext, useContext } from "react";

export type ShellActions = {
  openUpdateDialog: () => void;
};

export const ShellActionsContext = createContext<ShellActions>({
  openUpdateDialog: () => undefined,
});

export function useShellActions() {
  return useContext(ShellActionsContext);
}
