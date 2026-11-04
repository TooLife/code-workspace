import fs from "node:fs";
import path from "node:path";

export type EntityItem = { name: string; path: string; package?: string };

export type EntityScan = {
  language: "java" | "none";
  scanned: boolean;
  items: EntityItem[];
  truncated: boolean;
  note?: string;
};

export type TechStackScan = {
  items: string[];
  evidence: string[];
};

/** 单仓实体类采集上限，避免超大领域模型占满模型上下文。 */
export const MAX_ENTITIES = 200;
/** 单次目录遍历文件上限。 */
const MAX_FILES = 8_000;
const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "target",
  "build",
  "dist",
  "out",
  ".idea",
  ".vscode",
  "vendor",
  "__pycache__",
  ".gradle",
  "coverage",
]);

function walkFiles(root: string, subpath: string, visit: (relative: string) => void) {
  const base = subpath ? path.join(root, subpath) : root;
  if (!fs.existsSync(base)) return;
  let count = 0;
  const stack = [base];
  while (stack.length) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
        stack.push(path.join(current, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      count += 1;
      if (count > MAX_FILES) return;
      const absolute = path.join(current, entry.name);
      const relative = path.relative(root, absolute).split(path.sep).join("/");
      visit(relative);
    }
  }
}

function readText(root: string, relative: string, limit = 64_000) {
  try {
    const raw = fs.readFileSync(path.join(root, relative));
    return raw.subarray(0, limit).toString("utf8");
  } catch {
    return "";
  }
}

function javaClassName(relative: string, source: string) {
  const fromFile = path.basename(relative, ".java");
  const match = source.match(/\b(?:public\s+)?(?:abstract\s+|final\s+)?class\s+([A-Za-z_][\w]*)/);
  return match?.[1] || fromFile;
}

function javaPackage(source: string) {
  const match = source.match(/^\s*package\s+([\w.]+)\s*;/m);
  return match?.[1];
}

function looksLikeJavaEntity(relative: string, source: string) {
  const normalized = relative.toLowerCase();
  if (normalized.includes("/entity/") || normalized.startsWith("entity/")) return true;
  return /@(?:Entity|Table)\b/.test(source);
}

function hasJavaSources(root: string, subpath: string) {
  let found = false;
  walkFiles(root, subpath, (relative) => {
    if (relative.endsWith(".java")) found = true;
  });
  return found;
}

export function scanJavaEntities(root: string, subpath = ""): EntityScan {
  if (!hasJavaSources(root, subpath)) {
    return {
      language: "none",
      scanned: false,
      items: [],
      truncated: false,
      note: "首版仅扫描 Java 实体；当前仓库未发现 .java 源文件",
    };
  }
  const items: EntityItem[] = [];
  let truncated = false;
  walkFiles(root, subpath, (relative) => {
    if (truncated || !relative.endsWith(".java")) return;
    const source = readText(root, relative);
    if (!looksLikeJavaEntity(relative, source)) return;
    if (items.length >= MAX_ENTITIES) {
      truncated = true;
      return;
    }
    items.push({
      name: javaClassName(relative, source),
      path: relative,
      package: javaPackage(source),
    });
  });
  items.sort((a, b) => a.path.localeCompare(b.path));
  return {
    language: "java",
    scanned: true,
    items,
    truncated,
    ...(truncated ? { note: "实体数量超过 " + MAX_ENTITIES + "，已截断" } : {}),
  };
}

function uniquePush(target: string[], value: string) {
  if (value && !target.includes(value)) target.push(value);
}

function scanPom(root: string, relative: string, items: string[], evidence: string[]) {
  const text = readText(root, relative, 120_000);
  if (!text) return;
  evidence.push(relative);
  uniquePush(items, "Java");
  if (/spring-boot/i.test(text)) uniquePush(items, "Spring Boot");
  if (/spring-cloud/i.test(text)) uniquePush(items, "Spring Cloud");
  if (/mybatis/i.test(text)) uniquePush(items, "MyBatis");
  if (/hibernate|spring-data-jpa|jakarta\.persistence/i.test(text)) uniquePush(items, "JPA");
  if (/dubbo/i.test(text)) uniquePush(items, "Dubbo");
  if (/lombok/i.test(text)) uniquePush(items, "Lombok");
  if (/maven/i.test(relative) || /<project[\s>]/.test(text)) uniquePush(items, "Maven");
  const java = text.match(/<maven\.compiler\.(?:source|release)>\s*([\d.]+)\s*</);
  const javaAlt = text.match(/<java\.version>\s*([\d.]+)\s*</);
  const version = java?.[1] || javaAlt?.[1];
  if (version) uniquePush(items, "Java " + version);
}

function scanGradle(root: string, relative: string, items: string[], evidence: string[]) {
  const text = readText(root, relative);
  if (!text) return;
  evidence.push(relative);
  uniquePush(items, "Java");
  uniquePush(items, "Gradle");
  if (/spring-boot/i.test(text)) uniquePush(items, "Spring Boot");
  if (/mybatis/i.test(text)) uniquePush(items, "MyBatis");
}

function scanPackageJson(root: string, relative: string, items: string[], evidence: string[]) {
  const text = readText(root, relative);
  if (!text) return;
  try {
    const json = JSON.parse(text) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    evidence.push(relative);
    uniquePush(items, "JavaScript/TypeScript");
    const deps = { ...json.dependencies, ...json.devDependencies };
    for (const name of Object.keys(deps || {})) {
      if (name === "react" || name.startsWith("react-")) uniquePush(items, "React");
      if (name === "vue" || name.startsWith("vue-")) uniquePush(items, "Vue");
      if (name === "next") uniquePush(items, "Next.js");
      if (name === "express") uniquePush(items, "Express");
      if (name === "fastify") uniquePush(items, "Fastify");
      if (name.startsWith("@nestjs/")) uniquePush(items, "NestJS");
      if (name === "typescript") uniquePush(items, "TypeScript");
    }
  } catch {
    /* ignore malformed manifests */
  }
}

function scanGoMod(root: string, relative: string, items: string[], evidence: string[]) {
  const text = readText(root, relative);
  if (!text) return;
  evidence.push(relative);
  uniquePush(items, "Go");
  if (/gin-gonic\/gin/.test(text)) uniquePush(items, "Gin");
  if (/labstack\/echo/.test(text)) uniquePush(items, "Echo");
}

function scanCsproj(root: string, relative: string, items: string[], evidence: string[]) {
  const text = readText(root, relative);
  if (!text) return;
  evidence.push(relative);
  uniquePush(items, "C# /.NET");
  if (/Microsoft\.AspNetCore/i.test(text)) uniquePush(items, "ASP.NET Core");
  if (/EntityFramework/i.test(text)) uniquePush(items, "Entity Framework");
}

function scanCargo(root: string, relative: string, items: string[], evidence: string[]) {
  const text = readText(root, relative);
  if (!text) return;
  evidence.push(relative);
  uniquePush(items, "Rust");
}

function scanRequirements(root: string, relative: string, items: string[], evidence: string[]) {
  const text = readText(root, relative);
  if (!text) return;
  evidence.push(relative);
  uniquePush(items, "Python");
  if (/django/i.test(text)) uniquePush(items, "Django");
  if (/flask/i.test(text)) uniquePush(items, "Flask");
  if (/fastapi/i.test(text)) uniquePush(items, "FastAPI");
}

export function scanTechStack(root: string, subpath = ""): TechStackScan {
  const items: string[] = [];
  const evidence: string[] = [];
  walkFiles(root, subpath, (relative) => {
    const base = path.basename(relative);
    if (base === "pom.xml") scanPom(root, relative, items, evidence);
    else if (/^build\.gradle(\.kts)?$/.test(base)) scanGradle(root, relative, items, evidence);
    else if (base === "package.json") scanPackageJson(root, relative, items, evidence);
    else if (base === "go.mod") scanGoMod(root, relative, items, evidence);
    else if (base.endsWith(".csproj")) scanCsproj(root, relative, items, evidence);
    else if (base === "Cargo.toml") scanCargo(root, relative, items, evidence);
    else if (/^requirements(.+)?\.txt$/i.test(base))
      scanRequirements(root, relative, items, evidence);
  });
  return { items, evidence: evidence.slice(0, 40) };
}

export function scanRepositorySummaryInput(root: string, subpath = "") {
  return {
    entities: scanJavaEntities(root, subpath),
    techStack: scanTechStack(root, subpath),
  };
}
