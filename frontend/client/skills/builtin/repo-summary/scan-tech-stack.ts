import path from "node:path";
import {
  isTestOrFixturePath,
  readText,
  uniquePush,
  type RepoFileSnapshot,
  type TechStackScan,
} from "./scan-fs.ts";

function scanPom(root: string, relative: string, items: string[], evidence: string[]) {
  const text = readText(root, relative, 120_000);
  if (!text) return;
  evidence.push(relative);
  uniquePush(items, "Java");
  if (/spring-boot/i.test(text)) uniquePush(items, "Spring Boot");
  if (/spring-cloud/i.test(text)) uniquePush(items, "Spring Cloud");
  if (/mybatis-plus/i.test(text)) uniquePush(items, "MyBatis-Plus");
  if (/mybatis/i.test(text)) uniquePush(items, "MyBatis");
  if (/hibernate|spring-data-jpa|jakarta\.persistence|javax\.persistence/i.test(text)) {
    uniquePush(items, "JPA");
  }
  if (/dubbo/i.test(text)) uniquePush(items, "Dubbo");
  if (/lombok/i.test(text)) uniquePush(items, "Lombok");
  if (/quarkus/i.test(text)) uniquePush(items, "Quarkus");
  if (/micronaut/i.test(text)) uniquePush(items, "Micronaut");
  if (/netty/i.test(text)) uniquePush(items, "Netty");
  if (/grpc/i.test(text)) uniquePush(items, "gRPC");
  if (/kotlin-stdlib|kotlin-maven-plugin/i.test(text)) uniquePush(items, "Kotlin");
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
  if (relative.endsWith(".kts") || /\bkotlin\b/i.test(text)) uniquePush(items, "Kotlin");
  if (/spring-boot/i.test(text)) uniquePush(items, "Spring Boot");
  if (/spring-cloud/i.test(text)) uniquePush(items, "Spring Cloud");
  if (/mybatis-plus/i.test(text)) uniquePush(items, "MyBatis-Plus");
  if (/mybatis/i.test(text)) uniquePush(items, "MyBatis");
  if (/hibernate|spring-data-jpa|jakarta\.persistence/i.test(text)) uniquePush(items, "JPA");
  if (/com\.android\.(?:application|library)/i.test(text)) uniquePush(items, "Android");
  if (/androidx\.compose|jetbrains\.compose/i.test(text)) uniquePush(items, "Jetpack Compose");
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
    const deps = {
      ...json.peerDependencies,
      ...json.dependencies,
      ...json.devDependencies,
    };
    for (const name of Object.keys(deps || {})) {
      if (name === "typescript") uniquePush(items, "TypeScript");
      if (name === "react" || name === "react-dom" || name.startsWith("react-")) {
        if (name === "react-native") uniquePush(items, "React Native");
        else uniquePush(items, "React");
      }
      if (name === "expo") uniquePush(items, "React Native");
      if (name === "vue" || name.startsWith("vue-") || name.startsWith("@vue/")) {
        uniquePush(items, "Vue");
      }
      if (name === "next") uniquePush(items, "Next.js");
      if (name === "nuxt" || name === "nuxt3") uniquePush(items, "Nuxt");
      if (name === "@angular/core") uniquePush(items, "Angular");
      if (name === "svelte" || name === "@sveltejs/kit") uniquePush(items, "Svelte");
      if (name === "solid-js") uniquePush(items, "SolidJS");
      if (name === "astro") uniquePush(items, "Astro");
      if (name === "remix" || name.startsWith("@remix-run/")) uniquePush(items, "Remix");
      if (name === "umi" || name.startsWith("@umijs/")) uniquePush(items, "Umi");
      if (name.startsWith("@tarojs/")) uniquePush(items, "Taro");
      if (name.startsWith("@dcloudio/")) uniquePush(items, "uni-app");
      if (name === "electron") uniquePush(items, "Electron");
      if (name === "@tauri-apps/api" || name === "@tauri-apps/cli") uniquePush(items, "Tauri");
      if (name === "vite") uniquePush(items, "Vite");
      if (name === "webpack") uniquePush(items, "Webpack");
      if (name.startsWith("@rspack/")) uniquePush(items, "Rspack");
      if (name === "tailwindcss") uniquePush(items, "Tailwind CSS");
      if (name === "unocss") uniquePush(items, "UnoCSS");
      if (name === "antd" || name === "ant-design-vue" || name.startsWith("@ant-design/")) {
        uniquePush(items, "Ant Design");
      }
      if (name === "element-plus") uniquePush(items, "Element Plus");
      if (name === "element-ui") uniquePush(items, "Element UI");
      if (name === "naive-ui") uniquePush(items, "Naive UI");
      if (name.startsWith("@arco-design/")) uniquePush(items, "Arco Design");
      if (name === "@mui/material") uniquePush(items, "Material UI");
      if (name === "vuetify") uniquePush(items, "Vuetify");
      if (name === "pinia") uniquePush(items, "Pinia");
      if (name === "redux" || name === "@reduxjs/toolkit") uniquePush(items, "Redux");
      if (name === "zustand") uniquePush(items, "Zustand");
      if (name === "@tanstack/react-query" || name === "@tanstack/vue-query") {
        uniquePush(items, "TanStack Query");
      }
      if (name === "express") uniquePush(items, "Express");
      if (name === "fastify") uniquePush(items, "Fastify");
      if (name.startsWith("@nestjs/")) uniquePush(items, "NestJS");
      if (name === "koa") uniquePush(items, "Koa");
      if (name === "hono") uniquePush(items, "Hono");
      if (name === "egg") uniquePush(items, "Egg.js");
      if (name.startsWith("@midwayjs/")) uniquePush(items, "Midway");
      if (name === "prisma" || name === "@prisma/client") uniquePush(items, "Prisma");
      if (name === "typeorm") uniquePush(items, "TypeORM");
      if (name === "drizzle-orm") uniquePush(items, "Drizzle ORM");
      if (name === "sequelize") uniquePush(items, "Sequelize");
      if (name === "mongoose") uniquePush(items, "Mongoose");
      if (name.startsWith("@mikro-orm/")) uniquePush(items, "MikroORM");
      if (name === "graphql" || name.startsWith("@apollo/")) uniquePush(items, "GraphQL");
      if (name.startsWith("@trpc/")) uniquePush(items, "tRPC");
    }
  } catch {
    /* ignore malformed manifests */
  }
}

function scanPythonManifest(root: string, relative: string, items: string[], evidence: string[]) {
  const text = readText(root, relative);
  if (!text) return;
  evidence.push(relative);
  uniquePush(items, "Python");
  if (/\bfastapi\b/i.test(text)) uniquePush(items, "FastAPI");
  if (/\bdjango\b/i.test(text)) uniquePush(items, "Django");
  if (/\bflask\b/i.test(text)) uniquePush(items, "Flask");
  if (/\bstarlette\b/i.test(text)) uniquePush(items, "Starlette");
  if (/\btornado\b/i.test(text)) uniquePush(items, "Tornado");
  if (/\bsqlalchemy\b/i.test(text)) uniquePush(items, "SQLAlchemy");
  if (/\balembic\b/i.test(text)) uniquePush(items, "Alembic");
  if (/\bpydantic\b/i.test(text)) uniquePush(items, "Pydantic");
  if (/\btortoise-orm\b/i.test(text)) uniquePush(items, "Tortoise ORM");
  if (/\bsqlmodel\b/i.test(text)) uniquePush(items, "SQLModel");
  if (/\bcelery\b/i.test(text)) uniquePush(items, "Celery");
  if (/\blangchain\b/i.test(text)) uniquePush(items, "LangChain");
  if (/\b(?:torch|pytorch)\b/i.test(text)) uniquePush(items, "PyTorch");
}

function scanGoMod(root: string, relative: string, items: string[], evidence: string[]) {
  const text = readText(root, relative);
  if (!text) return;
  evidence.push(relative);
  uniquePush(items, "Go");
  if (/gin-gonic\/gin/.test(text)) uniquePush(items, "Gin");
  if (/labstack\/echo/.test(text)) uniquePush(items, "Echo");
  if (/gofiber\/fiber/.test(text)) uniquePush(items, "Fiber");
  if (/go-chi\/chi/.test(text)) uniquePush(items, "Chi");
  if (/go-kratos\/kratos/.test(text)) uniquePush(items, "Kratos");
  if (/zeromicro\/go-zero/.test(text)) uniquePush(items, "Go-Zero");
  if (/cloudwego\/hertz/.test(text)) uniquePush(items, "Hertz");
  if (/cloudwego\/kitex/.test(text)) uniquePush(items, "Kitex");
  if (/gorm\.io\/gorm/.test(text)) uniquePush(items, "GORM");
  if (/entgo\.io\/ent/.test(text)) uniquePush(items, "Ent");
  if (/google\.golang\.org\/grpc/.test(text)) uniquePush(items, "gRPC");
}

function scanCsproj(root: string, relative: string, items: string[], evidence: string[]) {
  const text = readText(root, relative);
  if (!text) return;
  evidence.push(relative);
  uniquePush(items, "C# /.NET");
  if (/Microsoft\.AspNetCore|Microsoft\.NET\.Sdk\.Web/i.test(text)) {
    uniquePush(items, "ASP.NET Core");
  }
  if (/EntityFramework/i.test(text)) uniquePush(items, "Entity Framework");
  if (/\bDapper\b/i.test(text)) uniquePush(items, "Dapper");
  if (/\bSqlSugar\b/i.test(text)) uniquePush(items, "SqlSugar");
  if (/Microsoft\.AspNetCore\.Components\.WebAssembly|Blazor/i.test(text)) {
    uniquePush(items, "Blazor");
  }
  if (/Volo\.Abp/i.test(text)) uniquePush(items, "ABP");
}

function scanCargo(root: string, relative: string, items: string[], evidence: string[]) {
  const text = readText(root, relative);
  if (!text) return;
  evidence.push(relative);
  uniquePush(items, "Rust");
  if (/\bactix-web\b/i.test(text)) uniquePush(items, "Actix Web");
  if (/\baxum\b/i.test(text)) uniquePush(items, "Axum");
  if (/\brocket\b/i.test(text)) uniquePush(items, "Rocket");
  if (/\btokio\b/i.test(text)) uniquePush(items, "Tokio");
  if (/\bdiesel\b/i.test(text)) uniquePush(items, "Diesel");
  if (/\bsea-orm\b/i.test(text)) uniquePush(items, "SeaORM");
  if (/\bsqlx\b/i.test(text)) uniquePush(items, "SQLx");
  if (/\btauri\b/i.test(text)) uniquePush(items, "Tauri");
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
      if (name === "laravel/framework") uniquePush(items, "Laravel");
      if (name.startsWith("symfony/")) uniquePush(items, "Symfony");
      if (name === "topthink/framework") uniquePush(items, "ThinkPHP");
      if (name.startsWith("hyperf/")) uniquePush(items, "Hyperf");
      if (name.startsWith("yiisoft/")) uniquePush(items, "Yii");
      if (name === "doctrine/orm") uniquePush(items, "Doctrine");
    }
  } catch {
    /* ignore malformed composer.json */
  }
}

function scanGemfile(root: string, relative: string, items: string[], evidence: string[]) {
  const text = readText(root, relative);
  if (!text) return;
  evidence.push(relative);
  uniquePush(items, "Ruby");
  if (/['"]rails['"]/.test(text)) uniquePush(items, "Rails");
}

function scanPubspec(root: string, relative: string, items: string[], evidence: string[]) {
  const text = readText(root, relative);
  if (!text) return;
  evidence.push(relative);
  uniquePush(items, "Dart");
  if (/\bflutter\s*:/m.test(text)) uniquePush(items, "Flutter");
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
      scanPom(snapshot.root, entry.relative, items, evidence);
    } else if (/^build\.gradle(\.kts)?$/.test(base)) {
      scanGradle(snapshot.root, entry.relative, items, evidence);
    } else if (base === "package.json") {
      scanPackageJson(snapshot.root, entry.relative, items, evidence);
    } else if (
      base === "pyproject.toml" ||
      base === "Pipfile" ||
      base === "setup.py" ||
      base === "setup.cfg" ||
      /^requirements(.+)?\.txt$/i.test(base)
    ) {
      scanPythonManifest(snapshot.root, entry.relative, items, evidence);
    } else if (base === "go.mod") {
      scanGoMod(snapshot.root, entry.relative, items, evidence);
    } else if (base.endsWith(".csproj")) {
      scanCsproj(snapshot.root, entry.relative, items, evidence);
    } else if (base === "Cargo.toml") {
      scanCargo(snapshot.root, entry.relative, items, evidence);
    } else if (base === "composer.json") {
      scanComposer(snapshot.root, entry.relative, items, evidence);
    } else if (base === "Gemfile") {
      scanGemfile(snapshot.root, entry.relative, items, evidence);
    } else if (base === "pubspec.yaml") {
      scanPubspec(snapshot.root, entry.relative, items, evidence);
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
