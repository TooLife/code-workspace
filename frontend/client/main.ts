import { formatListenBanner, resolveClientListenConfig } from "./listen-config.ts";
import { buildClient } from "./server.ts";

const { host, port } = resolveClientListenConfig();
const app = await buildClient();
await app.listen({ host, port });
for (const line of formatListenBanner({ host, port })) {
  console.log(line);
}

let closing = false;
async function shutdown(signal: NodeJS.Signals) {
  if (closing) return;
  closing = true;
  const forceExit = setTimeout(() => process.exit(0), 2000);
  forceExit.unref();
  try {
    await app.close();
  } catch (error) {
    console.error(`关闭客户端失败（${signal}）:`, error);
  } finally {
    process.exit(0);
  }
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
