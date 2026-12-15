/**
 * @module runtime/ai/schema-validator
 * @description 零依赖轻量级 JSON Schema 运行时前置校验器，专用于拦截 LLM Function Calling 传参漂移。
 *
 * 对应《Agent 工程风险与踩坑台账》中的 `[P-19]`（模型传参漂移绕过工具前置校验，导致脏参数直达业务处理函数或报错信息模糊）。
 *
 * 在 Agent 执行链路中的位置：
 * ```
 * LLM 输出 tool_call.arguments
 *   → parseToolArguments()（JSON 语法与对象校验）
 *   → validateToolArgsAgainstSchema()（本模块：按工具声明 Schema 校验必填项、类型、枚举、边界、嵌套数组/对象）
 *   ├─ 失败 → 直接拦截不执行工具，返回结构化纠偏提示给模型下一轮自纠，并记录 P-19 透视台护栏事件
 *   └─ 通过 → 进入 tool.prepareApproval() 或 tool.execute()
 * ```
 *
 * 设计权衡：
 * - 零外部依赖（不引入 Ajv 及其代码生成逻辑），避免客户端打包体积膨胀与 CSP/动态 eval 风险；
 * - 聚焦覆盖 Function Calling 高频子集：`type`（单类型或联合数组）、`enum`、`const`、`minLength`/`maxLength`/`pattern`、
 *   `minimum`/`maximum`、`minItems`/`maxItems`/`items`、`required`/`properties`/`additionalProperties: false`；
 * - 单次校验最多收集 `12` 条错误即早停，格式化反馈给模型时仅取前 `5` 条最核心错误，防止畸形大数组把错误提示撑爆。
 */

/**
 * 单条 JSON Schema 校验失败明细。
 */
export type SchemaValidationError = {
  /** 出错字段的路径表达式（顶层字段如 `"release_date"`，嵌套字段如 `"steps[0].intent"`，根节点为 `"$"`）。 */
  path: string;
  /** 面向模型与开发者直接可读的中文错误说明。 */
  message: string;
  /** 可选，Schema 期望的类型、枚举或边界约束描述。 */
  expected?: string;
  /** 可选，实际传入值的类型或取值摘要。 */
  actual?: string;
};

/**
 * `validateToolArgsAgainstSchema()` 的完整校验结果。
 */
export type SchemaValidationResult = {
  /** 是否全部通过校验（`errors.length === 0`）。 */
  ok: boolean;
  /** 校验失败明细列表（最多 12 条）。 */
  errors: SchemaValidationError[];
};

/**
 * 将运行时值的实际类型转换为 JSON Schema 术语（区分 `null`、`array`、`integer` 与普通 `number`/`object`）。
 * 便于在错误提示中准确指出差异（例如模型把 `"10"` 传给了要求 `integer` 的字段）。
 */
function describeActualType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number" && Number.isInteger(value)) return "integer";
  return typeof value;
}

/**
 * 检查运行时值是否匹配单一 JSON Schema 原始类型关键字。
 *
 * 注意特殊边界：
 * - `"number"` 排除了 `NaN` 与 `Infinity`（`Number.isFinite`）；
 * - `"object"` 严格排除 `null` 和 `Array`；
 * - 遇到未识别的扩展类型名时返回 `true`（宽容放行，避免误伤第三方 MCP 工具的自定义扩展 Schema）。
 */
function matchesSingleType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return Boolean(value && typeof value === "object" && !Array.isArray(value));
    case "null":
      return value === null;
    default:
      return true;
  }
}

/**
 * 递归按 JSON Schema 规则校验任意节点值，并将错误追加至 `errors` 集合。
 *
 * 校验顺序与短路策略：
 * 1. 错误总数达到 `12` 条即刻返回，避免超长数组/深层对象引发性能退化与噪声错误刷屏；
 * 2. 先校验 `type`（单类型或联合类型数组）：类型都不匹配时直接短路返回，不继续做无意义的枚举/长度/子属性检查；
 * 3. 再校验精确值约束 `enum` 与 `const`（使用 `Object.is` 精准比较，避免 `NaN` 或隐式类型转换干扰）；
 * 4. 最后按运行时实际值类型分派至 string / number / array / object 专属约束与子项递归。
 *
 * @param value - 当前待校验的运行时值。
 * @param schema - 当前节点对应的 JSON Schema 定义对象。
 * @param fieldPath - 当前节点的可读路径（根为 `"$"`）。
 * @param errors - 共享错误收集数组（原地追加）。
 */
function validateValue(
  value: unknown,
  schema: Record<string, unknown>,
  fieldPath: string,
  errors: SchemaValidationError[],
): void {
  // 防御性早停：单次工具校验最多收集 12 条问题，避免大数组逐项报错拖慢循环
  if (errors.length >= 12) return;

  // 1. 类型校验：支持单类型（如 "string"）以及 JSON Schema 联合类型数组（如 ["string", "null"]）
  const rawType = schema.type;
  if (typeof rawType === "string") {
    if (!matchesSingleType(value, rawType)) {
      errors.push({
        path: fieldPath,
        message: `字段 ${fieldPath} 类型应为 ${rawType}，实际为 ${describeActualType(value)}`,
        expected: rawType,
        actual: describeActualType(value),
      });
      return;
    }
  } else if (Array.isArray(rawType)) {
    const allowed = rawType.filter((item): item is string => typeof item === "string");
    if (allowed.length > 0 && !allowed.some((item) => matchesSingleType(value, item))) {
      errors.push({
        path: fieldPath,
        message: `字段 ${fieldPath} 类型应为 ${allowed.join(" | ")}，实际为 ${describeActualType(value)}`,
        expected: allowed.join(" | "),
        actual: describeActualType(value),
      });
      return;
    }
  }

  // 2. 枚举约束校验：常用于 skill_id、intent、status 等受控取值，防止模型编造不存在的枚举项
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const matched = schema.enum.some((item) => Object.is(item, value));
    if (!matched) {
      errors.push({
        path: fieldPath,
        message: `字段 ${fieldPath} 取值不在允许枚举内（允许：${schema.enum.map((v) => JSON.stringify(v)).join(", ")}）`,
        expected: schema.enum.map((v) => String(v)).join(" | "),
        actual: String(value),
      });
      return;
    }
  }

  // 3. 常量约束校验
  if ("const" in schema && !Object.is(schema.const, value)) {
    errors.push({
      path: fieldPath,
      message: `字段 ${fieldPath} 必须等于 ${JSON.stringify(schema.const)}`,
      expected: String(schema.const),
      actual: String(value),
    });
    return;
  }

  // 4. 字符串长度与正则格式校验
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      errors.push({
        path: fieldPath,
        message: `字段 ${fieldPath} 长度不能小于 ${schema.minLength}`,
        expected: `minLength>=${schema.minLength}`,
        actual: String(value.length),
      });
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      errors.push({
        path: fieldPath,
        message: `字段 ${fieldPath} 长度不能超过 ${schema.maxLength}`,
        expected: `maxLength<=${schema.maxLength}`,
        actual: String(value.length),
      });
    }
    if (typeof schema.pattern === "string" && schema.pattern) {
      try {
        if (!new RegExp(schema.pattern).test(value)) {
          errors.push({
            path: fieldPath,
            message: `字段 ${fieldPath} 不符合格式约束 /${schema.pattern}/`,
            expected: schema.pattern,
            actual: value,
          });
        }
      } catch {
        // 第三方 MCP 工具的 Schema 中偶尔携带非 JS 兼容正则语法（如 PCRE 特性），
        // 忽略无效正则而非抛异常中断整个工具执行
      }
    }
    return;
  }

  // 5. 数值上下界校验
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push({
        path: fieldPath,
        message: `字段 ${fieldPath} 不能小于 ${schema.minimum}`,
        expected: `>=${schema.minimum}`,
        actual: String(value),
      });
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push({
        path: fieldPath,
        message: `字段 ${fieldPath} 不能大于 ${schema.maximum}`,
        expected: `<=${schema.maximum}`,
        actual: String(value),
      });
    }
    return;
  }

  // 6. 数组长度边界及逐元素递归校验
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push({
        path: fieldPath,
        message: `字段 ${fieldPath} 至少需要 ${schema.minItems} 项，当前为 ${value.length} 项`,
        expected: `minItems>=${schema.minItems}`,
        actual: String(value.length),
      });
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      errors.push({
        path: fieldPath,
        message: `字段 ${fieldPath} 最多允许 ${schema.maxItems} 项，当前为 ${value.length} 项`,
        expected: `maxItems<=${schema.maxItems}`,
        actual: String(value.length),
      });
    }
    if (schema.items && typeof schema.items === "object" && !Array.isArray(schema.items)) {
      const itemSchema = schema.items as Record<string, unknown>;
      for (let i = 0; i < value.length; i += 1) {
        validateValue(value[i], itemSchema, `${fieldPath}[${i}]`, errors);
      }
    }
    return;
  }

  // 7. 对象必填字段、已声明子属性递归与额外未声明字段禁止校验
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const required = Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => typeof item === "string")
      : [];
    for (const key of required) {
      if (!(key in obj) || obj[key] === undefined) {
        errors.push({
          path: fieldPath === "$" ? key : `${fieldPath}.${key}`,
          message: `缺少必填参数 ${fieldPath === "$" ? key : `${fieldPath}.${key}`}`,
          expected: "required",
          actual: "undefined",
        });
      }
    }

    const props =
      schema.properties &&
      typeof schema.properties === "object" &&
      !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, unknown>)
        : {};
    for (const [key, propSchema] of Object.entries(props)) {
      // 可选字段未传入（undefined）时跳过子规则检查；是否必填已由上方 required 逻辑处理
      if (!(key in obj) || obj[key] === undefined) continue;
      if (!propSchema || typeof propSchema !== "object" || Array.isArray(propSchema)) continue;
      const nextPath = fieldPath === "$" ? key : `${fieldPath}.${key}`;
      validateValue(obj[key], propSchema as Record<string, unknown>, nextPath, errors);
    }

    // 仅当 Schema 显式声明 `additionalProperties: false` 时拒绝未知参数（兼容允许透传扩展字段的工具）
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(obj)) {
        if (!(key in props)) {
          errors.push({
            path: fieldPath === "$" ? key : `${fieldPath}.${key}`,
            message: `参数 ${key} 未在工具 Schema 中定义（禁止额外字段）`,
            expected: "defined property",
            actual: key,
          });
        }
      }
    }
  }
}

/**
 * 在工具执行前，对照工具声明的 JSON Schema 校验解析后的 Function Calling 参数对象（对应 `[P-19]`）。
 *
 * 宽容入口：
 * - 若工具未提供 `schema` 或 `schema` 是没有任何约束关键字的空对象 `{}`（部分外部 MCP 工具的常见形态），
 *   直接返回 `{ ok: true, errors: [] }` 放行，避免误拦截无约束工具。
 *
 * @param args - 经 `parseToolArguments()` 解析后的工具参数对象。
 * @param schema - 工具定义的 `parameters` JSON Schema。
 * @returns 校验是否通过以及错误明细数组。
 */
export function validateToolArgsAgainstSchema(
  args: Record<string, unknown>,
  schema?: Record<string, unknown>,
): SchemaValidationResult {
  if (!schema || typeof schema !== "object") {
    return { ok: true, errors: [] };
  }
  const hasRules =
    "type" in schema ||
    "properties" in schema ||
    "required" in schema ||
    "additionalProperties" in schema;
  if (!hasRules) {
    return { ok: true, errors: [] };
  }
  const errors: SchemaValidationError[] = [];
  validateValue(args, schema, "$", errors);
  return { ok: errors.length === 0, errors };
}

/**
 * 将前 5 条 Schema 校验失败明细拼装为面向 LLM 自纠的中文错误提示语。
 *
 * 返回的文案会作为 `role: "tool"` 观测内容中的 `error` 字段回注给模型，
 * 使其明确知道错在哪个字段、该如何按 Schema 修正后发起下一轮调用。
 *
 * @param toolName - 发生参数校验失败的工具名。
 * @param errors - `validateToolArgsAgainstSchema()` 返回的错误列表。
 * @returns 简洁明确的单段中文纠偏提示。
 */
export function formatSchemaValidationError(
  toolName: string,
  errors: SchemaValidationError[],
): string {
  const details = errors
    .slice(0, 5)
    .map((item) => item.message)
    .join("；");
  return `工具 ${toolName} 参数未通过 JSON Schema 校验：${details}。请按工具参数定义修正后重试。`;
}
