#!/usr/bin/env bash
# 需求切片启动器：requirements-<slug>/ + .code-workspace
# Usage:
#   req-workspace.sh --name <slug> --repo <SPEC> [--repo <SPEC> ...]
#   req-workspace.sh init|list|open <slug>
#   [--parent DIR] [--base REF] [--branch BRANCH] [--no-open]
set -euo pipefail

SLUG=""
PARENT="${HOME}/Documents/bgkj/requirements"
BASE_REF="origin/production"
BRANCH=""
NO_OPEN=0
REPOS=()
COMMAND="create"

usage() {
  cat <<'EOF' >&2
用法:
  req-workspace.sh --name <slug> --repo <SPEC> [--repo <SPEC> ...]
  req-workspace.sh init
  req-workspace.sh list
  req-workspace.sh open <slug>
  [--parent DIR] [--base REF] [--branch BRANCH] [--no-open]

SPEC: [worktree:|ref:]SOURCE[=ALIAS][:SUBPATH][@BRANCH]
每个仓可带 @分支：已有则 checkout 或打开 worktree，没有才创建。
EOF
}

cmd_init() {
  mkdir -p "$PARENT"
  local catalog="${PARENT}/repos.yaml"
  if [[ -e "$catalog" ]]; then
    echo "已存在: ${catalog}"
    echo "PATH=${PARENT}"
    return 0
  fi
  cat >"$catalog" <<EOF
parent: "${PARENT}"
base: ${BASE_REF}
repos: {}
EOF
  echo "已写入 ${catalog}"
  echo "PATH=${PARENT}"
}

cmd_list() {
  mkdir -p "$PARENT"
  echo "| SLUG | FOLDERS | WORKSPACE |"
  echo "| --- | --- | --- |"
  local dir slug ws count
  shopt -s nullglob
  for dir in "${PARENT}"/requirements-*; do
    [[ -d "$dir" ]] || continue
    slug="${dir##*/requirements-}"
    ws="${dir}/requirements-${slug}.code-workspace"
    count=0
    if [[ -f "$ws" ]]; then
      count="$(grep -c '"path"' "$ws" || true)"
    fi
    echo "| ${slug} | ${count} | ${ws} |"
  done
  shopt -u nullglob
  echo "PATH=${PARENT}"
}

cmd_open() {
  if [[ -z "$SLUG" ]]; then
    echo "错误: open 需要 slug，例如: req-workspace.sh open kafka-canary-v1" >&2
    exit 1
  fi
  local req_dir ws
  req_dir="${PARENT}/requirements-${SLUG}"
  ws="${req_dir}/requirements-${SLUG}.code-workspace"
  if [[ ! -f "$ws" ]]; then
    echo "错误: 切片不存在: ${ws}" >&2
    echo "请先创建，或检查 --parent / slug。" >&2
    exit 1
  fi
  echo "workspace=${ws}"
  echo "PATH=${req_dir}"
  echo "WORKSPACE=${ws}"
  OPENED=0
  if [[ "$NO_OPEN" -eq 1 ]]; then
    echo "跳过打开 Cursor（--no-open）"
  elif command -v cursor >/dev/null 2>&1; then
    cursor "$ws"
    OPENED=1
  else
    echo "警告: 未找到 cursor CLI，workspace 已存在: ${ws}" >&2
  fi
  echo "OPENED=${OPENED}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    init|list|open)
      COMMAND="$1"
      shift
      ;;
    --name) SLUG="${2:-}"; shift 2 ;;
    --parent) PARENT="${2:-}"; shift 2 ;;
    --base) BASE_REF="${2:-}"; shift 2 ;;
    --branch) BRANCH="${2:-}"; shift 2 ;;
    --repo) REPOS+=("${2:-}"); shift 2 ;;
    --no-open) NO_OPEN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *)
      if [[ "$COMMAND" == "open" && -z "$SLUG" ]]; then
        SLUG="$1"
        shift
      else
        echo "未知参数: $1" >&2
        usage
        exit 1
      fi
      ;;
  esac
done

PARENT="${PARENT/#\~/$HOME}"

case "$COMMAND" in
  init) cmd_init; exit 0 ;;
  list) cmd_list; exit 0 ;;
  open) cmd_open; exit 0 ;;
esac

if [[ -z "$SLUG" ]]; then
  echo "错误: 缺少 --name <slug>" >&2
  usage
  exit 1
fi
if [[ ! "$SLUG" =~ ^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$ ]]; then
  echo "错误: slug 仅允许小写字母/数字/._- ，且不能以分隔符开头或结尾: ${SLUG}" >&2
  exit 1
fi
if [[ ${#REPOS[@]} -eq 0 ]]; then
  echo "错误: 至少需要一个 --repo" >&2
  usage
  exit 1
fi

# 全局 --branch 可选；未指定时每个仓用 SPEC 里的 @branch，再否则保持当前检出

REQ_DIR="${PARENT}/requirements-${SLUG}"
WS_FILE="${REQ_DIR}/requirements-${SLUG}.code-workspace"
mkdir -p "$REQ_DIR"

# folders_json_parts collected as lines: {"name":"...","path":"..."}
FOLDER_JSON_PARTS=()
REPORT_LINES=()

resolve_main_root() {
  local src="$1"
  local common
  # Prefer absolute path (Git ≥ 2.31); fallback resolve relative to src.
  if common="$(git -C "$src" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)"; then
    :
  else
    common="$(git -C "$src" rev-parse --git-common-dir)"
    if [[ "$common" != /* ]]; then
      common="$(cd "$src" && cd "$common" && pwd)"
    fi
  fi
  # common-dir is the main object store (.git or .git/worktrees/.. → still *.git file/dir)
  if [[ "$(basename "$common")" == ".git" ]]; then
    (cd "$common/.." && pwd)
  elif [[ "$common" == *.git ]]; then
    (cd "$common/.." && pwd)
  else
    git -C "$src" rev-parse --show-toplevel
  fi
}

detect_base_ref() {
  local main_root="$1"
  local preferred="$2"
  git -C "$main_root" fetch origin --prune >/dev/null 2>&1 || true
  local candidate
  for candidate in "$preferred" refs/remotes/origin/HEAD origin/production origin/main origin/master origin/develop; do
    [[ -n "$candidate" ]] || continue
    if git -C "$main_root" rev-parse --verify --quiet "${candidate}^{commit}" >/dev/null 2>&1; then
      if [[ "$candidate" == "refs/remotes/origin/HEAD" ]]; then
        git -C "$main_root" symbolic-ref -q refs/remotes/origin/HEAD
        return
      fi
      printf '%s\n' "$candidate"
      return
    fi
  done
  git -C "$main_root" rev-parse --abbrev-ref HEAD
}

canonical_checkout_path() {
  local raw="$1"
  local top
  if git -C "$raw" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    git -C "$raw" rev-parse --show-toplevel
    return 0
  fi
  if git --git-dir="$raw" rev-parse --is-inside-git-dir >/dev/null 2>&1; then
    top="$(git --git-dir="$raw" rev-parse --show-toplevel 2>/dev/null || true)"
    if [[ -n "$top" && -d "$top" ]]; then
      printf '%s\n' "$top"
      return 0
    fi
  fi
  return 1
}

find_worktree_for_branch() {
  local main_root="$1"
  local branch="$2"
  local want="refs/heads/${branch}"
  local wt_path="" line resolved
  while IFS= read -r line; do
    if [[ "$line" == worktree\ * ]]; then
      wt_path="${line#worktree }"
    elif [[ "$line" == branch\ "${want}" ]]; then
      resolved="$(canonical_checkout_path "$wt_path" || true)"
      if [[ -n "$resolved" ]]; then
        printf '%s\n' "$resolved"
        return 0
      fi
    elif [[ -z "$line" ]]; then
      wt_path=""
    fi
  done < <(git -C "$main_root" worktree list --porcelain)
  return 1
}

branch_exists() {
  local main_root="$1"
  local branch="$2"
  git -C "$main_root" show-ref --verify --quiet "refs/heads/${branch}" \
    || git -C "$main_root" show-ref --verify --quiet "refs/remotes/origin/${branch}"
}

checkout_existing_branch() {
  local src="$1"
  local branch="$2"
  local main_root="$3"
  if [[ -n "$(git -C "$src" status --porcelain)" ]]; then
    echo "错误: ${src} 有未提交改动，无法 checkout ${branch}。请先提交/贮藏，或改用已打开的 worktree。" >&2
    return 1
  fi
  if git -C "$main_root" show-ref --verify --quiet "refs/heads/${branch}"; then
    git -C "$src" checkout "$branch"
  elif git -C "$main_root" show-ref --verify --quiet "refs/remotes/origin/${branch}"; then
    git -C "$src" checkout -B "$branch" --track "origin/${branch}"
  else
    return 1
  fi
}

add_new_branch_worktree() {
  local main_root="$1"
  local dest="$2"
  local branch="$3"
  local base="$4"
  git -C "$main_root" worktree add -b "$branch" "$dest" "$base"
}

json_escape() {
  # minimal JSON string escape
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '%s' "$s"
}

parse_spec() {
  # sets: MODE SOURCE ALIAS SUBPATH REPO_BRANCH
  local raw="$1"
  MODE="worktree"
  SOURCE=""
  ALIAS=""
  SUBPATH=""
  REPO_BRANCH=""

  if [[ "$raw" == worktree:* ]]; then
    MODE="worktree"
    raw="${raw#worktree:}"
  elif [[ "$raw" == ref:* ]]; then
    MODE="ref"
    raw="${raw#ref:}"
  fi

  if [[ "$raw" == *@* ]]; then
    REPO_BRANCH="${raw##*@}"
    raw="${raw%@*}"
  fi

  # split SUBPATH from the rightmost : that looks like a path segment after alias/source
  # Format: SOURCE[=ALIAS][:SUBPATH]
  # SOURCE may be absolute path containing no '=', ALIAS no ':'
  local left sub
  if [[ "$raw" == *:* && "$raw" != /*:* ]]; then
    # has colon; could be SOURCE:sub or SOURCE=alias:sub
    # If starts with / and has = then alias:sub; if starts with / and no =,
    # colon might be wrong on Windows — we assume Unix paths.
    :
  fi

  if [[ "$raw" == *=* ]]; then
    SOURCE="${raw%%=*}"
    left="${raw#*=}"
  else
    SOURCE="$raw"
    left=""
  fi

  if [[ -n "$left" ]]; then
    if [[ "$left" == *:* ]]; then
      ALIAS="${left%%:*}"
      SUBPATH="${left#*:}"
    else
      ALIAS="$left"
      SUBPATH=""
    fi
  else
    # SOURCE only, optional :SUBPATH without alias — support SOURCE:subpath
    if [[ "$SOURCE" == *:* ]]; then
      # Absolute unix path won't contain colon; if it does after drive (skip).
      # Pattern /path:subpath
      local maybe_src="${SOURCE%%:*}"
      local maybe_sub="${SOURCE#*:}"
      if [[ -e "$maybe_src" || -d "$maybe_src" ]]; then
        SOURCE="$maybe_src"
        SUBPATH="$maybe_sub"
      fi
    fi
  fi

  SOURCE="${SOURCE/#\~/$HOME}"
  if [[ -z "$SOURCE" || ! -e "$SOURCE" ]]; then
    echo "错误: SOURCE 不存在: ${SOURCE:-<empty>} (spec=$1)" >&2
    exit 1
  fi
  SOURCE="$(cd "$SOURCE" && pwd)"

  if [[ -z "$ALIAS" ]]; then
    if [[ "$MODE" == "ref" ]]; then
      ALIAS="$(basename "$SOURCE")"
    else
      if git -C "$SOURCE" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        ALIAS="$(basename "$(resolve_main_root "$SOURCE")")"
      else
        ALIAS="$(basename "$SOURCE")"
      fi
    fi
  fi

  if [[ ! "$ALIAS" =~ ^[A-Za-z0-9._-]+$ ]]; then
    echo "错误: ALIAS 非法: ${ALIAS}" >&2
    exit 1
  fi
}

process_repo() {
  local spec="$1"
  parse_spec "$spec"

  local folder_path branch_now mode_note dest use_root want_branch
  dest="${REQ_DIR}/${ALIAS}"
  want_branch="${REPO_BRANCH:-$BRANCH}"

  emit_folder() {
    local root="$1"
    local resolved
    resolved="$(canonical_checkout_path "$root" || true)"
    if [[ -n "$resolved" ]]; then
      root="$resolved"
    fi
    mode_note="$2"
    branch_now="$3"
    if [[ -n "$SUBPATH" ]]; then
      if [[ ! -e "${root}/${SUBPATH}" ]]; then
        echo "错误: SUBPATH 不存在: ${root}/${SUBPATH}" >&2
        exit 1
      fi
      if [[ "$root" == "$dest" ]]; then
        folder_path="${ALIAS}/${SUBPATH}"
      else
        folder_path="${root}/${SUBPATH}"
      fi
    else
      if [[ "$root" == "$dest" ]]; then
        folder_path="$ALIAS"
      else
        folder_path="$root"
      fi
    fi
    FOLDER_JSON_PARTS+=("{\"name\": \"$(json_escape "$ALIAS")\", \"path\": \"$(json_escape "$folder_path")\"}")
    REPORT_LINES+=("| ${ALIAS} | ${folder_path} | ${branch_now} | ${mode_note} |")
  }

  if [[ "$MODE" == "ref" ]]; then
    branch_now="$(git -C "$SOURCE" rev-parse --abbrev-ref HEAD 2>/dev/null || echo '-')"
    emit_folder "$SOURCE" "ref" "$branch_now"
    return
  fi

  if ! git -C "$SOURCE" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    echo "错误: 要求 SOURCE 为 git 仓: ${SOURCE}" >&2
    exit 1
  fi

  local main_root existing
  main_root="$(resolve_main_root "$SOURCE")"
  git -C "$main_root" fetch origin --prune >/dev/null 2>&1 || true

  if [[ -z "$want_branch" ]]; then
    branch_now="$(git -C "$SOURCE" rev-parse --abbrev-ref HEAD)"
    emit_folder "$SOURCE" "current" "$branch_now"
    return
  fi

  branch_now="$(git -C "$SOURCE" rev-parse --abbrev-ref HEAD)"
  if [[ "$branch_now" == "$want_branch" ]]; then
    emit_folder "$SOURCE" "current" "$want_branch"
    return
  fi

  existing="$(find_worktree_for_branch "$main_root" "$want_branch" || true)"
  if [[ -n "$existing" ]]; then
    echo "复用已有 worktree: ${existing} (${want_branch})"
    emit_folder "$existing" "open-worktree" "$want_branch"
    return
  fi

  if branch_exists "$main_root" "$want_branch"; then
    if ! checkout_existing_branch "$SOURCE" "$want_branch" "$main_root"; then
      echo "错误: ${ALIAS} 分支 ${want_branch} 已存在，但无法 checkout。" >&2
      exit 2
    fi
    echo "已 checkout ${ALIAS} -> ${want_branch}"
    emit_folder "$SOURCE" "checkout" "$want_branch"
    return
  fi

  if [[ -e "$dest" ]]; then
    if git -C "$dest" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
      branch_now="$(git -C "$dest" rev-parse --abbrev-ref HEAD)"
      echo "复用切片目录内 worktree: ${dest} (${branch_now})"
      emit_folder "$dest" "reuse-dest" "$branch_now"
      return
    fi
    echo "错误: 路径已存在但不是 git worktree: ${dest}" >&2
    exit 1
  fi

  local base_ref
  base_ref="$(detect_base_ref "$main_root" "$BASE_REF")"
  echo "创建 worktree ${ALIAS}: ${want_branch} <- ${base_ref}"
  if ! add_new_branch_worktree "$main_root" "$dest" "$want_branch" "$base_ref"; then
    echo "错误: 创建 worktree 失败: ${ALIAS} ${want_branch} (base=${base_ref})" >&2
    exit 2
  fi
  emit_folder "$dest" "create-worktree" "$want_branch"
}

for spec in "${REPOS[@]}"; do
  process_repo "$spec"
done

# write workspace file
{
  printf '{\n  "folders": [\n'
  _first=1
  for _part in "${FOLDER_JSON_PARTS[@]}"; do
    if [[ "$_first" -eq 0 ]]; then
      printf ',\n'
    fi
    printf '    %s' "$_part"
    _first=0
  done
  printf '\n  ],\n'
  cat <<'EOF'
  "settings": {
    "files.exclude": {
      "**/target": true,
      "**/node_modules": true,
      "**/.git/objects": true
    }
  }
}
EOF
} >"$WS_FILE"

echo "slug=${SLUG}"
echo "req_dir=${REQ_DIR}"
echo "branch=${BRANCH}"
echo "base=${BASE_REF}"
echo "workspace=${WS_FILE}"
echo "repos:"
echo "| ALIAS | PATH | BRANCH | MODE |"
echo "| --- | --- | --- | --- |"
for line in "${REPORT_LINES[@]}"; do
  echo "$line"
done

OPENED=0
if [[ "$NO_OPEN" -eq 1 ]]; then
  echo "跳过打开 Cursor（--no-open）"
else
  if command -v cursor >/dev/null 2>&1; then
    cursor "$WS_FILE"
    OPENED=1
  else
    echo "警告: 未找到 cursor CLI，workspace 已生成: ${WS_FILE}" >&2
  fi
fi

echo "OPENED=${OPENED}"
echo "PATH=${REQ_DIR}"
echo "WORKSPACE=${WS_FILE}"
