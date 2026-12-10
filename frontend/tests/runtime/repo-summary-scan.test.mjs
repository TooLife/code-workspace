import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createRepoSummaryTools,
  mergeRepoSummaryPrior,
  parseRepoSummaryModel,
  repoSummaryUserPrompt,
} from "../../client/skills/builtin/repo-summary/skill.ts";
import {
  scanEntities,
  scanJavaEntities,
  scanRepositorySummaryInput,
  scanTechStack,
} from "../../client/skills/builtin/repo-summary/scan.ts";

async function withTempRepoAsync(files, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-summary-multi-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    return await run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function withTempRepo(files, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-summary-multi-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    return run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("scanJavaEntities collects entity-path and annotated classes", () => {
  withTempRepo(
    {
      "src/main/java/com/demo/entity/User.java": "package com.demo.entity;\npublic class User {}\n",
      "src/main/java/com/demo/model/Order.java":
        "package com.demo.model;\n@Entity\npublic class Order {}\n",
      "src/main/java/com/demo/model/Goods.java":
        'package com.demo.model;\n@TableName("t_goods")\npublic class Goods {}\n',
      "src/main/java/com/demo/model/Helper.java":
        "package com.demo.model;\npublic class Helper {}\n",
      "src/test/java/com/demo/entity/FakeEntity.java":
        "package com.demo.entity;\npublic class FakeEntity {}\n",
    },
    (root) => {
      const scanned = scanJavaEntities(root);
      assert.equal(scanned.language, "java");
      assert.equal(scanned.scanned, true);
      assert.deepEqual(scanned.items.map((item) => item.name).sort(), ["Goods", "Order", "User"]);
    },
  );
});

test("scanTechStack reads Maven and package manifests", () => {
  withTempRepo(
    {
      "pom.xml": `<project>
        <properties><java.version>17</java.version></properties>
        <dependencies>
          <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter</artifactId></dependency>
          <dependency><groupId>org.mybatis.spring.boot</groupId><artifactId>mybatis-spring-boot-starter</artifactId></dependency>
        </dependencies>
      </project>`,
      "package.json": JSON.stringify({ dependencies: { react: "18.2.0", typescript: "5.0.0" } }),
    },
    (root) => {
      const stack = scanTechStack(root);
      assert.ok(stack.items.includes("Java"));
      assert.ok(stack.items.includes("Spring Boot"));
      assert.ok(stack.items.includes("MyBatis"));
      assert.ok(stack.items.includes("React"));
      assert.ok(stack.evidence.includes("pom.xml"));
    },
  );
});

test("scanRepositorySummaryInput scans Python FastAPI + Vue frontend fullstack repository", () => {
  withTempRepo(
    {
      "README.md": "# 订单工作台\n\n提供订单履约与售后管理页面和后端接口。\n",
      "backend/pyproject.toml": `[project]
name = "order-api"
description = "Order fulfillment backend API"
dependencies = ["fastapi>=0.115", "sqlalchemy>=2.0", "alembic>=1.14", "pydantic>=2.10"]
`,
      "backend/app/modules/orders/models.py": `from sqlalchemy.orm import Mapped, mapped_column
class OrderModel(Base):
    __tablename__ = "orders"
    id: Mapped[int] = mapped_column(primary_key=True)

class OrderItemModel(Base):
    __tablename__ = "order_items"
    id: Mapped[int] = mapped_column(primary_key=True)
`,
      "backend/app/modules/orders/router.py": "router = APIRouter()\n",
      "backend/tests/test_orders.py": "class FakeModel(Base):\n    __tablename__ = 'fake'\n",
      "frontend/package.json": JSON.stringify({
        name: "order-admin-web",
        description: "Order admin portal",
        dependencies: { vue: "3.5.0", "element-plus": "2.9.0", pinia: "2.2.0" },
        devDependencies: { vite: "6.0.0", typescript: "5.7.0", tailwindcss: "4.0.0" },
        scripts: { dev: "vite", build: "vite build" },
      }),
      "frontend/src/views/order/OrderListView.vue": "<template>orders</template>",
      "frontend/src/views/refund/index.vue": "<template>refund</template>",
      "frontend/src/stores/cart.ts": "export const useCartStore = () => ({});",
      "frontend/src/api/orders.ts": "export function listOrders() {}",
    },
    (root) => {
      const scanned = scanRepositorySummaryInput(root);
      assert.equal(scanned.entities.scanned, true);
      assert.equal(scanned.entities.language, "python");
      assert.deepEqual(scanned.entities.items.map((item) => item.name).sort(), [
        "OrderItemModel",
        "OrderModel",
      ]);
      assert.equal(scanned.structure.kind, "fullstack");
      assert.match(scanned.structure.readmeExcerpt || "", /订单履约/);
      assert.ok(scanned.techStack.items.includes("Python"));
      assert.ok(scanned.techStack.items.includes("FastAPI"));
      assert.ok(scanned.techStack.items.includes("SQLAlchemy"));
      assert.ok(scanned.techStack.items.includes("Vue"));
      assert.ok(scanned.techStack.items.includes("Element Plus"));
      assert.ok(scanned.techStack.items.includes("Pinia"));
      assert.ok(scanned.techStack.items.includes("Vite"));
      assert.deepEqual(scanned.structure.pages.map((item) => item.name).sort(), [
        "OrderListView",
        "Refund",
      ]);
      assert.deepEqual(
        scanned.structure.stores.map((item) => item.name),
        ["Cart"],
      );
      assert.deepEqual(scanned.structure.apis.map((item) => item.name).sort(), [
        "Orders",
        "Orders",
      ]);
    },
  );
});

test("scanRepositorySummaryInput scans pure React / Next.js frontend via pages, stores and api boundaries", () => {
  withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "merchant-console",
        description: "Merchant portal web application",
        dependencies: { next: "15.0.0", react: "19.0.0", antd: "5.22.0", zustand: "5.0.0" },
        devDependencies: { typescript: "5.7.0" },
      }),
      "src/app/dashboard/page.tsx": "export default function Page() { return null; }",
      "src/app/(admin)/settlement/[id]/page.tsx": "export default function Page() { return null; }",
      "src/stores/merchant.ts": "export const useMerchantStore = () => ({});",
      "src/api/settlement.ts": "export const fetchSettlement = () => {};",
    },
    (root) => {
      const scanned = scanRepositorySummaryInput(root);
      assert.equal(scanned.structure.kind, "frontend");
      assert.equal(scanned.entities.scanned, true);
      assert.equal(scanned.entities.language, "typescript");
      assert.match(scanned.entities.note || "", /页面/);
      assert.deepEqual(scanned.entities.items.map((item) => item.name).sort(), [
        "Dashboard",
        "Merchant",
        "Settlement",
        "Settlement",
      ]);
      assert.ok(scanned.techStack.items.includes("Next.js"));
      assert.ok(scanned.techStack.items.includes("Ant Design"));
      assert.ok(scanned.techStack.items.includes("Zustand"));
    },
  );
});

test("scanRepositorySummaryInput scans Node/TypeScript Prisma, Go GORM, and Rust/PHP backends", () => {
  withTempRepo(
    {
      "package.json": JSON.stringify({
        dependencies: { "@nestjs/core": "10.0.0", "@prisma/client": "6.0.0" },
      }),
      "prisma/schema.prisma": `
model Invoice {
  id Int @id
}
model PaymentRecord {
  id Int @id
}
`,
      "src/billing/billing.controller.ts": "export class BillingController {}",
    },
    (root) => {
      const scanned = scanRepositorySummaryInput(root);
      assert.equal(scanned.structure.kind, "backend");
      assert.equal(scanned.entities.language, "prisma");
      assert.deepEqual(scanned.entities.items.map((item) => item.name).sort(), [
        "Invoice",
        "PaymentRecord",
      ]);
      assert.ok(scanned.techStack.items.includes("NestJS"));
      assert.ok(scanned.techStack.items.includes("Prisma"));
      assert.deepEqual(
        scanned.structure.apis.map((item) => item.name),
        ["Billing"],
      );
    },
  );

  withTempRepo(
    {
      "go.mod":
        "module example.com/pay\nrequire (\n\tgithub.com/gin-gonic/gin v1.10.0\n\tgorm.io/gorm v1.25.0\n)\n",
      "internal/model/ledger.go": `package model
type LedgerEntry struct {
  ID uint \`gorm:"primaryKey"\`
}
func (LedgerEntry) TableName() string { return "ledger_entries" }
`,
      "internal/handler/ledger_handler.go": "package handler\n",
    },
    (root) => {
      const scanned = scanRepositorySummaryInput(root);
      assert.equal(scanned.structure.kind, "backend");
      assert.equal(scanned.entities.language, "go");
      assert.deepEqual(
        scanned.entities.items.map((item) => item.name),
        ["LedgerEntry"],
      );
      assert.ok(scanned.techStack.items.includes("Go"));
      assert.ok(scanned.techStack.items.includes("Gin"));
      assert.ok(scanned.techStack.items.includes("GORM"));
    },
  );
});

test("scanRepositorySummaryInput distinguishes UI library and infra repositories and respects subpath", () => {
  withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "@demo/ui-kit",
        exports: { ".": "./dist/index.js" },
        peerDependencies: { react: "^19.0.0" },
        devDependencies: { typescript: "^5.7.0", vite: "^6.0.0" },
      }),
      "src/components/Button.tsx": "export function Button() { return null; }",
    },
    (root) => {
      const scanned = scanRepositorySummaryInput(root);
      assert.equal(scanned.structure.kind, "library");
      assert.ok(scanned.techStack.items.includes("React"));
    },
  );

  withTempRepo(
    {
      "charts/gateway/Chart.yaml": "apiVersion: v2\nname: gateway\n",
      "terraform/main.tf": 'resource "null_resource" "example" {}\n',
    },
    (root) => {
      const scanned = scanRepositorySummaryInput(root);
      assert.equal(scanned.structure.kind, "infra");
      assert.ok(scanned.techStack.items.includes("Helm"));
      assert.ok(scanned.techStack.items.includes("Terraform"));
    },
  );

  withTempRepo(
    {
      "apps/web/package.json": JSON.stringify({
        name: "web-subapp",
        dependencies: { vue: "3.5.0" },
      }),
      "apps/web/src/pages/campaign/index.vue": "<template>campaign</template>",
      "apps/api/pyproject.toml": '[project]\nname = "api-subapp"\ndependencies = ["fastapi"]\n',
    },
    (root) => {
      const scanned = scanRepositorySummaryInput(root, "apps/web");
      assert.equal(scanned.structure.kind, "frontend");
      assert.ok(scanned.techStack.items.includes("Vue"));
      assert.ok(!scanned.techStack.items.includes("FastAPI"));
      assert.deepEqual(
        scanned.entities.items.map((item) => item.name),
        ["Campaign"],
      );
      assert.equal(scanned.entities.items[0]?.path, "apps/web/src/pages/campaign/index.vue");
    },
  );
});

test("parseRepoSummaryModel accepts new roles, strips multi-stack suffixes and balances matchTerms", () => {
  const entities = {
    language: "java",
    scanned: true,
    truncated: false,
    items: [
      { name: "UserEntity", path: "a/UserEntity.java" },
      { name: "ChatSessionModel", path: "b/models.py" },
      { name: "RepositoriesPage", path: "c/RepositoriesPage.tsx" },
    ],
  };
  const parsed = parseRepoSummaryModel(
    JSON.stringify({
      domain: "基础资料",
      role: "fullstack",
      matchTerms: ["用户", "工作台"],
      matchHints: { strong: ["基础资料"], weak: ["字典"] },
      summary: "维护用户主数据与前端控制台，不负责订单。",
    }),
    entities,
  );
  assert.equal(parsed.structured, true);
  assert.equal(parsed.domain, "基础资料");
  assert.equal(parsed.role, "fullstack");
  assert.ok(parsed.matchTerms.includes("User"));
  assert.ok(parsed.matchTerms.includes("UserEntity"));
  assert.ok(parsed.matchTerms.includes("ChatSession"));
  assert.ok(parsed.matchTerms.includes("Repositories"));
  assert.ok(parsed.matchTerms.includes("用户"));
  assert.deepEqual(parsed.matchHints.strong, ["基础资料"]);

  // 即使实体数量超过 40，也不能把模型产出的中文检索词挤掉
  const manyEntities = {
    language: "python",
    scanned: true,
    truncated: false,
    items: Array.from({ length: 50 }, (_, idx) => ({
      name: `DomainObject${idx}Model`,
      path: `app/models/m${idx}.py`,
    })),
  };
  const balanced = parseRepoSummaryModel(
    JSON.stringify({
      domain: "商品中心",
      role: "domain-service",
      matchTerms: ["商品主数据", "SKU", "类目树"],
      matchHints: { strong: ["商品"], weak: [] },
      summary: "管理商品中心。",
    }),
    manyEntities,
  );
  assert.ok(balanced.matchTerms.includes("商品主数据"));
  assert.ok(balanced.matchTerms.includes("SKU"));
  assert.ok(balanced.matchTerms.includes("DomainObject0"));
  assert.equal(balanced.matchTerms.length, 40);
});

test("parseRepoSummaryModel falls back when the model returns prose", () => {
  const parsed = parseRepoSummaryModel("这是一段无法解析的摘要", {
    language: "none",
    scanned: false,
    truncated: false,
    items: [],
  });
  assert.equal(parsed.structured, false);
  assert.equal(parsed.role, "unknown");
  assert.match(parsed.summary, /无法解析/);
});

test("mergeRepoSummaryPrior keeps user match terms across regeneration", () => {
  const merged = mergeRepoSummaryPrior(
    {
      domain: "商品",
      role: "domain-service",
      matchTerms: ["Goods"],
      matchHints: { strong: ["商品"], weak: [] },
      summary: "管理商品主数据。",
      structured: true,
    },
    {
      domain: "供端商品",
      role: "domain-service",
      matchTerms: ["BOM", "果标"],
      matchHints: { strong: ["果标标准", "库销比"], weak: ["门店"] },
      summary: "用户补充：还管果标与库销比，不管门店运营。",
    },
  );
  assert.ok(merged.matchTerms.includes("BOM"));
  assert.ok(merged.matchTerms.includes("Goods"));
  assert.ok(merged.matchHints.strong.includes("果标标准"));
  assert.ok(merged.matchHints.strong.includes("商品"));
  assert.ok(merged.matchHints.weak.includes("门店"));
});

test("repoSummaryUserPrompt includes subpath and structure, and repo fs tools support find_files and binary guard", async () => {
  await withTempRepoAsync(
    {
      "dist/bundle.js": "console.log('ignored')",
      "src/routes/orders.ts": "export const orderRoutes = [];",
      "assets/logo.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
    },
    async (root) => {
      const tools = createRepoSummaryTools(root);
      const listTree = tools.find((tool) => tool.name === "list_tree");
      const findFiles = tools.find((tool) => tool.name === "find_files");
      const readFile = tools.find((tool) => tool.name === "read_file");
      assert.ok(listTree && findFiles && readFile);

      const tree = await listTree.execute({ path: ".", depth: 2 });
      assert.ok(!tree.entries.some((entry) => entry.startsWith("dist/")));
      assert.ok(tree.entries.includes("src/routes/"));

      const found = await findFiles.execute({ query: "order", extensions: [".ts"] });
      assert.deepEqual(found.files, ["src/routes/orders.ts"]);

      const binary = await readFile.execute({ path: "assets/logo.png" });
      assert.match(binary.error || "", /二进制/);

      const prompt = JSON.parse(
        repoSummaryUserPrompt({
          alias: "demo",
          subpath: "apps/web",
          entities: { language: "typescript", scanned: true, truncated: false, items: [] },
          techStack: { items: ["React"], evidence: ["apps/web/package.json"] },
          structure: {
            kind: "frontend",
            topDirs: ["src"],
            workspaces: [],
            manifests: [],
            pages: [{ name: "Orders", path: "apps/web/src/pages/orders/index.tsx", kind: "page" }],
            apis: [],
            stores: [],
          },
        }),
      );
      assert.equal(prompt.subpath, "apps/web");
      assert.equal(prompt.structure.kind, "frontend");
      assert.equal(prompt.structure.pages[0].name, "Orders");
    },
  );
});

test("scanJavaEntities and scanEntities note when no recognizable sources exist", () => {
  withTempRepo({ "README.md": "hello\n" }, (root) => {
    const javaScanned = scanJavaEntities(root);
    assert.equal(javaScanned.scanned, false);
    assert.equal(javaScanned.language, "none");
    assert.equal(javaScanned.items.length, 0);

    const anyScanned = scanEntities(root);
    assert.equal(anyScanned.scanned, false);
    assert.equal(anyScanned.language, "none");
    assert.equal(anyScanned.items.length, 0);
    assert.doesNotMatch(anyScanned.note || "", /首版仅扫描 Java/);
  });
});
