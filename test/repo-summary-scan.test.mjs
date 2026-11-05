import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  mergeRepoSummaryPrior,
  parseRepoSummaryModel,
} from "../packages/runtime/src/ai/repo-summary.ts";
import { scanJavaEntities, scanTechStack } from "../packages/runtime/src/ai/repo-summary-scan.ts";

test("scanJavaEntities collects entity-path and annotated classes", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-summary-scan-"));
  try {
    const entityDir = path.join(root, "src/main/java/com/demo/entity");
    fs.mkdirSync(entityDir, { recursive: true });
    fs.writeFileSync(
      path.join(entityDir, "User.java"),
      "package com.demo.entity;\npublic class User {}\n",
    );
    const modelDir = path.join(root, "src/main/java/com/demo/model");
    fs.mkdirSync(modelDir, { recursive: true });
    fs.writeFileSync(
      path.join(modelDir, "Order.java"),
      "package com.demo.model;\n@Entity\npublic class Order {}\n",
    );
    fs.writeFileSync(
      path.join(modelDir, "Helper.java"),
      "package com.demo.model;\npublic class Helper {}\n",
    );
    const scanned = scanJavaEntities(root);
    assert.equal(scanned.language, "java");
    assert.equal(scanned.scanned, true);
    assert.deepEqual(scanned.items.map((item) => item.name).sort(), ["Order", "User"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("scanTechStack reads Maven and package manifests", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-summary-stack-"));
  try {
    fs.writeFileSync(
      path.join(root, "pom.xml"),
      `<project>
        <properties><java.version>17</java.version></properties>
        <dependencies>
          <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter</artifactId></dependency>
          <dependency><groupId>org.mybatis.spring.boot</groupId><artifactId>mybatis-spring-boot-starter</artifactId></dependency>
        </dependencies>
      </project>`,
    );
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ dependencies: { react: "18.2.0", typescript: "5.0.0" } }),
    );
    const stack = scanTechStack(root);
    assert.ok(stack.items.includes("Java"));
    assert.ok(stack.items.includes("Spring Boot"));
    assert.ok(stack.items.includes("MyBatis"));
    assert.ok(stack.items.includes("React"));
    assert.ok(stack.evidence.includes("pom.xml"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("parseRepoSummaryModel accepts structured JSON and keeps entity terms", () => {
  const entities = {
    language: "java",
    scanned: true,
    truncated: false,
    items: [{ name: "UserEntity", path: "a/UserEntity.java" }],
  };
  const parsed = parseRepoSummaryModel(
    JSON.stringify({
      domain: "基础资料",
      role: "domain-service",
      matchTerms: ["用户"],
      matchHints: { strong: ["基础资料"], weak: ["字典"] },
      summary: "维护用户主数据，不负责订单。",
    }),
    entities,
  );
  assert.equal(parsed.structured, true);
  assert.equal(parsed.domain, "基础资料");
  assert.equal(parsed.role, "domain-service");
  assert.ok(parsed.matchTerms.includes("User"));
  assert.ok(parsed.matchTerms.includes("UserEntity"));
  assert.deepEqual(parsed.matchHints.strong, ["基础资料"]);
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

test("scanJavaEntities notes when no Java sources exist", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-summary-empty-"));
  try {
    fs.writeFileSync(path.join(root, "README.md"), "hello\n");
    const scanned = scanJavaEntities(root);
    assert.equal(scanned.scanned, false);
    assert.equal(scanned.language, "none");
    assert.equal(scanned.items.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
