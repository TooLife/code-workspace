import { scanEntitiesFromSnapshot, scanJavaEntitiesFromSnapshot } from "./scan-entities.ts";
import {
  MAX_ENTITIES,
  collectRepoFiles,
  type EntityItem,
  type EntityKind,
  type EntityScan,
  type ManifestMeta,
  type ProjectKind,
  type ProjectStructureScan,
  type SurfaceItem,
  type TechStackScan,
} from "./scan-fs.ts";
import { scanProjectStructureFromSnapshot } from "./scan-structure.ts";
import { scanTechStackFromSnapshot } from "./scan-tech-stack.ts";

export {
  MAX_ENTITIES,
  type EntityItem,
  type EntityKind,
  type EntityScan,
  type ManifestMeta,
  type ProjectKind,
  type ProjectStructureScan,
  type SurfaceItem,
  type TechStackScan,
};

/** 仅扫描 Java 实体类（保留兼容导出）。多语言/前后端仓库请使用 `scanEntities` 或 `scanRepositorySummaryInput`。 */
export function scanJavaEntities(root: string, subpath = ""): EntityScan {
  return scanJavaEntitiesFromSnapshot(collectRepoFiles(root, subpath));
}

export function scanTechStack(root: string, subpath = ""): TechStackScan {
  return scanTechStackFromSnapshot(collectRepoFiles(root, subpath));
}

export function scanProjectStructure(root: string, subpath = ""): ProjectStructureScan {
  const snapshot = collectRepoFiles(root, subpath);
  const techStack = scanTechStackFromSnapshot(snapshot);
  return scanProjectStructureFromSnapshot(snapshot, techStack);
}

export function scanEntities(root: string, subpath = ""): EntityScan {
  const snapshot = collectRepoFiles(root, subpath);
  const techStack = scanTechStackFromSnapshot(snapshot);
  const structure = scanProjectStructureFromSnapshot(snapshot, techStack);
  return scanEntitiesFromSnapshot(snapshot, structure);
}

export function scanRepositorySummaryInput(root: string, subpath = "") {
  const snapshot = collectRepoFiles(root, subpath);
  const techStack = scanTechStackFromSnapshot(snapshot);
  const structure = scanProjectStructureFromSnapshot(snapshot, techStack);
  const entities = scanEntitiesFromSnapshot(snapshot, structure);
  return {
    entities,
    techStack,
    structure,
  };
}
