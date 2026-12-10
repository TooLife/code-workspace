import path from "node:path";
import {
  MAX_ENTITIES,
  isGenericBoundaryName,
  isMigrationOrGeneratedPath,
  isTestOrFixturePath,
  readText,
  toPascalIdentifier,
  type EntityItem,
  type EntityScan,
  type ProjectStructureScan,
  type RepoFileSnapshot,
} from "./scan-fs.ts";

const PYTHON_NON_ENTITY_SUFFIX =
  /(?:Mixin|Request|Response|Create|Update|Patch|Query|Params|Input|Output|Payload|Body|Filter|Config|Settings|Meta)$/;
const TS_NON_ENTITY_SUFFIX =
  /(?:Props|State|Options|Config|Input|Output|Params|Request|Response|Dto|Context|Event|Action|Hook|Return|Result|Args)$/i;
const GO_NON_ENTITY_SUFFIX =
  /(?:Req|Request|Resp|Response|DTO|Config|Options|Client|Server|Handler|Service|Repo|Repository|Manager|Factory|Builder)$/;
const CS_NON_ENTITY_SUFFIX =
  /(?:Dto|ViewModel|Request|Response|Controller|Service|Repository|Config|Options|Middleware)$/;
const PROTO_NON_ENTITY_SUFFIX = /(?:Request|Response|Reply|Req|Resp|Empty)$/;
const GRAPHQL_SKIP_NAMES = new Set(["Query", "Mutation", "Subscription", "PageInfo"]);
const GRAPHQL_NON_ENTITY_SUFFIX = /(?:Input|Payload|Connection|Edge|Filter|OrderBy)$/;

function javaPackage(source: string) {
  const match = source.match(/^\s*package\s+([\w.]+)\s*;?/m);
  return match?.[1];
}

function javaClassName(relative: string, source: string) {
  const fromFile = path.basename(relative, ".java");
  const match = source.match(
    /\b(?:public\s+)?(?:abstract\s+|final\s+|sealed\s+)?(?:class|record)\s+([A-Za-z_][\w]*)/,
  );
  return match?.[1] || fromFile;
}

function looksLikeJvmEntity(scoped: string, source: string) {
  const lower = scoped.toLowerCase();
  if (
    /(?:^|\/)(?:entity|entities|po|pos|do|dos|domain\/entit(?:y|ies)|domain\/models?)\//.test(lower)
  ) {
    return true;
  }
  return /@(?:Entity|Table|TableName|Document)\b/.test(source);
}

export function scanJavaEntitiesFromSnapshot(snapshot: RepoFileSnapshot): EntityScan {
  const javaFiles = snapshot.files.filter(
    (entry) => entry.relative.endsWith(".java") && !isTestOrFixturePath(entry.scoped),
  );
  if (!javaFiles.length) {
    return {
      language: "none",
      languages: [],
      scanned: false,
      items: [],
      truncated: false,
      note: "当前仓库未发现 .java 源文件",
    };
  }
  const items: EntityItem[] = [];
  let truncated = false;
  for (const entry of javaFiles) {
    const source = readText(snapshot.root, entry.relative);
    if (!looksLikeJvmEntity(entry.scoped, source)) continue;
    if (items.length >= MAX_ENTITIES) {
      truncated = true;
      break;
    }
    items.push({
      name: javaClassName(entry.relative, source),
      path: entry.relative,
      package: javaPackage(source),
      kind: "entity",
      language: "java",
    });
  }
  items.sort((a, b) => a.path.localeCompare(b.path) || a.name.localeCompare(b.name));
  return {
    language: "java",
    languages: ["java"],
    scanned: true,
    items,
    truncated,
    ...(truncated ? { note: "实体数量超过 " + MAX_ENTITIES + "，已截断" } : {}),
  };
}

function extractKotlinEntities(relative: string, scoped: string, source: string): EntityItem[] {
  if (!looksLikeJvmEntity(scoped, source)) return [];
  const pkg = javaPackage(source);
  const found: EntityItem[] = [];
  const regex = /\b(?:data\s+|open\s+|sealed\s+|abstract\s+)?class\s+([A-Za-z_][\w]*)/g;
  for (const match of source.matchAll(regex)) {
    const name = match[1];
    if (!name || isGenericBoundaryName(name)) continue;
    found.push({ name, path: relative, package: pkg, kind: "entity", language: "kotlin" });
  }
  return found;
}

function extractPythonEntities(relative: string, scoped: string, source: string): EntityItem[] {
  const lower = scoped.toLowerCase();
  const inModelPath =
    /(?:^|\/)(?:models?|entities|domain)\//.test(lower) ||
    /(?:^|\/)(?:models|entities)\.py$/.test(lower);
  const hasOrmMarkers =
    /__tablename__\s*=|\bmapped_column\s*\(|\bmodels\.Model\b|\bSQLModel\b|\bDeclarativeBase\b|\bdb\.Model\b|\bTortoise\b|\bDocument\b/.test(
      source,
    );
  if (!inModelPath && !hasOrmMarkers) return [];

  const found: EntityItem[] = [];
  const classMatches = [...source.matchAll(/^class\s+([A-Za-z_][\w]*)\s*(?:\(([^)]*)\))?\s*:/gm)];
  for (let idx = 0; idx < classMatches.length; idx += 1) {
    const match = classMatches[idx]!;
    const name = match[1] || "";
    const bases = (match[2] || "").trim();
    if (!name || name.startsWith("_") || isGenericBoundaryName(name)) continue;
    if (name === "Base" || name === "DeclarativeBase" || name === "AbstractBase") continue;
    if (PYTHON_NON_ENTITY_SUFFIX.test(name)) continue;

    const start = match.index ?? 0;
    const nextStart = classMatches[idx + 1]?.index ?? source.length;
    const bodySnippet = source.slice(start, Math.min(nextStart, start + 1_200));

    const ormBase =
      /\b(?:Base|Model|SQLModel|Document|AbstractUser|AbstractBaseUser|DeclarativeBase)\b/.test(
        bases,
      ) ||
      /__tablename__\s*=|\bmapped_column\s*\(|\bColumn\s*\(|\bmodels\.[A-Z]\w+Field\b/.test(
        bodySnippet,
      );
    const domainModelClass =
      inModelPath &&
      !hasOrmMarkers &&
      (/\b(?:BaseModel|TypedDict|NamedTuple)\b/.test(bases) ||
        source.slice(Math.max(0, start - 80), start).includes("@dataclass"));

    if (ormBase || domainModelClass) {
      found.push({
        name,
        path: relative,
        kind: ormBase ? "entity" : "schema",
        language: "python",
      });
    }
  }
  return found;
}

function extractPrismaEntities(relative: string, source: string): EntityItem[] {
  const found: EntityItem[] = [];
  for (const match of source.matchAll(/^\s*model\s+([A-Za-z_][\w]*)\s*\{/gm)) {
    const name = match[1];
    if (!name || isGenericBoundaryName(name)) continue;
    found.push({ name, path: relative, kind: "schema", language: "prisma" });
  }
  return found;
}

function extractTsJsEntities(relative: string, scoped: string, source: string): EntityItem[] {
  const lower = scoped.toLowerCase();
  const lang = /\.(?:[cm]?ts|tsx)$/i.test(relative) ? "typescript" : "javascript";
  const found: EntityItem[] = [];
  const push = (name: string, kind: EntityItem["kind"] = "entity") => {
    const clean = name.trim();
    if (!clean || isGenericBoundaryName(clean)) return;
    if (!found.some((item) => item.name === clean)) {
      found.push({ name: clean, path: relative, kind, language: lang });
    }
  };

  // Decorated classes: TypeORM / MikroORM / NestJS Mongoose / Sequelize-TypeScript
  const decoratedClass =
    /@(?:Entity|Table|Schema|Model)\b[\s\S]{0,400}?\bexport\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_][\w]*)/g;
  for (const match of source.matchAll(decoratedClass)) {
    if (match[1]) push(match[1], "entity");
  }

  // Mongoose / Sequelize model registration
  const runtimeModel =
    /\b(?:mongoose\.model|sequelize\.define)\s*(?:<[^>]+>)?\(\s*["'`]([A-Za-z_][\w-]*)["'`]/g;
  for (const match of source.matchAll(runtimeModel)) {
    if (match[1]) push(toPascalIdentifier(match[1]), "entity");
  }

  // Drizzle table definitions
  const drizzleTable =
    /\bexport\s+const\s+([A-Za-z_][\w]*)\s*=\s*(?:pgTable|mysqlTable|sqliteTable)\s*\(/g;
  for (const match of source.matchAll(drizzleTable)) {
    if (match[1]) push(toPascalIdentifier(match[1]), "schema");
  }

  // Dedicated entity/model files
  const inEntityFile =
    /(?:\.entity|\.model|\.schema)\.[cm]?[jt]sx?$/i.test(lower) ||
    /(?:^|\/)(?:entities|entity|models|model|domain\/entit(?:y|ies)|domain\/models?)\//.test(lower);
  if (inEntityFile && !found.length) {
    for (const match of source.matchAll(
      /\bexport\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_][\w]*)/g,
    )) {
      if (match[1] && !TS_NON_ENTITY_SUFFIX.test(match[1])) {
        push(match[1], "entity");
      }
    }
    if (!found.length) {
      let count = 0;
      for (const match of source.matchAll(
        /\bexport\s+(?:interface|type)\s+([A-Z][A-Za-z0-9_]*)/g,
      )) {
        const name = match[1];
        if (!name || TS_NON_ENTITY_SUFFIX.test(name)) continue;
        push(name, "schema");
        count += 1;
        if (count >= 12) break;
      }
    }
  }

  return found;
}

function extractGoEntities(relative: string, scoped: string, source: string): EntityItem[] {
  const lower = scoped.toLowerCase();
  const inModelPath = /(?:^|\/)(?:model|models|entity|entities|domain|schema|ent\/schema)\//.test(
    lower,
  );
  const hasOrmMarkers =
    /func\s*\([^)]+\)\s*TableName\s*\(\)\s*string/.test(source) ||
    /`[^`]*\bgorm:"/.test(source) ||
    /\bent\.Schema\b/.test(source);
  if (!inModelPath && !hasOrmMarkers) return [];

  const found: EntityItem[] = [];
  for (const match of source.matchAll(/^\s*type\s+([A-Z][\w]*)\s+struct\b/gm)) {
    const name = match[1];
    if (!name || isGenericBoundaryName(name) || GO_NON_ENTITY_SUFFIX.test(name)) continue;
    found.push({ name, path: relative, kind: "entity", language: "go" });
  }
  return found;
}

function extractCSharpEntities(relative: string, scoped: string, source: string): EntityItem[] {
  const lower = scoped.toLowerCase();
  const inModelPath = /(?:^|\/)(?:entities|entity|models|model|domain)\//.test(lower);
  const hasOrmMarkers = /\[(?:Table|Entity)\b/.test(source) || /\bDbSet</.test(source);
  if (!inModelPath && !hasOrmMarkers) return [];

  const found: EntityItem[] = [];
  const push = (name: string) => {
    if (!name || isGenericBoundaryName(name) || CS_NON_ENTITY_SUFFIX.test(name)) return;
    if (!found.some((item) => item.name === name)) {
      found.push({ name, path: relative, kind: "entity", language: "csharp" });
    }
  };
  for (const match of source.matchAll(/\bDbSet<\s*([A-Za-z_][\w]*)\s*>/g)) {
    if (match[1]) push(match[1]);
  }
  if (inModelPath || /\[(?:Table|Entity)\b/.test(source)) {
    for (const match of source.matchAll(
      /\bpublic\s+(?:partial\s+|sealed\s+|abstract\s+)?(?:class|record)\s+([A-Za-z_][\w]*)/g,
    )) {
      if (match[1]) push(match[1]);
    }
  }
  return found;
}

function extractRustEntities(relative: string, scoped: string, source: string): EntityItem[] {
  const lower = scoped.toLowerCase();
  const inModelPath = /(?:^|\/)(?:models?|entities|domain|schema)\//.test(lower);
  const hasOrmMarkers =
    /#\[derive\([^)]*(?:Queryable|Insertable|DeriveEntityModel|FromRow)/.test(source) ||
    /#\[sea_orm\(/.test(source) ||
    /\btable!\s*\{/.test(source);
  if (!inModelPath && !hasOrmMarkers) return [];

  const found: EntityItem[] = [];
  const push = (name: string, kind: EntityItem["kind"] = "entity") => {
    if (!name || isGenericBoundaryName(name)) return;
    if (!found.some((item) => item.name === name)) {
      found.push({ name, path: relative, kind, language: "rust" });
    }
  };
  for (const match of source.matchAll(/\btable!\s*\{\s*([a-zA-Z_][\w]*)\s*\(/g)) {
    if (match[1]) push(toPascalIdentifier(match[1]), "schema");
  }
  for (const match of source.matchAll(/\bpub\s+struct\s+([A-Z][\w]*)\b/g)) {
    if (match[1] && !GO_NON_ENTITY_SUFFIX.test(match[1])) push(match[1], "entity");
  }
  return found;
}

function extractPhpEntities(relative: string, scoped: string, source: string): EntityItem[] {
  const lower = scoped.toLowerCase();
  const inModelPath = /(?:^|\/)(?:models?|entit(?:y|ies)|domain)\//.test(lower);
  const hasOrmMarkers =
    /\bextends\s+(?:Model|Authenticatable|Pivot|Eloquent)\b/.test(source) ||
    /(?:#\[ORM\\Entity|@ORM\\Entity)/.test(source);
  if (!inModelPath && !hasOrmMarkers) return [];

  const found: EntityItem[] = [];
  for (const match of source.matchAll(/\bclass\s+([A-Za-z_][\w]*)\b/g)) {
    const name = match[1];
    if (!name || isGenericBoundaryName(name) || CS_NON_ENTITY_SUFFIX.test(name)) continue;
    found.push({ name, path: relative, kind: "entity", language: "php" });
  }
  return found;
}

function extractProtoOrGraphql(relative: string, source: string): EntityItem[] {
  const found: EntityItem[] = [];
  if (relative.endsWith(".proto")) {
    for (const match of source.matchAll(/^\s*service\s+([A-Za-z_][\w]*)\s*\{/gm)) {
      if (match[1] && !isGenericBoundaryName(match[1])) {
        found.push({ name: match[1], path: relative, kind: "api", language: "protobuf" });
      }
    }
    for (const match of source.matchAll(/^\s*message\s+([A-Za-z_][\w]*)\s*\{/gm)) {
      const name = match[1];
      if (!name || isGenericBoundaryName(name) || PROTO_NON_ENTITY_SUFFIX.test(name)) continue;
      found.push({ name, path: relative, kind: "schema", language: "protobuf" });
    }
    return found.slice(0, 30);
  }
  if (relative.endsWith(".graphql") || relative.endsWith(".gql")) {
    for (const match of source.matchAll(/^\s*type\s+([A-Z][\w]*)\b/gm)) {
      const name = match[1];
      if (
        !name ||
        GRAPHQL_SKIP_NAMES.has(name) ||
        GRAPHQL_NON_ENTITY_SUFFIX.test(name) ||
        isGenericBoundaryName(name)
      ) {
        continue;
      }
      found.push({ name, path: relative, kind: "schema", language: "graphql" });
    }
    return found.slice(0, 30);
  }
  return [];
}

function summarizeLanguages(items: EntityItem[]): { language: string; languages: string[] } {
  const languages = [...new Set(items.map((item) => item.language).filter(Boolean) as string[])];
  languages.sort();
  if (!languages.length) return { language: "none", languages: [] };
  return {
    language: languages.length === 1 ? languages[0]! : "multi",
    languages,
  };
}

/**
 * 扫描多语言实体、Schema 或前端/接口仓库的页面与业务模块边界。
 * 1) 优先采集各后端/全栈语言的数据实体与 Schema；
 * 2) 若仓库不含数据库实体（如纯前端应用、无状态 BFF/网关），则回退采集页面、状态 Store 与接口模块边界。
 */
export function scanEntitiesFromSnapshot(
  snapshot: RepoFileSnapshot,
  structure?: ProjectStructureScan,
): EntityScan {
  const items: EntityItem[] = [];
  const seen = new Set<string>();
  let truncated = false;

  const addItem = (item: EntityItem) => {
    const key = `${item.path}#${item.name}`;
    if (seen.has(key)) return;
    if (items.length >= MAX_ENTITIES) {
      truncated = true;
      return;
    }
    seen.add(key);
    items.push(item);
  };

  for (const entry of snapshot.files) {
    if (truncated) break;
    if (isTestOrFixturePath(entry.scoped) || isMigrationOrGeneratedPath(entry.scoped)) continue;
    const rel = entry.relative;
    const lower = rel.toLowerCase();

    if (lower.endsWith(".java")) {
      const source = readText(snapshot.root, rel);
      if (looksLikeJvmEntity(entry.scoped, source)) {
        addItem({
          name: javaClassName(rel, source),
          path: rel,
          package: javaPackage(source),
          kind: "entity",
          language: "java",
        });
      }
    } else if (lower.endsWith(".kt")) {
      const source = readText(snapshot.root, rel);
      for (const item of extractKotlinEntities(rel, entry.scoped, source)) addItem(item);
    } else if (lower.endsWith(".py")) {
      const source = readText(snapshot.root, rel);
      for (const item of extractPythonEntities(rel, entry.scoped, source)) addItem(item);
    } else if (lower.endsWith(".prisma")) {
      const source = readText(snapshot.root, rel);
      for (const item of extractPrismaEntities(rel, source)) addItem(item);
    } else if (/\.(?:[cm]?[jt]s|tsx|jsx)$/i.test(lower)) {
      const source = readText(snapshot.root, rel);
      for (const item of extractTsJsEntities(rel, entry.scoped, source)) addItem(item);
    } else if (lower.endsWith(".go")) {
      const source = readText(snapshot.root, rel);
      for (const item of extractGoEntities(rel, entry.scoped, source)) addItem(item);
    } else if (lower.endsWith(".cs")) {
      const source = readText(snapshot.root, rel);
      for (const item of extractCSharpEntities(rel, entry.scoped, source)) addItem(item);
    } else if (lower.endsWith(".rs")) {
      const source = readText(snapshot.root, rel);
      for (const item of extractRustEntities(rel, entry.scoped, source)) addItem(item);
    } else if (lower.endsWith(".php")) {
      const source = readText(snapshot.root, rel);
      for (const item of extractPhpEntities(rel, entry.scoped, source)) addItem(item);
    } else if (lower.endsWith(".proto") || lower.endsWith(".graphql") || lower.endsWith(".gql")) {
      const source = readText(snapshot.root, rel);
      for (const item of extractProtoOrGraphql(rel, source)) addItem(item);
    }
  }

  if (items.length) {
    items.sort((a, b) => a.path.localeCompare(b.path) || a.name.localeCompare(b.name));
    const { language, languages } = summarizeLanguages(items);
    return {
      language,
      languages,
      scanned: true,
      items,
      truncated,
      ...(truncated ? { note: "实体数量超过 " + MAX_ENTITIES + "，已截断" } : {}),
    };
  }

  // 回退：纯前端或无状态 BFF/网关仓库，按页面、状态 Store 与接口/路由模块采集业务边界
  const surfaces = [
    ...(structure?.pages || []),
    ...(structure?.stores || []),
    ...(structure?.apis || []),
  ];
  for (const surface of surfaces) {
    addItem({
      name: surface.name,
      path: surface.path,
      kind: surface.kind,
      language: surface.language,
    });
  }

  if (items.length) {
    items.sort((a, b) => a.path.localeCompare(b.path) || a.name.localeCompare(b.name));
    const { language, languages } = summarizeLanguages(items);
    const hasPages = Boolean(structure?.pages.length);
    const hasApis = Boolean(structure?.apis.length);
    const note = truncated
      ? "边界模块数量超过 " + MAX_ENTITIES + "，已截断"
      : hasPages && !hasApis
        ? "前端型仓库，按页面与状态模块采集业务边界"
        : hasPages && hasApis
          ? "未发现数据库实体，已按页面、状态与接口模块采集业务边界"
          : "未发现数据库实体，已按路由/接口模块采集业务边界";
    return {
      language,
      languages,
      scanned: true,
      items,
      truncated,
      note,
    };
  }

  return {
    language: "none",
    languages: [],
    scanned: false,
    items: [],
    truncated: false,
    note: "当前仓库未识别到典型实体、页面或业务模块边界",
  };
}
