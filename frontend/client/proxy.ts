import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { buildBackendHeaders, resolveApiOrigin } from "./api-client.ts";
import { readState, stateDirectory } from "./state.ts";

const IMAGE_PROXY_MIME_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
// 允许代理层透传单张图片上传（后端硬上限为 5MB，代理留 8MB 余量交由后端返回标准 413 业务错误）
const IMAGE_PROXY_BODY_LIMIT = 8 * 1024 * 1024;

const PASSTHROUGH_RESPONSE_HEADERS = [
  "content-type",
  "x-request-id",
  "cache-control",
  "etag",
  "content-disposition",
  "x-content-type-options",
] as const;

export function registerApiProxy(
  app: FastifyInstance,
  fallbackApiOrigin: string,
  home = stateDirectory(),
) {
  app.addContentTypeParser(
    IMAGE_PROXY_MIME_TYPES,
    { parseAs: "buffer", bodyLimit: IMAGE_PROXY_BODY_LIMIT },
    (_request, body, done) => done(null, body),
  );
  app.all("/api/*", (request, reply) => forward(fallbackApiOrigin, home, request, reply));
  app.all("/health", (request, reply) => forward(fallbackApiOrigin, home, request, reply));
}

async function forward(
  fallbackApiOrigin: string,
  home: string,
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const state = readState(home);
  const apiOrigin = resolveApiOrigin(state, fallbackApiOrigin);
  const target = new URL(request.url, apiOrigin);
  const baseHeaders = new Headers();
  const contentType = request.headers["content-type"];
  if (contentType) baseHeaders.set("content-type", contentType);
  const requestId = request.headers["x-request-id"];
  if (typeof requestId === "string") baseHeaders.set("x-request-id", requestId);
  const ifNoneMatch = request.headers["if-none-match"];
  if (typeof ifNoneMatch === "string") baseHeaders.set("if-none-match", ifNoneMatch);
  const headers = buildBackendHeaders(state, baseHeaders);

  let body: BodyInit | undefined;
  if (request.method !== "GET" && request.method !== "HEAD") {
    if (Buffer.isBuffer(request.body)) {
      body = new Uint8Array(request.body);
    } else if (typeof request.body === "string") {
      body = request.body;
    } else if (request.body !== undefined && request.body !== null) {
      body = JSON.stringify(request.body);
    } else if (contentType && contentType.toLowerCase().includes("application/json")) {
      body = "{}";
    }
  }

  const response = await fetch(target, { method: request.method, headers, body });
  reply.code(response.status);
  for (const name of PASSTHROUGH_RESPONSE_HEADERS) {
    const value = response.headers.get(name);
    if (value) reply.header(name, value);
  }
  if (response.status === 204 || response.status === 304) {
    return reply.send();
  }
  const payload = Buffer.from(await response.arrayBuffer());
  return reply.send(payload);
}
