# Docker 部署说明

中心服务在 Docker 中运行，SQLite 数据落在宿主机磁盘上的命名卷里。
Workspace 助手不容器化，仍以 npm 全局包装在浏览器所在电脑上（见「助手接入」）。

## 文件

```text
Dockerfile          两阶段构建：npm ci + 构建 → node:24-slim 运行
docker-compose.yml  单个服务 app-server + 命名卷 workbench-data
.env.example        复制为 .env 后按需修改
.dockerignore       排除 node_modules、.git、测试与已有数据
```

## 启动

```bash
cp .env.example .env
docker compose up -d --build
docker compose logs -f app-server
```

首次访问 `http://127.0.0.1:46321` 会要求创建账号。

## 数据持久化

数据目录在容器内是 `/data/workbench/.workbench`，默认对应命名卷 `workbench-data`：

```text
/data/workbench/.workbench/workbench.sqlite        主数据库（WAL 模式）
/data/workbench/.workbench/workbench.sqlite-wal    预写日志
/data/workbench/.workbench/workbench.sqlite-shm    共享内存索引
/data/workbench/.workbench/backups/                每日备份，保留 7 份
/data/workbench/.workbench/reports/                审查报告快照
```

容器内路径由 `CWM_PARENT` 决定，compose 已固定为 `/data/workbench`。
不要把 `CWM_PARENT` 指到容器可写层（例如 `/tmp`），否则 `docker compose down`
之后数据会随容器一起消失。

### 使用本机已有数据库

宿主机上已经有 `.workbench/workbench.sqlite` 时，把那整个 `.workbench` 目录挂到
容器内的 `/data/workbench/.workbench`，容器就直接读写原来那份数据：

```bash
CWM_DATA_DIR=/Users/you/code-workspace/.workbench docker compose up -d
```

```bash
CWM_DATA_DIR=/Users/you/code-workspace/.workbench docker compose logs -f app-server
```

要点：

- 挂载的是 `.workbench` 目录本身（里面含 `workbench.sqlite`、`backups/`、`reports/`），
  不是它的上级工作台根目录。容器不再从数据库里记录的 `parentFolder` 推导数据库位置，
  而是用启动配置 `settings.json` 指向的那个路径，所以数据库记录里的宿主机绝对路径
  可以在容器里原样保留。
- 复制数据库只能用 SQLite 的在线备份，不能 `cp`：

  ```bash
  sqlite3 "file:$HOME/code-workspace/.workbench/workbench.sqlite?mode=ro" \
    ".backup '/path/to/target/workbench.sqlite'"
  ```

  直接 `cp` 会漏掉 WAL 里未 checkpoint 的数据。

- 同一份数据库只能有一个进程打开。挂载前先停掉宿主机上 `npm start` 启动的中心服务，
  否则容器会因 `SQLITE_BUSY` 写入失败。
- 宿主机数据库里有账号、密钥和助手配对信息（`users`、`assistant.identity`、凭证引用）。
  挂载后这些内容原样进入容器，登录态和已配对的助手可继续使用；但凭证本身存放在
  宿主机钥匙串里，容器内读不到（见「已知限制」）。
- macOS 上 Docker Desktop 的文件共享需要把该目录加进 Settings → Resources → File sharing，
  否则容器看到的是空目录。

`CWM_DATA_DIR` 留空时仍使用命名卷 `workbench-data`，两种方式互斥。

### 备份

```bash
docker compose exec app-server \
  node -e "const D=require('better-sqlite3');new D('/data/workbench/.workbench/workbench.sqlite').backup('/data/workbench/.workbench/backups/manual-'+Date.now()+'.sqlite')"
docker compose cp app-server:/data/workbench/.workbench/backups ./backups
```

注意：`better-sqlite3` 的 `backup()` 是唯一安全的在线拷贝方式。
直接 `cp` 数据库文件会漏掉 WAL 中尚未 checkpoint 的数据。

### 换成 bind mount

需要把数据放在宿主机某个具体目录时，设置 `CWM_DATA_DIR` 指到那个目录
（它应含有 `workbench.sqlite`；为空目录时容器会自己初始化）：

```bash
CWM_DATA_DIR=/Users/you/cwm-data docker compose up -d
```

该变量直接替换 compose 里的挂载源，`docker compose config` 可确认渲染结果。
macOS 上跨文件系统挂载 SQLite 时，WAL 依赖 `fsync`，绑定挂载可能比命名卷慢，
写入密集的作业会变慢。若出现 `SQLITE_BUSY`，先确认没有第二个进程打开了同一个数据库文件。

## 助手接入

助手形态不变：npm 全局包、用户级自启动、只监听 `127.0.0.1:46322`。

```bash
npm install -g cwm-assistant    # 需要 Node 22.13+（推荐 24 LTS）
```

装完自动在后台启动，浏览器打开工作台即可连接，只需要选一次工作目录。

连接方向是浏览器直连助手、助手反向回调中心，所以：

- 端口发布绑在 `127.0.0.1` 时无需任何额外配置；
- **不需要** `host.docker.internal`，中心不会主动拨号助手；
- 助手接受任何工作台接入，协议上 http 与 https 都行；跨机器访问的实际限制来自浏览器的安全上下文，见下文。

容器的 `os.networkInterfaces()` 是容器网卡，中心原来靠它判断「是否本机访问」。
Docker 端口发布后，客户端地址是网关 IP（非回环），所以必须显式声明可信 Host：

| 变量                | 作用                                                                 |
| ------------------- | -------------------------------------------------------------------- |
| `CWM_PUBLIC_ORIGIN` | 浏览器与助手使用的地址；同时决定登录 Cookie 是否加 `Secure`          |
| `CWM_TRUSTED_HOSTS` | 额外接受的 Host 值（只写主机名，逗号分隔），用于恢复端口发布后的访问 |

只设置 `CWM_PUBLIC_ORIGIN=http://127.0.0.1:46321` 时，`Host: 127.0.0.1:46321` 会被放行，
但 `Host: localhost:46321` 仍返回 403。要两者都可用，设置：

```env
CWM_TRUSTED_HOSTS=127.0.0.1,localhost
```

未列入白名单的 Host 仍返回 403（`LOCAL_ONLY`），跨站 `Origin` 仍返回 403（`INVALID_ORIGIN`），
这两条边界没有被放宽。

### 需要从别的电脑访问

局域网内直接走 HTTP 即可，不需要证书：

1. 端口改绑到宿主可达地址：`.env` 里 `CWM_BIND_ADDRESS=0.0.0.0`；
2. 把其它电脑访问时用的地址写进 `CWM_TRUSTED_HOSTS`（只写主机名或 IP，不含端口）；
3. `CWM_PUBLIC_ORIGIN` 保持 `http://127.0.0.1:46321` 不变——它只决定登录 Cookie 是否加
   `Secure`，而 HTTP 下加了这个标记浏览器就不会保存；
4. 助手在各自电脑上单独安装、单独配对，每台电脑需要自己的 Node 24 与 Git 2.38+。

`CWM_TRUSTED_HOSTS` 是为了让中心的 Host 校验放行。未列入的主机名仍返回 403
（`LOCAL_ONLY`），跨站 `Origin` 仍返回 403（`INVALID_ORIGIN`），这两条边界没有放宽。

**明文 HTTP 的代价**：登录 Cookie 与 API 请求都在网络上明文传输，只能用于可信内网。
需要加密时再叠加 TLS 反向代理，并把 `CWM_PUBLIC_ORIGIN` 改成 `https://<域名>`。

**浏览器安全上下文**：`http://<局域网 IP>` 不是安全上下文，
`crypto.randomUUID()` 在这种页面里不存在。前端已统一走
`apps/web/src/shared/lib/uuid.ts` 的 `uuid()`，它在没有原生实现时用
`crypto.getRandomValues()` 拼出等价的 UUID v4，因此功能不受影响。

### 用 UTM 中的 Windows 虚拟机访问

虚拟机与宿主机的网络是隔离的，不能直接访问宿主的局域网地址，需要单独的 TLS 入口。
以下步骤在 macOS 宿主 + UTM 共享网络上实测可用；guest IP 是 `192.168.64.2`，
宿主在该网段的地址是 `192.168.64.1`（`ifconfig bridge100` 可确认）。

**1. 生成一套自签证书**

放在仓库外，避免把私钥提交进去：

```bash
mkdir -p ~/.cwm-tls/certs && cd ~/.cwm-tls
openssl req -x509 -newkey rsa:2048 -sha256 -days 825 -nodes \
  -keyout ca.key -out ca.crt -subj "/CN=CWM Local Test CA" \
  -addext "basicConstraints=critical,CA:TRUE,pathlen:0" \
  -addext "keyUsage=critical,keyCertSign,cRLSign"
```

服务端证书的 SAN 必须包含虚拟机实际访问的那个地址，否则浏览器仍然报错：

```bash
cat > san.cnf <<'EOF'
[req]
distinguished_name=dn
prompt=no
[dn]
CN=192.168.64.1
[v3]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=IP:192.168.64.1,IP:127.0.0.1,DNS:localhost
EOF
openssl req -newkey rsa:2048 -nodes -keyout server.key -out server.csr -config san.cnf
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
  -out server.crt -days 825 -sha256 -extfile san.cnf -extensions v3
```

**2. 用 Caddy 容器做 TLS 反代**

站点地址写 `:46326` 而不是 IP：Caddy 跑在 compose 网络里，没有宿主机的
`192.168.64.1` 这块网卡，IP 绑定会启动失败。

```bash
cat > ~/.cwm-tls/Caddyfile <<'EOF'
:46326 {
	tls /etc/caddy/certs/server.crt /etc/caddy/certs/server.key
	reverse_proxy app-server:46321
}
EOF
cp ~/.cwm-tls/{server.crt,server.key} ~/.cwm-tls/certs/
```

对应的 compose 覆盖文件与仓库的分开保存，`docker compose` 支持多文件叠加：

```yaml
services:
  tls-proxy:
    image: caddy:2-alpine
    restart: unless-stopped
    ports:
      - "192.168.64.1:46326:46326"
    volumes:
      - /Users/<you>/.cwm-tls/Caddyfile:/etc/caddy/Caddyfile:ro
      - /Users/<you>/.cwm-tls/certs:/etc/caddy/certs:ro
    depends_on:
      - app-server
```

两个容器要同处一个 compose 网络，才能按服务名 `app-server` 反代。启动：

```bash
docker compose -f docker-compose.yml -f ~/.cwm-tls/compose.tls.yml up -d
```

本地构建镜像时再加一层 `-f docker-compose.build.yml`。

**3. 让中心接受这个 Host**

反代把 `Host: 192.168.64.1:46326` 原样透传给中心，`.env` 里必须列上这个主机名，
否则返回 403（`LOCAL_ONLY`）：

```env
CWM_TRUSTED_HOSTS=127.0.0.1,localhost,192.168.64.1
```

`CWM_BIND_ADDRESS` 保持 `127.0.0.1` 即可——反代从 compose 网络内部访问
`app-server:46321`，不需要把端口发布到宿主网卡。改完 `.env` 后
`docker compose ... up -d` 会重建容器。

**4. 虚拟机里信任这张 CA**

先把宿主上的 `~/.cwm-tls/ca.crt` 送进虚拟机——用 UTM 的共享目录，或：

```bash
utmctl file push <vm-uuid> "C:\Users\Public\cwm-ca.crt" < ~/.cwm-tls/ca.crt
```

然后浏览器需要把它装进**计算机**的受信任根，而不是当前用户的存储：

```powershell
Import-Certificate -FilePath C:\Users\Public\cwm-ca.crt `
  -CertStoreLocation Cert:\LocalMachine\Root
```

用 `utmctl exec` 时必须显式指定 `-CertStoreLocation Cert:\LocalMachine\Root`：
该命令以 `NT AUTHORITY\SYSTEM` 身份运行，写 `CurrentUser` 会落到 SYSTEM 自己的存储里，
浏览器和 PowerShell 都看不到。

**5. 虚拟机里安装并配置助手**

助手反向校验中心身份（`fetchWorkbenchIdentity`）也走 TLS，Node 不读 Windows
证书存储，需要单独指一份 CA：

```powershell
mkdir $env:USERPROFILE\.cwm-tls -Force
Copy-Item C:\Users\Public\cwm-ca.crt $env:USERPROFILE\.cwm-tls\cwm-ca.crt
[Environment]::SetEnvironmentVariable(
  'NODE_EXTRA_CA_CERTS',
  "$env:USERPROFILE\.cwm-tls\cwm-ca.crt",
  'User'
)
```

之后正常安装助手（Node 24 + Git 2.38+），并在浏览器里配对：

```powershell
npm install -g cwm-assistant
```

**6. 验证**

在虚拟机里执行，或直接用虚拟机浏览器打开地址：

```powershell
Invoke-WebRequest -UseBasicParsing -Uri https://192.168.64.1:46326/api/health
# 期望 200 {"ok":true,"mode":"central"}
```

页面打开后登录，点顶栏的助手按钮完成配对，再试一次本机目录选择或仓库克隆。

这套证书只覆盖测试网段，且需要手工续期。正式部署仍应使用域名 + 可续期证书，
并按「需要从别的电脑访问」的四步配置。

## 已知限制

- **通知 Webhook 凭证在本镜像中不可用。** `credential-store.ts` 在 Linux 上走
  secret-service，容器内没有 DBus 会话，保存会失败并返回
  「保存失败：请检查平台与官方 Webhook 地址」。这是既有行为，容器放大了它：
  macOS 钥匙串和 Windows 凭据管理器都不存在。启用通知前需要改动凭证存储方案
  （环境变量、Docker secret，或加密后入库）。
- **仓库挂载与 Git 不在此容器内。** 中心不读写宿主机仓库路径；
  克隆、worktree、打开 IDE、读取 Agent 会话全部由 Workspace 助手在宿主机执行。
  中心的 `/api/workspaces/.../commits` 等端点已改为返回
  `409 ASSISTANT_REQUIRED`。
- **镜像内没有 git 可执行文件**（刻意如此）。`apps/app-server/dist/main.js` 中仍打包了
  少量历史上直连 git 的代码路径，但对应端点已全部改由助手承担。
- **`npm ci` 需要网络。** `better-sqlite3` 与 `@napi-rs/keyring` 走 prebuild 下载，
  无需编译器，但离线环境需要预热构建缓存。

## 与宿主直跑的关系

容器只是换了一种运行方式，不改数据库格式。原 `npm start` 方式仍可用，
两者共用同一份 `workbench.sqlite` 时只能有一个在运行（SQLite 单写者）。

推荐直接用宿主已有的 `.workbench` 目录挂载（见「使用本机已有数据库」），
容器读写的就是那一份文件，不需要任何复制。若确实要先把数据搬进命名卷：

```bash
docker compose up -d app-server
docker compose cp /path/to/old/.workbench/. app-server:/data/workbench/.workbench/
docker compose restart app-server
```

## 验证清单

```bash
docker compose exec app-server node -e "fetch('http://127.0.0.1:46321/api/health',{headers:{host:'127.0.0.1:46321'}}).then(r=>r.json()).then(console.log)"
curl -s -H 'Host: 127.0.0.1:46321' http://127.0.0.1:46321/api/health
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: evil.com' http://127.0.0.1:46321/api/health   # 期望 403
docker compose restart app-server        # 重启后账号与登录态应保留
```
