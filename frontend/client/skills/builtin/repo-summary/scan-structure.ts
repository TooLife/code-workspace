import path from "node:path";
import {
  isGenericBoundaryName,
  isMigrationOrGeneratedPath,
  isTestOrFixturePath,
  languageFromExtension,
  readText,
  toPascalIdentifier,
  uniquePush,
  type ManifestMeta,
  type ProjectKind,
  type ProjectStructureScan,
  type RepoFileSnapshot,
  type SurfaceItem,
  type TechStackScan,
} from "./scan-fs.ts";

const FRONTEND_TECH_MARKERS = new Set([
  "React",
  "Vue",
  "Next.js",
  "Nuxt",
  "Angular",
  "Svelte",
  "SolidJS",
  "Astro",
  "Remix",
  "Umi",
  "Taro",
  "uni-app",
  "React Native",
  "Flutter",
  "Android",
  "Jetpack Compose",
  "WeChat MiniProgram",
  "Electron",
  "Tauri",
  "Ant Design",
  "Element Plus",
  "Element UI",
  "Naive UI",
  "Arco Design",
  "Material UI",
  "Vuetify",
]);

const BACKEND_TECH_MARKERS = new Set([
  "Spring Boot",
  "Spring Cloud",
  "MyBatis",
  "MyBatis-Plus",
  "JPA",
  "Dubbo",
  "Quarkus",
  "Micronaut",
  "Netty",
  "FastAPI",
  "Django",
  "Flask",
  "Starlette",
  "Tornado",
  "SQLAlchemy",
  "Tortoise ORM",
  "SQLModel",
  "Express",
  "Fastify",
  "NestJS",
  "Koa",
  "Hono",
  "Egg.js",
  "Midway",
  "Prisma",
  "TypeORM",
  "Drizzle ORM",
  "Sequelize",
  "Mongoose",
  "MikroORM",
  "Gin",
  "Echo",
  "Fiber",
  "Chi",
  "Kratos",
  "Go-Zero",
  "Hertz",
  "Kitex",
  "GORM",
  "Ent",
  "ASP.NET Core",
  "Entity Framework",
  "Dapper",
  "SqlSugar",
  "ABP",
  "Actix Web",
  "Axum",
  "Rocket",
  "Diesel",
  "SeaORM",
  "SQLx",
  "Laravel",
  "Symfony",
  "ThinkPHP",
  "Hyperf",
  "Yii",
  "Doctrine",
  "Rails",
  "gRPC",
]);

const FULLSTACK_META_FRAMEWORKS = new Set([
  "Next.js",
  "Nuxt",
  "Remix",
  "Astro",
  "Electron",
  "Tauri",
]);
const PAGE_EXTENSIONS = /\.(?:tsx|jsx|vue|svelte|astro|ts|js)$/i;

function clipDescription(value: string | undefined): string | undefined {
  const clean = String(value || "")
    .replace(/\s+/g, " ")
    .trim();
  return clean ? clean.slice(0, 180) : undefined;
}

function cleanReadmeExcerpt(raw: string): string | undefined {
  const lines = raw
    .replace(/<!--[\s\S]*?-->/g, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => {
      if (!line) return false;
      if (/^\[!\[/.test(line) || /^!\[/.test(line)) return false;
      if (/^<img\b/i.test(line) || /^<a\b[^>]*>\s*<img\b/i.test(line)) return false;
      if (/^[-*_]{3,}$/.test(line)) return false;
      return true;
    });
  const joined = lines.join("\n").trim();
  return joined ? joined.slice(0, 600) : undefined;
}

function parseTomlSectionField(text: string, section: string, field: string): string | undefined {
  const sectionPattern = new RegExp(`\\[${section}\\]([\\s\\S]*?)(?:\\n\\[|$)`);
  const block = text.match(sectionPattern)?.[1] || text;
  const fieldPattern = new RegExp(`^\\s*${field}\\s*=\\s*["']([^"'\\n]+)["']`, "m");
  return clipDescription(block.match(fieldPattern)?.[1]);
}

function extractWorkspaces(snapshot: RepoFileSnapshot): string[] {
  const workspaces: string[] = [];
  for (const entry of snapshot.files) {
    if (entry.depth > 1 || isTestOrFixturePath(entry.scoped)) continue;
    const base = path.basename(entry.relative);
    if (base === "package.json") {
      try {
        const json = JSON.parse(readText(snapshot.root, entry.relative)) as {
          workspaces?: string[] | { packages?: string[] };
        };
        const list = Array.isArray(json.workspaces)
          ? json.workspaces
          : Array.isArray(json.workspaces?.packages)
            ? json.workspaces.packages
            : [];
        for (const item of list) uniquePush(workspaces, String(item).trim());
      } catch {
        /* ignore */
      }
    } else if (base === "pnpm-workspace.yaml") {
      const text = readText(snapshot.root, entry.relative);
      for (const match of text.matchAll(/^\s*-\s*["']?([^"'\n#]+)["']?/gm)) {
        uniquePush(workspaces, match[1]?.trim() || "");
      }
    } else if (base === "pom.xml" && entry.depth === 0) {
      const text = readText(snapshot.root, entry.relative, 120_000);
      for (const match of text.matchAll(/<module>\s*([^<\s]+)\s*<\/module>/g)) {
        uniquePush(workspaces, match[1]?.trim() || "");
      }
    } else if (/^settings\.gradle(\.kts)?$/.test(base) && entry.depth === 0) {
      const text = readText(snapshot.root, entry.relative);
      for (const match of text.matchAll(/include\s*\(?\s*["']([^"']+)["']/g)) {
        uniquePush(workspaces, match[1]?.replace(/^:/, "").trim() || "");
      }
    } else if (base === "Cargo.toml" && entry.depth === 0) {
      const text = readText(snapshot.root, entry.relative);
      const block = text.match(/\[workspace\][\s\S]*?members\s*=\s*\[([\s\S]*?)\]/)?.[1];
      if (block) {
        for (const match of block.matchAll(/["']([^"']+)["']/g)) {
          uniquePush(workspaces, match[1]?.trim() || "");
        }
      }
    } else if (base === "go.work" && entry.depth === 0) {
      const text = readText(snapshot.root, entry.relative);
      for (const match of text.matchAll(/^\s*(?:use\s+)?(\.\/[^\s)]+)/gm)) {
        uniquePush(workspaces, match[1]?.replace(/^\.\//, "").trim() || "");
      }
    }
  }
  return workspaces.slice(0, 30);
}

function extractManifests(snapshot: RepoFileSnapshot): {
  manifests: ManifestMeta[];
  rootPackageLooksLikeLibrary: boolean;
} {
  const manifests: ManifestMeta[] = [];
  let rootPackageLooksLikeLibrary = false;

  for (const entry of snapshot.files) {
    if (entry.depth > 2 || isTestOrFixturePath(entry.scoped)) continue;
    if (manifests.length >= 10) break;
    const base = path.basename(entry.relative);

    if (base === "package.json") {
      try {
        const json = JSON.parse(readText(snapshot.root, entry.relative)) as {
          name?: string;
          description?: string;
          scripts?: Record<string, string>;
          exports?: unknown;
          main?: string;
          module?: string;
          types?: string;
          typings?: string;
          workspaces?: unknown;
        };
        const scripts = Object.keys(json.scripts || {}).slice(0, 10);
        manifests.push({
          path: entry.relative,
          ...(json.name ? { name: String(json.name).slice(0, 80) } : {}),
          ...(clipDescription(json.description)
            ? { description: clipDescription(json.description) }
            : {}),
          ...(scripts.length ? { scripts } : {}),
        });
        if (
          entry.depth === 0 &&
          !json.workspaces &&
          Boolean(json.exports || ((json.main || json.module) && (json.types || json.typings)))
        ) {
          rootPackageLooksLikeLibrary = true;
        }
      } catch {
        /* ignore */
      }
    } else if (base === "pyproject.toml") {
      const text = readText(snapshot.root, entry.relative);
      const name =
        parseTomlSectionField(text, "project", "name") ||
        parseTomlSectionField(text, "tool\\.poetry", "name");
      const description =
        parseTomlSectionField(text, "project", "description") ||
        parseTomlSectionField(text, "tool\\.poetry", "description");
      manifests.push({
        path: entry.relative,
        ...(name ? { name } : {}),
        ...(description ? { description } : {}),
      });
    } else if (base === "pom.xml" && entry.depth <= 1) {
      const text = readText(snapshot.root, entry.relative, 64_000);
      const withoutParent = text.replace(/<parent>[\s\S]*?<\/parent>/, "");
      const name = clipDescription(
        withoutParent.match(/<name>\s*([^<]+)\s*<\/name>/)?.[1] ||
          withoutParent.match(/<artifactId>\s*([^<]+)\s*<\/artifactId>/)?.[1],
      );
      const description = clipDescription(
        withoutParent.match(/<description>\s*([^<]+)\s*<\/description>/)?.[1],
      );
      manifests.push({
        path: entry.relative,
        ...(name ? { name } : {}),
        ...(description ? { description } : {}),
      });
    } else if (base === "Cargo.toml" && entry.depth <= 1) {
      const text = readText(snapshot.root, entry.relative);
      const name = parseTomlSectionField(text, "package", "name");
      const description = parseTomlSectionField(text, "package", "description");
      if (name || description) {
        manifests.push({
          path: entry.relative,
          ...(name ? { name } : {}),
          ...(description ? { description } : {}),
        });
      }
    } else if (base === "composer.json" && entry.depth <= 1) {
      try {
        const json = JSON.parse(readText(snapshot.root, entry.relative)) as {
          name?: string;
          description?: string;
        };
        manifests.push({
          path: entry.relative,
          ...(json.name ? { name: String(json.name).slice(0, 80) } : {}),
          ...(clipDescription(json.description)
            ? { description: clipDescription(json.description) }
            : {}),
        });
      } catch {
        /* ignore */
      }
    } else if (base === "pubspec.yaml" && entry.depth <= 1) {
      const text = readText(snapshot.root, entry.relative);
      const name = clipDescription(text.match(/^name:\s*(.+)$/m)?.[1]);
      const description = clipDescription(text.match(/^description:\s*["']?([^"'\n]+)["']?/m)?.[1]);
      manifests.push({
        path: entry.relative,
        ...(name ? { name } : {}),
        ...(description ? { description } : {}),
      });
    }
  }

  return { manifests, rootPackageLooksLikeLibrary };
}

function extractReadmeExcerpt(snapshot: RepoFileSnapshot): string | undefined {
  const candidates = snapshot.files
    .filter((entry) => entry.depth === 0 && /^readme(?:\.[a-z-]+)?\.md$/i.test(entry.scoped))
    .sort((a, b) => {
      const aExact = a.scoped.toLowerCase() === "readme.md" ? 0 : 1;
      const bExact = b.scoped.toLowerCase() === "readme.md" ? 0 : 1;
      return aExact - bExact || a.scoped.localeCompare(b.scoped);
    });
  for (const entry of candidates) {
    const excerpt = cleanReadmeExcerpt(readText(snapshot.root, entry.relative, 8_192));
    if (excerpt) return excerpt;
  }
  return undefined;
}

function pageNameFromSegments(segments: string[]): string {
  const meaningful = segments
    .map((seg) => seg.replace(/\.[^.]+$/, ""))
    .filter((seg) => {
      if (!seg) return false;
      if (/^\(.+\)$/.test(seg) || /^\[.+\]$/.test(seg)) return false;
      const lower = seg.toLowerCase();
      return lower !== "index" && lower !== "page" && lower !== "+page" && lower !== "route";
    });
  if (!meaningful.length) return "";
  return meaningful.slice(-2).map(toPascalIdentifier).join("");
}

function extractPages(snapshot: RepoFileSnapshot): SurfaceItem[] {
  const pages: SurfaceItem[] = [];
  const seen = new Set<string>();
  const addPage = (name: string, relPath: string, language?: string) => {
    const clean = name.trim();
    if (!clean || isGenericBoundaryName(clean)) return;
    const key = `${relPath}#${clean}`;
    if (seen.has(key) || pages.length >= 40) return;
    seen.add(key);
    pages.push({ name: clean, path: relPath, kind: "page", language });
  };

  for (const entry of snapshot.files) {
    if (pages.length >= 40) break;
    if (isTestOrFixturePath(entry.scoped) || isMigrationOrGeneratedPath(entry.scoped)) continue;
    const scoped = entry.scoped;
    const lower = scoped.toLowerCase();

    // WeChat MiniProgram app.json pages
    if (path.basename(scoped) === "app.json" && entry.depth <= 2) {
      try {
        const json = JSON.parse(readText(snapshot.root, entry.relative, 32_000)) as {
          pages?: unknown[];
          subpackages?: Array<{ root?: string; pages?: unknown[] }>;
          subPackages?: Array<{ root?: string; pages?: unknown[] }>;
        };
        if (Array.isArray(json.pages)) {
          for (const pagePath of json.pages) {
            if (typeof pagePath !== "string") continue;
            const name = pageNameFromSegments(pagePath.split("/").slice(1));
            addPage(name || toPascalIdentifier(pagePath), pagePath, "miniprogram");
          }
        }
        for (const sub of [...(json.subpackages || []), ...(json.subPackages || [])]) {
          const rootSeg = String(sub.root || "").replace(/^\/+|\/+$/g, "");
          for (const subPage of sub.pages || []) {
            if (typeof subPage !== "string") continue;
            const full = rootSeg ? `${rootSeg}/${subPage}` : subPage;
            const name = pageNameFromSegments(full.split("/"));
            addPage(name, full, "miniprogram");
          }
        }
      } catch {
        /* ignore */
      }
      continue;
    }

    if (!PAGE_EXTENSIONS.test(scoped)) continue;
    if (/(?:^|\/)(?:components?|hooks?|utils?|styles?|types?|api|services?)\//i.test(lower)) {
      continue;
    }

    // Next.js App Router / SvelteKit: app/**/page.{tsx,jsx,ts,js} or routes/**/+page.svelte
    const appRouter = scoped.match(/(?:^|\/)(?:src\/)?(?:app|routes)\/(.+)\/(?:\+?page)\.[^/]+$/i);
    if (appRouter?.[1]) {
      const name = pageNameFromSegments(appRouter[1].split("/"));
      addPage(name, entry.relative, languageFromExtension(entry.relative));
      continue;
    }

    // Standard pages/views/screens/features directories
    const dirMatch = scoped.match(/(?:^|\/)(?:src\/)?(?:pages|views|screens|features)\/(.+)$/i);
    if (!dirMatch?.[1]) continue;
    const parts = dirMatch[1].split("/");
    const fileStem = path.basename(parts[parts.length - 1] || "").replace(/\.[^.]+$/, "");
    const lowerStem = fileStem.toLowerCase();

    if (lowerStem === "index" || lowerStem === "page") {
      const name = pageNameFromSegments(parts.slice(0, -1));
      addPage(name, entry.relative, languageFromExtension(entry.relative));
    } else if (
      /(?:Page|View|Screen)$/.test(fileStem) ||
      /[-_.](?:page|view|screen)$/i.test(fileStem) ||
      parts.length === 1
    ) {
      addPage(toPascalIdentifier(fileStem), entry.relative, languageFromExtension(entry.relative));
    }
  }

  pages.sort((a, b) => a.path.localeCompare(b.path) || a.name.localeCompare(b.name));
  return pages;
}

function extractStores(snapshot: RepoFileSnapshot): SurfaceItem[] {
  const stores: SurfaceItem[] = [];
  const seen = new Set<string>();
  for (const entry of snapshot.files) {
    if (stores.length >= 20) break;
    if (isTestOrFixturePath(entry.scoped) || isMigrationOrGeneratedPath(entry.scoped)) continue;
    if (!/\.(?:[cm]?[jt]s|tsx|jsx)$/i.test(entry.scoped)) continue;
    const lower = entry.scoped.toLowerCase();
    const isStorePath =
      /(?:^|\/)(?:src\/)?(?:stores?|state)\/[^/]+$/.test(lower) ||
      /\.store\.[cm]?[jt]s$/.test(lower);
    if (!isStorePath) continue;
    const stem = path
      .basename(entry.relative)
      .replace(/\.store\.[cm]?[jt]s$/i, "")
      .replace(/\.[^.]+$/, "");
    const name = toPascalIdentifier(stem);
    if (!name || isGenericBoundaryName(name)) continue;
    const key = `${entry.relative}#${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    stores.push({
      name,
      path: entry.relative,
      kind: "store",
      language: languageFromExtension(entry.relative),
    });
  }
  stores.sort((a, b) => a.path.localeCompare(b.path));
  return stores;
}

function apiModuleName(scoped: string): string {
  const parts = scoped.split("/");
  const fileStem = path
    .basename(scoped)
    .replace(/\.(?:controller|router|routes|handler|api)\.[^.]+$/i, "")
    .replace(/(?:-routes|_routes|_router|_handler|_controller)$/i, "")
    .replace(/\.[^.]+$/, "");
  if (!isGenericBoundaryName(fileStem)) {
    return toPascalIdentifier(fileStem);
  }
  // 例如 backend/app/modules/releases/router.py -> Releases
  const parent = parts.length >= 2 ? parts[parts.length - 2] || "" : "";
  if (parent && !isGenericBoundaryName(parent)) {
    return toPascalIdentifier(parent);
  }
  return "";
}

function extractApis(snapshot: RepoFileSnapshot, hasFrontend: boolean): SurfaceItem[] {
  const apis: SurfaceItem[] = [];
  const seen = new Set<string>();
  const addApi = (name: string, relPath: string, language?: string) => {
    const clean = name.trim();
    if (!clean || isGenericBoundaryName(clean)) return;
    const key = `${relPath}#${clean}`;
    if (seen.has(key) || apis.length >= 40) return;
    seen.add(key);
    apis.push({ name: clean, path: relPath, kind: "api", language });
  };

  for (const entry of snapshot.files) {
    if (apis.length >= 40) break;
    if (isTestOrFixturePath(entry.scoped) || isMigrationOrGeneratedPath(entry.scoped)) continue;
    const scoped = entry.scoped;
    const lower = scoped.toLowerCase();
    const base = path.basename(scoped);
    const lowerBase = base.toLowerCase();
    const lang = languageFromExtension(entry.relative);

    // Java / Kotlin / C# / PHP Controllers & Facades
    if (
      /(?:controller|resource|facade|endpoint)\.(?:java|kt|cs|php)$/i.test(base) ||
      /(?:^|\/)(?:controllers?|endpoints?)\/[^/]+\.(?:java|kt|cs|php)$/i.test(lower)
    ) {
      addApi(apiModuleName(scoped), entry.relative, lang);
      continue;
    }

    // Python FastAPI / Django / Flask routers & views
    if (
      lower.endsWith(".py") &&
      (lowerBase === "router.py" ||
        lowerBase === "routes.py" ||
        lowerBase === "urls.py" ||
        lowerBase === "views.py" ||
        /(?:^|\/)(?:routers?|routes?|endpoints?|views?|api)\/[^/]+\.py$/.test(lower))
    ) {
      addApi(apiModuleName(scoped), entry.relative, "python");
      continue;
    }

    // TypeScript / JavaScript backend controllers & route files
    if (
      /\.(?:[cm]?[jt]s)$/i.test(lower) &&
      (/\.(?:controller|router|routes)\.[cm]?[jt]s$/i.test(lower) ||
        /(?:-routes|_routes)\.[cm]?[jt]s$/i.test(lower) ||
        /(?:^|\/)(?:controllers?|routers?|routes)\/[^/]+\.[cm]?[jt]s$/.test(lower) ||
        /(?:^|\/)(?:src\/)?app\/api\/.+\/route\.[cm]?[jt]s$/.test(lower))
    ) {
      const nextApiMatch = scoped.match(/(?:^|\/)(?:src\/)?app\/api\/(.+)\/route\.[^/]+$/i);
      const name = nextApiMatch?.[1]
        ? pageNameFromSegments(nextApiMatch[1].split("/"))
        : apiModuleName(scoped);
      addApi(name, entry.relative, lang);
      continue;
    }

    // Go / Rust handlers & routers
    if (
      (lower.endsWith(".go") &&
        (/_handler\.go$/.test(lowerBase) ||
          /(?:^|\/)(?:handlers?|controllers?|routers?|api)\/[^/]+\.go$/.test(lower))) ||
      (lower.endsWith(".rs") && /(?:^|\/)(?:handlers?|routes?|api)\/[^/]+\.rs$/.test(lower))
    ) {
      addApi(apiModuleName(scoped), entry.relative, lang);
      continue;
    }

    // Frontend API client modules
    if (
      hasFrontend &&
      /\.(?:[cm]?[jt]s)$/i.test(lower) &&
      /(?:^|\/)(?:src\/)?(?:api|services)\/[^/]+\.[cm]?[jt]s$/.test(lower)
    ) {
      addApi(apiModuleName(scoped), entry.relative, lang);
    }
  }

  apis.sort((a, b) => a.path.localeCompare(b.path) || a.name.localeCompare(b.name));
  return apis;
}

function inferProjectKind(input: {
  techStack: TechStackScan;
  pages: SurfaceItem[];
  apis: SurfaceItem[];
  rootPackageLooksLikeLibrary: boolean;
}): ProjectKind {
  const stack = new Set(input.techStack.items);
  const hasFrontendFramework = [...stack].some((item) => FRONTEND_TECH_MARKERS.has(item));
  const hasBackendFramework = [...stack].some((item) => BACKEND_TECH_MARKERS.has(item));
  const hasFullstackMeta = [...stack].some((item) => FULLSTACK_META_FRAMEWORKS.has(item));
  const hasInfra = stack.has("Terraform") || stack.has("Helm");

  if (
    input.rootPackageLooksLikeLibrary &&
    !input.pages.length &&
    !hasBackendFramework &&
    !hasFullstackMeta
  ) {
    return "library";
  }

  const hasFrontend = hasFrontendFramework || input.pages.length > 0;
  const hasBackendLanguage =
    (stack.has("Java") && !stack.has("Android")) ||
    stack.has("Go") ||
    stack.has("Python") ||
    stack.has("C# /.NET") ||
    stack.has("PHP") ||
    stack.has("Ruby");
  const hasBackend =
    hasBackendFramework || (!hasFrontend && (input.apis.length > 0 || hasBackendLanguage));

  if (hasFrontend && hasBackend) return "fullstack";
  if (hasFrontend) return "frontend";
  if (hasBackend) return "backend";
  if (hasInfra || stack.has("Docker")) return "infra";
  if (stack.size > 0) return "library";
  return "unknown";
}

export function scanProjectStructureFromSnapshot(
  snapshot: RepoFileSnapshot,
  techStack: TechStackScan,
): ProjectStructureScan {
  const workspaces = extractWorkspaces(snapshot);
  const { manifests, rootPackageLooksLikeLibrary } = extractManifests(snapshot);
  const readmeExcerpt = extractReadmeExcerpt(snapshot);
  const pages = extractPages(snapshot);
  const stores = extractStores(snapshot);
  const hasFrontendHint =
    pages.length > 0 || techStack.items.some((item) => FRONTEND_TECH_MARKERS.has(item));
  const apis = extractApis(snapshot, hasFrontendHint);
  const kind = inferProjectKind({ techStack, pages, apis, rootPackageLooksLikeLibrary });

  return {
    kind,
    topDirs: snapshot.topDirs,
    workspaces,
    manifests,
    ...(readmeExcerpt ? { readmeExcerpt } : {}),
    pages,
    apis,
    stores,
  };
}
