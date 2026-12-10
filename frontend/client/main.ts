import { buildClient } from "./server.ts";

const port = Number(process.env.CWM_CLIENT_PORT || 4317);
const app = await buildClient();
await app.listen({ host: "127.0.0.1", port });
console.log("客户端已启动 http://127.0.0.1:" + port);
