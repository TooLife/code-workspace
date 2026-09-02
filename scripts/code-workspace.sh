#!/usr/bin/env bash
# Code Workspace Manager launcher: cw-<slug>/ + .code-workspace
# Usage:
#   code-workspace.sh --name <slug> --repo <SPEC> [--repo <SPEC> ...]
#   code-workspace.sh init|list|open <slug>
#   [--parent DIR] [--base REF] [--branch BRANCH] [--desc TEXT] [--no-open]
set -euo pipefail

SLUG=""
DESC=""
PARENT="${HOME}/Documents/code-workspace"
BASE_REF="origin/production"
BRANCH=""
NO_OPEN=0
REPOS=()
COMMAND="create"

usage() {
  cat <<'EOF' >&2
用法:
  code-workspace.sh --name <slug> --repo <SPEC> [--repo <SPEC> ...]
  code-workspace.sh init
  code-workspace.sh list
  code-workspace.sh open <slug>
  [--parent DIR] [--base REF] [--branch BRANCH] [--desc TEXT] [--no-open]

SPEC: [worktree:|checkout:|ref:]SOURCE[=ALIAS][:SUBPATH][@BRANCH[%FROM]]
worktree（默认）创建 linked worktree；checkout 在需求目录内独立 clone。
每个仓可带 @分支：已有则检出，没有才从 FROM（默认全局 --base）创建。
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

resolve_workspace_dir() {
  local slug="$1"
  if [[ -d "${PARENT}/cw-${slug}" ]]; then
    printf '%s\n' "${PARENT}/cw-${slug}"
  elif [[ -d "${PARENT}/requirements-${slug}" ]]; then
    printf '%s\n' "${PARENT}/requirements-${slug}"
  else
    printf '%s\n' "${PARENT}/cw-${slug}"
  fi
}

cmd_list() {
  mkdir -p "$PARENT"
  echo "| SLUG | FOLDERS | WORKSPACE |"
  echo "| --- | --- | --- |"
  local dir slug ws count listed base
  listed=" "
  shopt -s nullglob
  for dir in "${PARENT}"/cw-* "${PARENT}"/requirements-*; do
    [[ -d "$dir" ]] || continue
    base="$(basename "$dir")"
    if [[ "$base" == cw-* ]]; then
      slug="${base#cw-}"
    elif [[ "$base" == requirements-* ]]; then
      slug="${base#requirements-}"
    else
      continue
    fi
    [[ "$listed" == *" ${slug} "* ]] && continue
    ws="${dir}/${base}.code-workspace"
    [[ -f "$ws" ]] || continue
    listed="${listed}${slug} "
    count="$(grep -c '"path"' "$ws" || true)"
    echo "| ${slug} | ${count} | ${ws} |"
  done
  shopt -u nullglob
  echo "PATH=${PARENT}"
}

cmd_open() {
  if [[ -z "$SLUG" ]]; then
    echo "错误: open 需要 slug，例如: code-workspace.sh open kafka-canary-v1" >&2
    exit 1
  fi
  local req_dir ws
  req_dir="$(resolve_workspace_dir "$SLUG")"
  ws="${req_dir}/$(basename "$req_dir").code-workspace"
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
    --desc) DESC="${2:-}"; shift 2 ;;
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
if [[ ! "$SLUG" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
  echo "错误: workspace name 仅允许字母、数字、_、-、. ，不允许空格: ${SLUG}" >&2
  exit 1
fi
if [[ ${#REPOS[@]} -eq 0 ]]; then
  echo "错误: 至少需要一个 --repo" >&2
  usage
  exit 1
fi

# 全局 --branch 可选；未指定时每个仓用 SPEC 里的 @branch，再否则保持当前检出

REQ_DIR="$(resolve_workspace_dir "$SLUG")"
WS_FILE="${REQ_DIR}/$(basename "$REQ_DIR").code-workspace"
mkdir -p "$REQ_DIR"

# folders_json_parts collected as lines: {"name":"...","path":"..."}
FOLDER_JSON_PARTS=()
REPO_JSON_PARTS=()
REPORT_LINES=()

git_common_abs() {
  local src="$1" common
  if common="$(git -C "$src" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)"; then
    printf '%s\n' "$common"
    return 0
  fi
  common="$(git -C "$src" rev-parse --git-common-dir 2>/dev/null)" || return 1
  if [[ "$common" != /* ]]; then
    common="$(cd "$src" && cd "$common" && pwd)" || return 1
  fi
  printf '%s\n' "$common"
}

resolve_main_root() {
  local src="$1"
  local common
  common="$(git_common_abs "$src")"
  # common-dir is the main object store (.git or .git/worktrees/.. → still *.git file/dir)
  if [[ "$(basename "$common")" == ".git" ]]; then
    (cd "$common/.." && pwd)
  elif [[ "$common" == *.git ]]; then
    (cd "$common/.." && pwd)
  else
    git -C "$src" rev-parse --show-toplevel
  fi
}

is_linked_worktree_of() {
  local dest="$1" main_root="$2" dc mc
  dc="$(git_common_abs "$dest")" || return 1
  mc="$(git_common_abs "$main_root")" || return 1
  [[ "$dc" == "$mc" ]]
}

detect_base_ref() {
  local main_root="$1"
  local preferred="$2"
  git -C "$main_root" fetch origin --prune >/dev/null 2>&1 || true
  local candidate
  local candidates=()
  if [[ -n "$preferred" ]]; then
    candidates+=("$preferred")
    if [[ "$preferred" != origin/* && "$preferred" != refs/* ]]; then
      candidates+=("origin/${preferred}" "refs/heads/${preferred}")
    fi
  fi
  candidates+=(refs/remotes/origin/HEAD origin/production origin/main origin/master origin/develop)
  for candidate in "${candidates[@]}"; do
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

add_worktree_for_branch() {
  local main_root="$1"
  local dest="$2"
  local branch="$3"
  local occupied=""

  if git -C "$main_root" show-ref --verify --quiet "refs/heads/${branch}"; then
    if git -C "$main_root" worktree add "$dest" "$branch" >/dev/null 2>&1; then
      return 0
    fi
  fi
  if git -C "$main_root" show-ref --verify --quiet "refs/remotes/origin/${branch}"; then
    if git -C "$main_root" worktree add -b "$branch" "$dest" "origin/${branch}" >/dev/null 2>&1; then
      return 0
    fi
  fi

  occupied="$(find_worktree_for_branch "$main_root" "$branch" || true)"
  if [[ -n "$occupied" ]]; then
    echo "错误: 分支 ${branch} 已在其他 worktree 检出: ${occupied}" >&2
    echo "请先在该目录切换走该分支，或换一个未被占用的 Branch 后再 Launch。" >&2
  else
    echo "错误: 无法为 ${ALIAS:-repo} 创建 worktree ${branch}" >&2
  fi
  return 1
}

checkout_dest_branch() {
  local dest="$1"
  local branch="$2"
  local main_root="$3"
  local current
  current="$(git -C "$dest" rev-parse --abbrev-ref HEAD)"
  if [[ "$current" == "$branch" ]]; then
    return 0
  fi
  if git -C "$dest" checkout "$branch"; then
    return 0
  fi
  if git -C "$main_root" show-ref --verify --quiet "refs/remotes/origin/${branch}"; then
    if git -C "$dest" checkout -B "$branch" "origin/${branch}"; then
      return 0
    fi
  fi
  echo "错误: 无法在 ${dest} 切换到 ${branch}（该分支可能已在其他 worktree 检出）" >&2
  return 1
}

clone_independent_repo() {
  local main_root="$1" dest="$2"
  git clone --local --quiet "$main_root" "$dest" 2>/dev/null && return 0
  git clone --quiet "$main_root" "$dest"
}

checkout_clone_branch() {
  local dest="$1" branch="$2" preferred="$3" current base
  [[ -z "$branch" ]] && return 0
  current="$(git -C "$dest" rev-parse --abbrev-ref HEAD)"
  [[ "$current" == "$branch" ]] && return 0
  git -C "$dest" checkout "$branch" >/dev/null 2>&1 && return 0
  git -C "$dest" fetch origin --prune >/dev/null 2>&1 || true
  if git -C "$dest" show-ref --verify --quiet "refs/remotes/origin/${branch}"; then
    git -C "$dest" checkout -B "$branch" --track "origin/${branch}" >/dev/null 2>&1 && return 0
  fi
  if git -C "$dest" show-ref --verify --quiet "refs/heads/${branch}"; then
    git -C "$dest" checkout "$branch" && return 0
  fi
  base="$(detect_base_ref "$dest" "$preferred")"
  git -C "$dest" checkout -b "$branch" "$base"
}

resolve_want_branch() {
  local source="$1" mode="$2" want
  if [[ "$mode" == "checkout" ]]; then
    want="${REPO_BRANCH:-$REPO_FROM}"
  else
    want="${REPO_BRANCH:-$BRANCH}"
  fi
  if [[ -z "$want" ]]; then
    want="$(git -C "$source" rev-parse --abbrev-ref HEAD)"
    if [[ "$want" == "HEAD" ]]; then
      want=""
    fi
  fi
  printf '%s\n' "$want"
}

prepare_checkout_dest() {
  local dest="$1" main_root="$2" want_branch="$3" preferred_base="$4"
  if [[ -e "$dest" ]]; then
    if ! git -C "$dest" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
      echo "错误: 路径已存在但不是 git 仓: ${dest}" >&2
      exit 1
    fi
    if is_linked_worktree_of "$dest" "$main_root"; then
      echo "错误: 路径已是源仓的 linked worktree，Checkout 模式请先删除该目录: ${dest}" >&2
      exit 1
    fi
    echo "复用独立 clone: ${dest}"
    checkout_clone_branch "$dest" "$want_branch" "$preferred_base"
    return 0
  fi
  echo "克隆独立目录 ${ALIAS} <- ${main_root}"
  if ! clone_independent_repo "$main_root" "$dest"; then
    echo "错误: 无法 clone 到 ${dest}" >&2
    exit 2
  fi
  checkout_clone_branch "$dest" "$want_branch" "$preferred_base"
}

prepare_worktree_dest() {
  local dest="$1" main_root="$2" source="$3" want_branch="$4" preferred_base="$5" base_ref
  if [[ -e "$dest" ]]; then
    if ! git -C "$dest" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
      echo "错误: 路径已存在但不是 git worktree: ${dest}" >&2
      exit 1
    fi
    if ! is_linked_worktree_of "$dest" "$main_root"; then
      echo "错误: 路径已是独立 clone（Checkout），Worktree 模式请先删除该目录: ${dest}" >&2
      exit 1
    fi
    if [[ -n "$want_branch" ]]; then
      if ! checkout_dest_branch "$dest" "$want_branch" "$main_root"; then
        exit 2
      fi
    fi
    echo "复用需求目录 worktree: ${dest} ($(git -C "$dest" rev-parse --abbrev-ref HEAD))"
    return 0
  fi
  if [[ -z "$want_branch" ]]; then
    echo "创建 worktree ${ALIAS} <- HEAD"
    if ! git -C "$main_root" worktree add --detach "$dest" "$(git -C "$source" rev-parse HEAD)"; then
      echo "错误: 无法为 ${ALIAS} 创建 worktree" >&2
      exit 2
    fi
    return 0
  fi
  if branch_exists "$main_root" "$want_branch"; then
    if ! add_worktree_for_branch "$main_root" "$dest" "$want_branch"; then
      exit 2
    fi
    echo "已创建 worktree ${ALIAS} -> $(git -C "$dest" rev-parse --abbrev-ref HEAD)"
    return 0
  fi
  base_ref="$(detect_base_ref "$main_root" "$preferred_base")"
  echo "创建 worktree ${ALIAS}: ${want_branch} <- ${base_ref}"
  if ! add_new_branch_worktree "$main_root" "$dest" "$want_branch" "$base_ref"; then
    echo "错误: 创建 worktree 失败: ${ALIAS} ${want_branch} (base=${base_ref})" >&2
    exit 2
  fi
}

json_escape() {
  # minimal JSON string escape
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/\\r}"
  s="${s//$'\t'/\\t}"
  printf '%s' "$s"
}

parse_spec() {
  # sets: MODE SOURCE ALIAS SUBPATH REPO_BRANCH REPO_FROM
  local raw="$1"
  MODE="worktree"
  SOURCE=""
  ALIAS=""
  SUBPATH=""
  REPO_BRANCH=""
  REPO_FROM=""

  if [[ "$raw" == checkout:* ]]; then
    MODE="checkout"
    raw="${raw#checkout:}"
  elif [[ "$raw" == worktree:* ]]; then
    MODE="worktree"
    raw="${raw#worktree:}"
  elif [[ "$raw" == ref:* ]]; then
    MODE="ref"
    raw="${raw#ref:}"
  fi

  if [[ "$raw" == *@* ]]; then
    REPO_BRANCH="${raw##*@}"
    raw="${raw%@*}"
    if [[ "$REPO_BRANCH" == *%* ]]; then
      REPO_FROM="${REPO_BRANCH##*%}"
      REPO_BRANCH="${REPO_BRANCH%"%${REPO_FROM}"}"
    fi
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

  local folder_path branch_now mode_note dest want_branch preferred_base stored_mode main_root
  dest="${REQ_DIR}/${ALIAS}"
  preferred_base="${REPO_FROM:-$BASE_REF}"
  stored_mode="worktree"
  if [[ "$MODE" == "checkout" ]]; then
    stored_mode="checkout"
  fi

  emit_folder() {
    local root="$1"
    local resolved
    resolved="$(canonical_checkout_path "$root" || true)"
    if [[ -n "$resolved" ]]; then
      root="$resolved"
    fi
    mode_note="$2"
    branch_now="$3"
    if [[ -n "$SUBPATH" && ! -e "${root}/${SUBPATH}" ]]; then
      echo "错误: SUBPATH 不存在: ${root}/${SUBPATH}" >&2
      exit 1
    fi
    local dest_abs="" root_abs
    root_abs="$(cd "$root" && pwd -P)"
    if [[ -d "$dest" ]]; then
      dest_abs="$(cd "$dest" && pwd -P)"
    fi
    if [[ -n "$dest_abs" && "$root_abs" == "$dest_abs" ]]; then
      if [[ -n "$SUBPATH" ]]; then
        folder_path="${ALIAS}/${SUBPATH}"
      else
        folder_path="$ALIAS"
      fi
    else
      if [[ -n "$SUBPATH" ]]; then
        folder_path="${root}/${SUBPATH}"
      else
        folder_path="$root"
      fi
    fi
    FOLDER_JSON_PARTS+=("{\"name\": \"$(json_escape "$ALIAS")\", \"path\": \"$(json_escape "$folder_path")\"}")
    REPO_JSON_PARTS+=("{\"alias\": \"$(json_escape "$ALIAS")\", \"branch\": \"$(json_escape "$branch_now")\", \"from_branch\": \"$(json_escape "$preferred_base")\", \"from_mode\": \"$(json_escape "$stored_mode")\"}")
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

  main_root="$(resolve_main_root "$SOURCE")"
  git -C "$main_root" fetch origin --prune >/dev/null 2>&1 || true
  want_branch="$(resolve_want_branch "$SOURCE" "$MODE")"

  if [[ "$MODE" == "checkout" ]]; then
    prepare_checkout_dest "$dest" "$main_root" "$want_branch" "$preferred_base"
    branch_now="$(git -C "$dest" rev-parse --abbrev-ref HEAD)"
    emit_folder "$dest" "checkout" "$branch_now"
    return
  fi

  prepare_worktree_dest "$dest" "$main_root" "$SOURCE" "$want_branch" "$preferred_base"
  branch_now="$(git -C "$dest" rev-parse --abbrev-ref HEAD)"
  emit_folder "$dest" "worktree" "$branch_now"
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
  printf '  "settings": {\n'
  printf '    "window.title": "%s — ${rootName}",\n' "$(json_escape "$SLUG")"
  printf '    "codeWorkspace.description": "%s",\n' "$(json_escape "$DESC")"
  printf '    "codeWorkspace.repos": [\n'
  _first=1
  for _part in "${REPO_JSON_PARTS[@]}"; do
    if [[ "$_first" -eq 0 ]]; then
      printf ',\n'
    fi
    printf '      %s' "$_part"
    _first=0
  done
  printf '\n    ],\n'
  cat <<'EOF'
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
    cursor -n "$WS_FILE"
    OPENED=1
  else
    echo "警告: 未找到 cursor CLI，workspace 已生成: ${WS_FILE}" >&2
  fi
fi

echo "OPENED=${OPENED}"
echo "PATH=${REQ_DIR}"
echo "WORKSPACE=${WS_FILE}"
