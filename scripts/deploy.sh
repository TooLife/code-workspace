#!/bin/bash
# 在浏览器所在电脑（macOS/Windows 的 Git Bash）执行，把中心服务跑起来。
#
#   bash scripts/deploy.sh              # 本地构建并启动
#   bash scripts/deploy.sh --pull       # 拉 ghcr 镜像并启动
#   bash scripts/deploy.sh --import <db>  # 导入一份存量 workbench.sqlite
#
# 脚本只做本地检查与编排调用，不改动仓库文件。
set -euo pipefail

cd "$(dirname "$0")/.."

PORT="${CWM_PORT:-46321}"
LAUNCHD_LABEL="com.jason.code-workspace-manager"
MODE="build"
IMPORT_DB=""

while [ $# -gt 0 ]; do
  case "$1" in
    --pull) MODE="pull"; shift ;;
    --import) IMPORT_DB="${2:-}"; shift 2 ;;
    *) echo "未知参数: $1"; exit 2 ;;
  esac
done

say() { printf '\n\033[1m==> %s\033[0m\n' "$1"; }
warn() { printf '\033[33m  ! %s\033[0m\n' "$1"; }
ok() { printf '\033[32m  ok %s\033[0m\n' "$1"; }

say "1/6 检查 docker"
if ! command -v docker >/dev/null 2>&1; then
  echo "未找到 docker。请先安装 Docker Desktop 或 OrbStack。"
  exit 1
fi
docker info >/dev/null 2>&1 || { echo "docker daemon 未运行。"; exit 1; }
ok "$(docker --version)"
docker compose version >/dev/null 2>&1 || { echo "需要 docker compose v2。"; exit 1; }
ok "compose $(docker compose version --short 2>/dev/null || echo v2)"

say "2/6 检查 $PORT 端口占用"
if command -v lsof >/dev/null 2>&1; then
  HOLDER=$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | awk 'NR==2 {print $1" pid="$2}' || true)
  if [ -n "$HOLDER" ]; then
    warn "端口被占用: $HOLDER"
    if launchctl print "gui/$(id -u)/$LAUNCHD_LABEL" >/dev/null 2>&1; then
      say "3/6 停掉旧 launchd 服务 $LAUNCHD_LABEL"
      launchctl bootout "gui/$(id -u)/$LAUNCHD_LABEL" || warn "bootout 失败，请手动处理"
      sleep 2
      ok "已卸载"
    else
      echo "占用者不是 launchd 服务，请手动停止后重试。"
      exit 1
    fi
  else
    ok "端口空闲"
  fi
else
  warn "无 lsof，跳过端口检查"
fi

say "4/6 准备 .env"
if [ ! -f .env ]; then
  cp .env.example .env
  ok "已从 .env.example 生成 .env"
else
  ok ".env 已存在，保持不动"
fi

if [ "$MODE" = "pull" ]; then
  say "5/6 拉取镜像"
  docker compose pull
  docker compose up -d
else
  say "5/6 本地构建镜像（首次较慢）"
  docker compose -f docker-compose.yml -f docker-compose.build.yml build
  docker compose -f docker-compose.yml -f docker-compose.build.yml up -d
fi

say "6/6 等待健康检查"
for i in $(seq 1 60); do
  STATE=$(docker compose ps --format '{{.Health}}' app-server 2>/dev/null | head -1)
  if [ "$STATE" = "healthy" ]; then
    ok "healthy"
    break
  fi
  if [ "$i" -eq 60 ]; then
    warn "60 秒内未就绪，输出日志："
    docker compose logs --tail 40 app-server
    exit 1
  fi
  sleep 1
done

# 导入存量数据库
if [ -n "$IMPORT_DB" ]; then
  say "导入数据：$IMPORT_DB"
  [ -f "$IMPORT_DB" ] || { echo "文件不存在: $IMPORT_DB"; exit 1; }
  docker compose stop app-server
  docker compose cp "$IMPORT_DB" app-server:/data/workbench/.workbench/workbench.sqlite
  # WAL/shm 属于旧库，必须一起清掉，否则会与导入的主库不匹配。
  docker compose run --rm --entrypoint sh app-server -c \
    'rm -f /data/workbench/.workbench/workbench.sqlite-wal /data/workbench/.workbench/workbench.sqlite-shm'
  docker compose start app-server
  ok "已导入，服务重启中（旧库的 WAL 已清除）"
fi

say "完成"
cat <<EOF

  地址     http://127.0.0.1:$PORT
  健康     curl -s -H 'Host: 127.0.0.1:$PORT' http://127.0.0.1:$PORT/api/health
  日志     docker compose logs -f app-server
  数据卷   $(docker compose config --volumes 2>/dev/null | head -1 || echo workbench-data)

  首次访问要创建账号。已有账号的库导入后直接登录。
  如果这是第一次接入助手，中心密钥对是新的，需要在本机重新配对：
      cwm-assistant pair

EOF
