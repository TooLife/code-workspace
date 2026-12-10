import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

export function registerApiProxy(app: FastifyInstance, apiOrigin: string) {
  app.all("/api/*", (request, reply) => forward(apiOrigin, request, reply));
  app.all("/health", (request, reply) => forward(apiOrigin, request, reply));
}

async function forward(apiOrigin: string, request: FastifyRequest, reply: FastifyReply) {
  const target = new URL(request.url, apiOrigin);
  const headers = new Headers();
  const contentType = request.headers["content-type"];
  if (contentType) headers.set("content-type", contentType);
  const requestId = request.headers["x-request-id"];
  if (typeof requestId === "string") headers.set("x-request-id", requestId);
  const body =
    request.method === "GET" || request.method === "HEAD"
      ? undefined
      : JSON.stringify(request.body ?? {});
  const response = await fetch(target, { method: request.method, headers, body });
  const text = await response.text();
  reply.code(response.status);
  const responseType = response.headers.get("content-type");
  if (responseType) reply.header("content-type", responseType);
  const echoed = response.headers.get("x-request-id");
  if (echoed) reply.header("x-request-id", echoed);
  return reply.send(text);
}
