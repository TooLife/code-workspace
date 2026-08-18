const vscode = acquireVsCodeApi();

const state = {
  parent: "",
  repos: [],
  slices: [],
  selected: [],
  branches: {},
  slug: "",
  repoQuery: "",
  launching: false,
  error: "",
  info: "",
};

let repoListScroll = 0;

function sanitizeSlug(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9._-]/g, "")
    .replace(/^[-.]+|[-.]+$/g, "");
}

function persist() {
  vscode.setState({
    slug: state.slug,
    selected: state.selected,
    branches: state.branches,
    repoQuery: state.repoQuery,
  });
}

function repoSearchHay(repo) {
  return [
    repo.alias,
    repo.path,
    repo.subpath,
    repo.branch,
    repo.currentBranch,
    state.branches[repo.alias],
  ]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();
}

function repoMatchesQuery(repo, query) {
  const q = (query || "").trim().toLowerCase();
  if (!q) return true;
  const hay = repoSearchHay(repo);
  return q.split(/\s+/).every((part) => hay.includes(part));
}

function rememberRepoScroll() {
  const scroller = document.getElementById("repoScroll");
  if (scroller) repoListScroll = scroller.scrollTop;
}

let pendingSearchCaret = null;

function restoreRepoSearchUi() {
  const search = document.getElementById("repoSearch");
  if (search && pendingSearchCaret != null) {
    const pos = Math.min(pendingSearchCaret, search.value.length);
    search.focus();
    search.setSelectionRange(pos, pos);
    pendingSearchCaret = null;
  }
  const scroller = document.getElementById("repoScroll");
  if (scroller) scroller.scrollTop = repoListScroll;
}

function post(type, payload) {
  vscode.postMessage(Object.assign({ type }, payload || {}));
}

function fillDefaultBranches() {
  if (!state.branches) state.branches = {};
  for (const repo of state.repos) {
    if (state.branches[repo.alias] === undefined) {
      state.branches[repo.alias] = repo.branch || repo.currentBranch || "";
    }
  }
}

function render() {
  const root = document.getElementById("app");
  fillDefaultBranches();
  const selected = new Set(state.selected.filter((a) => state.repos.some((r) => r.alias === a)));
  const slug = sanitizeSlug(state.slug);
  const isUpdate = state.slices.some((s) => s.slug === slug);
  const launchLabel = state.launching
    ? isUpdate
      ? "Updating…"
      : "Launching…"
    : isUpdate
      ? "Update Workspace"
      : "Launch Workspace";
  const slugHintText = isUpdate
    ? `Will update existing workspace ${slug}`
    : `Will use ${slug || "—"}`;
  const canLaunch = slug.length > 0 && selected.size > 0 && !state.launching;

  const banners = [];
  if (state.error) banners.push(`<div class="banner error">${esc(state.error)}</div>`);
  if (state.info) banners.push(`<div class="banner info">${esc(state.info)}</div>`);

  const visibleRepos = state.repos.filter((repo) => repoMatchesQuery(repo, state.repoQuery));

  let repoBlock;
  if (state.repos.length === 0) {
    repoBlock = `<div class="empty">No repositories yet.<br/>Add a local folder or clone a remote URL.</div>`;
  } else {
    const listHtml =
      visibleRepos.length === 0
        ? `<div class="empty">No repositories match "${esc((state.repoQuery || "").trim())}".</div>`
        : `<div class="row-list">${visibleRepos
            .map((repo) => {
              const checked = selected.has(repo.alias);
              const sub = repo.subpath ? ` / ${repo.subpath}` : "";
              const branchVal = state.branches[repo.alias] || "";
              const placeholder = repo.currentBranch
                ? `current: ${repo.currentBranch}`
                : "empty = keep current branch";
              return `<div class="repo">
          <input type="checkbox" data-alias="${esc(repo.alias)}" ${checked ? "checked" : ""}/>
          <div class="repo-body">
            <span class="alias">${esc(repo.alias)}</span>
            <span class="path" title="${esc(repo.path)}${esc(sub)}">${esc(repo.path)}${esc(sub)}</span>
            <label class="field branch-field">
              <span>Branch</span>
              <input type="text" data-branch-alias="${esc(repo.alias)}" value="${esc(branchVal)}" placeholder="${esc(placeholder)}" ${state.launching ? "disabled" : ""}/>
            </label>
          </div>
          <button type="button" class="icon" data-remove="${esc(repo.alias)}" title="Remove from catalog">×</button>
        </div>`;
            })
            .join("")}</div>`;
    repoBlock = `<label class="field repo-search">
        <span>Search</span>
        <input type="text" id="repoSearch" value="${esc(state.repoQuery || "")}" placeholder="alias, path, or branch" ${state.launching ? "disabled" : ""}/>
      </label>
      <div class="repo-scroll" id="repoScroll">${listHtml}</div>`;
  }

  let sliceBlock;
  if (state.slices.length === 0) {
    sliceBlock = `<div class="empty">No workspaces yet. They show up here after you launch one.</div>`;
  } else {
    sliceBlock = `<div class="row-list">${state.slices
      .map(
        (s) => `<div class="slice">
        <span></span>
        <span class="slice-body">
          <span class="alias">${esc(s.slug)}</span>
          <span class="path">${s.folderCount} repo${s.folderCount === 1 ? "" : "s"}</span>
        </span>
        <span class="slice-actions">
          <button type="button" class="ghost" data-load="${esc(s.slug)}">Update Repos</button>
          <button type="button" class="ghost" data-open="${esc(s.slug)}">Open</button>
        </span>
      </div>`
      )
      .join("")}</div>`;
  }

  root.innerHTML = `
    <div class="wrap">
      ${banners.join("")}
      <section class="section">
        <div class="section-head">
          <h2>Repositories</h2>
          <div class="head-actions">
            <button type="button" class="ghost" id="addLocal">Add Local</button>
            <button type="button" class="ghost" id="addRemote">Add Remote</button>
          </div>
        </div>
        <div class="hint">Load or create.</div>
        ${repoBlock}
        <div class="hint">
          Selected ${selected.size}${
            state.repos.length > 0
              ? ` · showing ${visibleRepos.length}/${state.repos.length}`
              : ""
          }
        </div>
      </section>
      <section class="section">
        <div class="section-head"><h2>This Workspace</h2></div>
        <label class="field">
          <span>Requirement name</span>
          <input type="text" id="slug" value="${esc(state.slug)}" placeholder="e.g. kafka-canary-v1" ${state.launching ? "disabled" : ""}/>
        </label>
        <div class="hint" id="slugHint">${esc(slugHintText)}</div>
        <div class="actions">
          <button type="button" class="primary" id="launch" ${canLaunch ? "" : "disabled"}>
            ${launchLabel}
          </button>
        </div>
      </section>
      <section class="section">
        <div class="section-head"><h2>Existing Workspaces</h2></div>
        <div class="hint">Open leaves folders unchanged. Update Repos loads them so you can check more and update.</div>
        ${sliceBlock}
      </section>
      <div class="footer">
        <span class="hint">Workspaces folder</span>
        <span class="path">${esc(state.parent)}</span>
        <button type="button" class="linkish" id="pickParent">Change folder</button>
        <button type="button" class="linkish" id="revealParent">Show in Finder</button>
      </div>
    </div>
  `;

  const slugInput = document.getElementById("slug");
  slugInput.addEventListener("input", () => {
    state.slug = slugInput.value;
    persist();
    const next = sanitizeSlug(state.slug);
    const hint = document.getElementById("slugHint");
    if (hint) {
      const existing = state.slices.some((s) => s.slug === next);
      hint.textContent = existing ? `Will update existing workspace ${next}` : `Will use ${next || "—"}`;
    }
    const launch = document.getElementById("launch");
    if (launch && !state.launching) {
      launch.disabled = !(next.length > 0 && selected.size > 0);
      const existing = state.slices.some((s) => s.slug === next);
      launch.textContent = existing ? "Update Workspace" : "Launch Workspace";
    }
  });

  document.getElementById("addLocal").addEventListener("click", () => post("addLocal"));
  document.getElementById("addRemote").addEventListener("click", () => post("addRemote"));
  const repoSearch = document.getElementById("repoSearch");
  if (repoSearch) {
    repoSearch.addEventListener("input", () => {
      rememberRepoScroll();
      state.repoQuery = repoSearch.value;
      persist();
      pendingSearchCaret = repoSearch.selectionStart;
      render();
    });
  }
  restoreRepoSearchUi();
  document.getElementById("launch").addEventListener("click", () => {
    post("launch", {
      slug,
      repos: [...selected].map((alias) => ({
        alias,
        branch: (state.branches[alias] || "").trim(),
      })),
    });
  });
  document.getElementById("pickParent").addEventListener("click", () => post("pickParent"));
  document.getElementById("revealParent").addEventListener("click", () => post("revealParent"));

  root.querySelectorAll("input[type=checkbox][data-alias]").forEach((box) => {
    box.addEventListener("change", () => {
      const alias = box.getAttribute("data-alias");
      if (box.checked) selected.add(alias);
      else selected.delete(alias);
      state.selected = [...selected];
      persist();
      rememberRepoScroll();
      render();
    });
  });
  root.querySelectorAll("input[data-branch-alias]").forEach((input) => {
    input.addEventListener("input", () => {
      state.branches[input.getAttribute("data-branch-alias")] = input.value;
      persist();
    });
  });
  root.querySelectorAll("[data-remove]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      post("removeRepo", { alias: btn.getAttribute("data-remove") });
    });
  });
  root.querySelectorAll("[data-open]").forEach((btn) => {
    btn.addEventListener("click", () => post("openSlice", { slug: btn.getAttribute("data-open") }));
  });
  root.querySelectorAll("[data-load]").forEach((btn) => {
    btn.addEventListener("click", () => post("loadSlice", { slug: btn.getAttribute("data-load") }));
  });
}

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

window.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || msg.type !== "state") return;
  const prev = vscode.getState() || {};
  const payload = msg.payload || {};
  Object.assign(state, payload);
  if (!("slug" in payload) && !state.slug && prev.slug) state.slug = prev.slug;
  if (!("selected" in payload) && (!state.selected || state.selected.length === 0) && prev.selected) {
    state.selected = prev.selected;
  }
  if (!("repoQuery" in payload) && !state.repoQuery && prev.repoQuery) state.repoQuery = prev.repoQuery;
  state.branches = Object.assign({}, prev.branches || {}, state.branches || {});
  fillDefaultBranches();
  persist();
  render();
  if (payload.focusSlug) {
    const el = document.getElementById("slug");
    if (el) el.scrollIntoView({ block: "center" });
  }
});

const restored = vscode.getState();
if (restored) {
  state.slug = restored.slug || "";
  state.selected = restored.selected || [];
  state.branches = restored.branches || {};
  state.repoQuery = restored.repoQuery || "";
}

post("ready");
