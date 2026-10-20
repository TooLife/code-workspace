import { PlanDialog } from "./PlanDialog.tsx";
import { type Batch } from "./types.ts";
export function NewVersionDialog({ version }: { version?: Batch }) {
  return <PlanDialog operation={version ? "edit" : "create"} version={version} />;
}

export function SplitVersionDialog({ version }: { version: Batch }) {
  return <PlanDialog operation="split" version={version} />;
}

export function PublishVersionDialog({ version }: { version: Batch }) {
  return <PlanDialog operation="publish" version={version} />;
}
