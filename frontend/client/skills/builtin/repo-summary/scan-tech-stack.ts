import path from "node:path";
import {
  isTestOrFixturePath,
  readText,
  uniquePush,
  type RepoFileSnapshot,
  type TechStackScan,
} from "./scan-fs.ts";

type PatternRule = [RegExp, string];

function applyPatternRules(text: string, rules: readonly PatternRule[], items: string[]) {
  for (const [pattern, label] of rules) {
    if (pattern.test(text)) uniquePush(items, label);
  }
}

const POM_RULES: readonly PatternRule[] = [
  [/spring-boot/i, "Spring Boot"],
  [/spring-cloud/i, "Spring Cloud"],
  [/mybatis-plus/i, "MyBatis-Plus"],
  [/mybatis/i, "MyBatis"],
  [/hibernate|spring-data-jpa|jakarta\.persistence|javax\.persistence/i, "JPA"],
  [/dubbo/i, "Dubbo"],
  [/lombok/i, "Lombok"],
  [/quarkus/i, "Quarkus"],
  [/micronaut/i, "Micronaut"],
  [/netty/i, "Netty"],
  [/grpc/i, "gRPC"],
  [/kotlin-stdlib|kotlin-maven-plugin/i, "Kotlin"],
];

const GRADLE_RULES: readonly PatternRule[] = [
  [/spring-boot/i, "Spring Boot"],
  [/spring-cloud/i, "Spring Cloud"],
  [/mybatis-plus/i, "MyBatis-Plus"],
  [/mybatis/i, "MyBatis"],
  [/hibernate|spring-data-jpa|jakarta\.persistence/i, "JPA"],
  [/com\.android\.(?:application|library)/i, "Android"],
  [/androidx\.compose|jetbrains\.compose/i, "Jetpack Compose"],
];

const PYTHON_RULES: readonly PatternRule[] = [
  [/\bfastapi\b/i, "FastAPI"],
  [/\bdjango\b/i, "Django"],
  [/\bflask\b/i, "Flask"],
  [/\bstarlette\b/i, "Starlette"],
  [/\btornado\b/i, "Tornado"],
  [/\bsqlalchemy\b/i, "SQLAlchemy"],
  [/\balembic\b/i, "Alembic"],
  [/\bpydantic\b/i, "Pydantic"],
  [/\btortoise-orm\b/i, "Tortoise ORM"],
  [/\bsqlmodel\b/i, "SQLModel"],
  [/\bcelery\b/i, "Celery"],
  [/\blangchain\b/i, "LangChain"],
  [/\b(?:torch|pytorch)\b/i, "PyTorch"],
];

const GO_RULES: readonly PatternRule[] = [
  [/gin-gonic\/gin/, "Gin"],
  [/labstack\/echo/, "Echo"],
  [/gofiber\/fiber/, "Fiber"],
  [/go-chi\/chi/, "Chi"],
  [/go-kratos\/kratos/, "Kratos"],
  [/zeromicro\/go-zero/, "Go-Zero"],
  [/cloudwego\/hertz/, "Hertz"],
  [/cloudwego\/kitex/, "Kitex"],
  [/gorm\.io\/gorm/, "GORM"],
  [/entgo\.io\/ent/, "Ent"],
  [/google\.golang\.org\/grpc/, "gRPC"],
];

const CSPROJ_RULES: readonly PatternRule[] = [
  [/Microsoft\.AspNetCore|Microsoft\.NET\.Sdk\.Web/i, "ASP.NET Core"],
  [/EntityFramework/i, "Entity Framework"],
  [/\bDapper\b/i, "Dapper"],
  [/\bSqlSugar\b/i, "SqlSugar"],
  [/Microsoft\.AspNetCore\.Components\.WebAssembly|Blazor/i, "Blazor"],
  [/Volo\.Abp/i, "ABP"],
];

const CARGO_RULES: readonly PatternRule[] = [
  [/\bactix-web\b/i, "Actix Web"],
  [/\baxum\b/i, "Axum"],
  [/\brocket\b/i, "Rocket"],
  [/\btokio\b/i, "Tokio"],
  [/\bdiesel\b/i, "Diesel"],
  [/\bsea-orm\b/i, "SeaORM"],
  [/\bsqlx\b/i, "SQLx"],
  [/\btauri\b/i, "Tauri"],
];

const NPM_EXACT_MAP: Record<string, string> = {
  typescript: "TypeScript",
  "react-native": "React Native",
  expo: "React Native",
  react: "React",
  "react-dom": "React",
  vue: "Vue",
  next: "Next.js",
  nuxt: "Nuxt",
  nuxt3: "Nuxt",
  "@angular/core": "Angular",
  svelte: "Svelte",
  "@sveltejs/kit": "Svelte",
  "solid-js": "SolidJS",
  astro: "Astro",
  remix: "Remix",
  umi: "Umi",
  electron: "Electron",
  "@tauri-apps/api": "Tauri",
  "@tauri-apps/cli": "Tauri",
  vite: "Vite",
  webpack: "Webpack",
  tailwindcss: "Tailwind CSS",
  unocss: "UnoCSS",
  antd: "Ant Design",
  "ant-design-vue": "Ant Design",
  "element-plus": "Element Plus",
  "element-ui": "Element UI",
  "naive-ui": "Naive UI",
  "@mui/material": "Material UI",
  vuetify: "Vuetify",
  pinia: "Pinia",
  redux: "Redux",
  "@reduxjs/toolkit": "Redux",
  zustand: "Zustand",
  "@tanstack/react-query": "TanStack Query",
  "@tanstack/vue-query": "TanStack Query",
  express: "Express",
  fastify: "Fastify",
  koa: "Koa",
  hono: "Hono",
  egg: "Egg.js",
  prisma: "Prisma",
  "@prisma/client": "Prisma",
  typeorm: "TypeORM",
  "drizzle-orm": "Drizzle ORM",
  sequelize: "Sequelize",
  mongoose: "Mongoose",
  graphql: "GraphQL",
};

const NPM_PREFIX_RULES: ReadonlyArray<[string, string]> = [
  ["vue-", "Vue"],
  ["@vue/", "Vue"],
  ["@remix-run/", "Remix"],
  ["@umijs/", "Umi"],
  ["@tarojs/", "Taro"],
  ["@dcloudio/", "uni-app"],
  ["@rspack/", "Rspack"],
  ["@ant-design/", "Ant Design"],
  ["@arco-design/", "Arco Design"],
  ["@nestjs/", "NestJS"],
  ["@midwayjs/", "Midway"],
  ["@mikro-orm/", "MikroORM"],
  ["@apollo/", "GraphQL"],
  ["@trpc/", "tRPC"],
];

const COMPOSER_EXACT_MAP: Record<string, string> = {
  "laravel/framework": "Laravel",
  "topthink/framework": "ThinkPHP",
  "doctrine/orm": "Doctrine",
};

const COMPOSER_PREFIX_RULES: ReadonlyArray<[string, string]> = [
  ["symfony/", "Symfony"],
  ["hyperf/", "Hyperf"],
  ["yiisoft/", "Yii"],
];

function scanTextManifest(
  root: string,
  relative: string,
  baseTags: string[],
  rules: readonly PatternRule[],
  items: string[],
  evidence: string[],
  maxBytes?: number,
): string | null {
  const text = readText(root, relative, maxBytes);
  if (!text) return null;
  evidence.push(relative);
  for (const tag of baseTags) uniquePush(items, tag);
  applyPatternRules(text, rules, items);
  return text;
}

function scanPackageJson(root: string, relative: string, items: string[], evidence: string[]) {
  const text = readText(root, relative);
  if (!text) return;
  try {
    const json = JSON.parse(text) as {
      workspaces?: unknown;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    evidence.push(relative);
    uniquePush(items, "JavaScript/TypeScript");
    if (json.workspaces) uniquePush(items, "Monorepo");
    const deps = { ...json.peerDependencies, ...json.dependencies, ...json.devDependencies };
    for (const name of Object.keys(deps || {})) {
      const exact = NPM_EXACT_MAP[name];
      if (exact) uniquePush(items, exact);
      else if (name.startsWith("react-")) uniquePush(items, "React");
      for (const [prefix, label] of NPM_PREFIX_RULES) {
        if (name.startsWith(prefix)) uniquePush(items, label);
      }
    }
  } catch {
    /* ignore malformed manifests */
  }
}

function scanComposer(root: string, relative: string, items: string[], evidence: string[]) {
  const text = readText(root, relative);
  if (!text) return;
  try {
    const json = JSON.parse(text) as {
      require?: Record<string, string>;
      "require-dev"?: Record<string, string>;
    };
    evidence.push(relative);
    uniquePush(items, "PHP");
    const deps = { ...json.require, ...json["require-dev"] };
    for (const name of Object.keys(deps || {})) {
      const exact = COMPOSER_EXACT_MAP[name];
      if (exact) uniquePush(items, exact);
      for (const [prefix, label] of COMPOSER_PREFIX_RULES) {
        if (name.startsWith(prefix)) uniquePush(items, label);
      }
    }
  } catch {
    /* ignore malformed composer.json */
  }
}

function isWechatMiniProgramAppJson(root: string, relative: string): boolean {
  const text = readText(root, relative, 32_000);
  if (!text) return false;
  try {
    const json = JSON.parse(text) as { pages?: unknown };
    return Array.isArray(json.pages) && json.pages.length > 0;
  } catch {
    return false;
  }
}

export function scanTechStackFromSnapshot(snapshot: RepoFileSnapshot): TechStackScan {
  const items: string[] = [];
  const evidence: string[] = [];
  let dockerEvidenceCount = 0;
  let tfEvidenceCount = 0;
  let hasWechatProjectConfig = false;
  let wechatAppJson = "";

  for (const entry of snapshot.files) {
    if (isTestOrFixturePath(entry.scoped)) continue;
    const base = path.basename(entry.relative);
    const lowerBase = base.toLowerCase();

    if (base === "pom.xml") {
      const text = scanTextManifest(
        snapshot.root,
        entry.relative,
        ["Java"],
        POM_RULES,
        items,
        evidence,
        120_000,
      );
      if (text) {
        if (/maven/i.test(entry.relative) || /<project[\s>]/.test(text)) uniquePush(items, "Maven");
        const version =
          text.match(/<maven\.compiler\.(?:source|release)>\s*([\d.]+)\s*</)?.[1] ||
          text.match(/<java\.version>\s*([\d.]+)\s*</)?.[1];
        if (version) uniquePush(items, "Java " + version);
      }
    } else if (/^build\.gradle(\.kts)?$/.test(base)) {
      const text = scanTextManifest(
        snapshot.root,
        entry.relative,
        ["Java", "Gradle"],
        GRADLE_RULES,
        items,
        evidence,
      );
      if (text && (entry.relative.endsWith(".kts") || /\bkotlin\b/i.test(text))) {
        uniquePush(items, "Kotlin");
      }
    } else if (base === "package.json") {
      scanPackageJson(snapshot.root, entry.relative, items, evidence);
    } else if (
      base === "pyproject.toml" ||
      base === "Pipfile" ||
      base === "setup.py" ||
      base === "setup.cfg" ||
      /^requirements(.+)?\.txt$/i.test(base)
    ) {
      scanTextManifest(snapshot.root, entry.relative, ["Python"], PYTHON_RULES, items, evidence);
    } else if (base === "go.mod") {
      scanTextManifest(snapshot.root, entry.relative, ["Go"], GO_RULES, items, evidence);
    } else if (base.endsWith(".csproj")) {
      scanTextManifest(snapshot.root, entry.relative, ["C# /.NET"], CSPROJ_RULES, items, evidence);
    } else if (base === "Cargo.toml") {
      scanTextManifest(snapshot.root, entry.relative, ["Rust"], CARGO_RULES, items, evidence);
    } else if (base === "composer.json") {
      scanComposer(snapshot.root, entry.relative, items, evidence);
    } else if (base === "Gemfile") {
      scanTextManifest(
        snapshot.root,
        entry.relative,
        ["Ruby"],
        [[/['"]rails['"]/, "Rails"]],
        items,
        evidence,
      );
    } else if (base === "pubspec.yaml") {
      scanTextManifest(
        snapshot.root,
        entry.relative,
        ["Dart"],
        [[/\bflutter\s*:/m, "Flutter"]],
        items,
        evidence,
      );
    } else if (base === "Package.swift") {
      uniquePush(items, "Swift");
      evidence.push(entry.relative);
    } else if (base === "tsconfig.json" && entry.depth <= 2) {
      uniquePush(items, "TypeScript");
    } else if (
      (base === "pnpm-workspace.yaml" ||
        base === "turbo.json" ||
        base === "nx.json" ||
        base === "lerna.json") &&
      entry.depth <= 1
    ) {
      uniquePush(items, "Monorepo");
      evidence.push(entry.relative);
    } else if (base === "project.config.json" && entry.depth <= 1) {
      hasWechatProjectConfig = true;
    } else if (base === "app.json" && entry.depth <= 2 && !wechatAppJson) {
      if (isWechatMiniProgramAppJson(snapshot.root, entry.relative)) {
        wechatAppJson = entry.relative;
      }
    } else if (base === "Chart.yaml") {
      uniquePush(items, "Helm");
      evidence.push(entry.relative);
    } else if (lowerBase.endsWith(".tf")) {
      uniquePush(items, "Terraform");
      if (tfEvidenceCount < 3) {
        evidence.push(entry.relative);
        tfEvidenceCount += 1;
      }
    } else if (
      base === "Dockerfile" ||
      lowerBase.startsWith("dockerfile.") ||
      /^docker-compose(?:\.[^/]+)?\.ya?ml$/i.test(base)
    ) {
      uniquePush(items, "Docker");
      if (dockerEvidenceCount < 3) {
        evidence.push(entry.relative);
        dockerEvidenceCount += 1;
      }
    }
  }

  if (wechatAppJson && (hasWechatProjectConfig || !items.includes("React Native"))) {
    uniquePush(items, "WeChat MiniProgram");
    evidence.push(wechatAppJson);
  }

  return { items, evidence: evidence.slice(0, 40) };
}
