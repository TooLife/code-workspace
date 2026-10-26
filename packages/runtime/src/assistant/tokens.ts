import type { AssistantGrant } from "@code-workspace/contracts";
import { generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";

export function createIdentityKeys() {
  const keys = generateKeyPairSync("ed25519");
  return {
    id: randomUUID(),
    publicKey: keys.publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKey: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

export function signMessage(value: unknown, privateKey: string): string {
  const payload = Buffer.from(JSON.stringify(value)).toString("base64url");
  return payload + "." + sign(null, Buffer.from(payload), privateKey).toString("base64url");
}

export function verifyMessage<T>(token: string, publicKey: string): T {
  const parts = token.split(".");
  if (
    parts.length !== 2 ||
    !verify(null, Buffer.from(parts[0]), publicKey, Buffer.from(parts[1], "base64url"))
  )
    throw new Error("签名无效");
  return JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as T;
}

export function verifyGrant(token: string, publicKey: string): AssistantGrant {
  const grant = verifyMessage<AssistantGrant>(token, publicKey);
  if (!Number.isFinite(grant.exp) || grant.exp <= Date.now()) throw new Error("连接授权已过期");
  if (!grant.userId || !grant.origin || !grant.browserId || !grant.deviceId)
    throw new Error("连接授权不完整");
  return grant;
}

export function workbenchOrigin(value: string): string {
  const url = new URL(value);
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash)
    throw new Error("工作台地址只需填写协议、主机和端口");
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  )
    throw new Error("跨机器工作台必须使用可信 HTTPS 地址");
  return url.origin;
}
