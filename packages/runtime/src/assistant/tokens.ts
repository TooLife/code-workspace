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
