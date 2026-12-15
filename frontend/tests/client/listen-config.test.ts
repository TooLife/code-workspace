import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  collectLanIpv4Addresses,
  formatListenBanner,
  formatMdnsHost,
  resolveClientListenConfig,
} from "../../client/listen-config.ts";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("resolveClientListenConfig 默认仅监听 127.0.0.1:4317", () => {
  assert.deepEqual(resolveClientListenConfig({}, []), { host: "127.0.0.1", port: 4317 });
});

test("resolveClientListenConfig 支持 --lan 与 CWM_CLIENT_HOST 覆盖", () => {
  assert.deepEqual(resolveClientListenConfig({}, ["--lan"]), { host: "0.0.0.0", port: 4317 });
  assert.deepEqual(
    resolveClientListenConfig({ CWM_CLIENT_HOST: "192.168.1.20", CWM_CLIENT_PORT: "4400" }, [
      "--lan",
    ]),
    { host: "192.168.1.20", port: 4400 },
  );
  assert.throws(
    () => resolveClientListenConfig({ CWM_CLIENT_PORT: "invalid" }, []),
    /无效的 CWM_CLIENT_PORT/,
  );
  assert.throws(
    () => resolveClientListenConfig({ CWM_CLIENT_PORT: "70000" }, []),
    /无效的 CWM_CLIENT_PORT/,
  );
});

test("formatMdnsHost 兼容 macOS 与 Windows 主机名", () => {
  assert.equal(formatMdnsHost("jasonmbp.local"), "jasonmbp.local");
  assert.equal(formatMdnsHost("jasonmbp.local."), "jasonmbp.local");
  assert.equal(formatMdnsHost("DESKTOP-WIN11"), "DESKTOP-WIN11.local");
  assert.equal(formatMdnsHost("jasonmbp.corp.example"), "jasonmbp.local");
  assert.equal(formatMdnsHost("localhost"), null);
  assert.equal(formatMdnsHost("   "), null);
});

test("collectLanIpv4Addresses 过滤回环、IPv6 与链路本地地址", () => {
  const ips = collectLanIpv4Addresses({
    lo0: [
      {
        address: "127.0.0.1",
        netmask: "255.0.0.0",
        family: "IPv4",
        mac: "00:00:00:00:00:00",
        internal: true,
        cidr: "127.0.0.1/8",
      },
    ],
    en0: [
      {
        address: "172.20.10.3",
        netmask: "255.255.255.240",
        family: "IPv4",
        mac: "aa:bb:cc:dd:ee:ff",
        internal: false,
        cidr: "172.20.10.3/28",
      },
      {
        address: "169.254.10.1",
        netmask: "255.255.0.0",
        family: "IPv4",
        mac: "aa:bb:cc:dd:ee:ff",
        internal: false,
        cidr: "169.254.10.1/16",
      },
      {
        address: "fe80::1",
        netmask: "ffff:ffff:ffff:ffff::",
        family: "IPv6",
        mac: "aa:bb:cc:dd:ee:ff",
        internal: false,
        cidr: "fe80::1/64",
        scopeid: 4,
      },
    ],
  });
  assert.deepEqual(ips, ["172.20.10.3"]);
});

test("formatListenBanner 区分默认本机与局域网监听提示", () => {
  assert.deepEqual(formatListenBanner({ host: "127.0.0.1", port: 4317 }), [
    "客户端已启动 http://127.0.0.1:4317",
  ]);
  const lanLines = formatListenBanner({
    host: "0.0.0.0",
    port: 4317,
    hostname: "jasonmbp.local",
    lanIps: ["172.20.10.3"],
  });
  assert.deepEqual(lanLines, [
    "客户端已启动 http://127.0.0.1:4317",
    "局域网固定地址（mDNS）: http://jasonmbp.local:4317",
    "局域网 IP: http://172.20.10.3:4317",
    "提示: 当前已开放局域网访问且无登录鉴权，仅限可信局域网或热点临时使用。",
  ]);
});

test("vite.config.ts 默认绑定 127.0.0.1 并允许 .local mDNS 域名", () => {
  const source = fs.readFileSync(path.join(frontendRoot, "vite.config.ts"), "utf8");
  assert.match(source, /VITE_HOST/);
  assert.match(source, /127\.0\.0\.1/);
  assert.match(source, /allowedHosts:\s*\[\s*"\.local"\s*\]/);
});

test("根 package.json 启动脚本通过 -- 向 workspace 透传 --lan 与 --host 参数", () => {
  const rootPackage = JSON.parse(
    fs.readFileSync(path.join(frontendRoot, "..", "package.json"), "utf8"),
  ) as { scripts: Record<string, string> };
  for (const name of ["dev:web", "dev:client", "start"]) {
    assert.match(rootPackage.scripts[name] ?? "", /\s--$/);
  }
});
