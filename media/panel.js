const vscode = acquireVsCodeApi();

const state = {
  parent: "",
  repos: [],
  slices: [],
  selected: [],
  branches: {},
  slug: "",
  desc: "",
  reposExpanded: true,
  panelTab: "create",
  sliceQuery: "",
  launching: false,
  error: "",
  info: "",
};

let repoListScroll = 0;

function isValidWorkspaceName(raw) {
  return /^[A-Za-z0-9_-]+$/.test(String(raw || ""));
}

function activeTab() {
  return state.panelTab === "existing" ? "existing" : "create";
}

function persist() {
  vscode.setState({
    slug: state.slug,
    desc: state.desc,
    selected: state.selected,
    branches: state.branches,
    reposExpanded: state.reposExpanded !== false,
    panelTab: activeTab(),
    sliceQuery: String(state.sliceQuery || ""),
  });
}

function rememberRepoScroll() {
  const scroller = document.getElementById("repoScroll");
  if (scroller) repoListScroll = scroller.scrollTop;
}

function restoreRepoScroll() {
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

function filterSlices(slices, query) {
  const q = String(query || "")
    .trim()
    .toLowerCase();
  if (!q) return slices || [];
  return (slices || []).filter((s) => {
    const name = String(s.slug || "").toLowerCase();
    const desc = String(s.description || "").toLowerCase();
    return name.includes(q) || desc.includes(q);
  });
}

function render() {
  const root = document.getElementById("app");
  fillDefaultBranches();
  const selected = new Set(state.selected.filter((a) => state.repos.some((r) => r.alias === a)));
  const slug = String(state.slug || "");
  const nameValid = isValidWorkspaceName(slug);
  const isUpdate = nameValid && state.slices.some((s) => s.slug === slug);
  const launchLabel = state.launching
    ? isUpdate
      ? "Updating…"
      : "Launching…"
    : isUpdate
      ? "Update Workspace"
      : "Launch Workspace";
  const canLaunch = nameValid && selected.size > 0 && !state.launching;
  const tab = activeTab();
  const existingCount = state.slices.length;

  const banners = [];
  if (state.error) banners.push(`<div class="banner error">${esc(state.error)}</div>`);
  if (state.info) banners.push(`<div class="banner info">${esc(state.info)}</div>`);

  let repoBlock;
  if (state.repos.length === 0) {
    repoBlock = `<div class="empty">No repositories yet.<br/>Add a local folder or clone a remote URL.</div>`;
  } else {
    const listHtml = `<div class="row-list">${state.repos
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
    repoBlock = `<div class="list-scroll list-scroll-repos" id="repoScroll">${listHtml}</div>`;
  }

  let sliceBlock;
  const visibleSlices = filterSlices(state.slices, state.sliceQuery);
  if (state.slices.length === 0) {
    sliceBlock = `<div class="list-scroll list-scroll-fill" id="sliceScroll"><div class="empty">No workspaces yet. They show up here after you launch one.</div></div>`;
  } else if (visibleSlices.length === 0) {
    sliceBlock = `<div class="list-scroll list-scroll-fill" id="sliceScroll"><div class="empty">No workspaces match “${esc(String(state.sliceQuery || "").trim())}”.</div></div>`;
  } else {
    sliceBlock = `<div class="list-scroll list-scroll-fill" id="sliceScroll"><div class="row-list">${visibleSlices
      .map(
        (s) => `<div class="slice">
        <span></span>
        <span class="slice-body">
          <span class="alias">${esc(s.slug)}</span>
          ${s.description ? `<span class="path" title="${esc(s.description)}">${esc(s.description)}</span>` : ""}
          <span class="path">${s.folderCount} repo${s.folderCount === 1 ? "" : "s"}</span>
        </span>
        <span class="slice-actions">
          <button type="button" class="ghost" data-load="${esc(s.slug)}">Update Repos</button>
          ${
            s.active
              ? `<button type="button" class="ghost current" disabled title="Open in this window">Current</button>`
              : `<button type="button" class="ghost" data-open="${esc(s.slug)}">Open</button>`
          }
        </span>
      </div>`
      )
      .join("")}</div></div>`;
  }

  const createPane = `
      <section class="section">
        <div class="section-head">
          <button type="button" class="section-toggle" id="toggleRepos" aria-expanded="${state.reposExpanded !== false ? "true" : "false"}">
            <span class="chevron" aria-hidden="true">${state.reposExpanded !== false ? "▾" : "▸"}</span>
            <h2>Repositories</h2>
          </button>
          <div class="head-actions">
            <button type="button" class="ghost" id="addLocal">Add Local</button>
            <button type="button" class="ghost" id="addRemote">Add Remote</button>
          </div>
        </div>
        ${state.reposExpanded !== false ? repoBlock : ""}
        <div class="hint">Selected ${selected.size}</div>
      </section>
      <section class="section">
        <div class="section-head"><h2>New Code Workspace</h2></div>
        <label class="field form-row">
          <span>Name</span>
          <input type="text" id="slug" value="${esc(state.slug)}" placeholder="e.g. kafka-canary-v1" ${state.launching ? "disabled" : ""}/>
        </label>
        <label class="field form-row">
          <span>Desc</span>
          <input type="text" id="desc" value="${esc(state.desc)}" placeholder="optional description" ${state.launching ? "disabled" : ""}/>
        </label>
        <div class="hint">Name: letters, digits, _ and - only. No spaces.</div>
        <div class="actions">
          <button type="button" class="primary" id="launch" ${canLaunch ? "" : "disabled"}>
            ${launchLabel}
          </button>
        </div>
      </section>`;

  const existingPane = `
      <section class="section section-fill">
        <label class="field search-field">
          <input type="search" id="sliceQuery" value="${esc(state.sliceQuery)}" placeholder="Search Name or Desc" ${state.launching ? "disabled" : ""}/>
        </label>
        ${sliceBlock}
      </section>`;

  root.innerHTML = `
    <div class="wrap">
      ${banners.join("")}
      <div class="tabs" role="tablist">
        <button type="button" class="tab ${tab === "create" ? "on" : ""}" data-tab="create" role="tab" aria-selected="${tab === "create"}">Create</button>
        <button type="button" class="tab ${tab === "existing" ? "on" : ""}" data-tab="existing" role="tab" aria-selected="${tab === "existing"}">Existing${existingCount ? ` (${existingCount})` : ""}</button>
      </div>
      <div class="pane ${tab === "existing" ? "pane-fill" : ""}">
      ${tab === "create" ? createPane : existingPane}
      </div>
      <div class="footer">
        <span class="hint">Workspaces folder</span>
        <span class="path">${esc(state.parent)}</span>
        <button type="button" class="linkish" id="pickParent">Change folder</button>
        <button type="button" class="linkish" id="revealParent">Reveal folder</button>
      </div>
    </div>
  `;

  root.querySelectorAll("[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.getAttribute("data-tab") === "existing" ? "existing" : "create";
      if (next === activeTab()) return;
      if (activeTab() === "create") rememberRepoScroll();
      state.panelTab = next;
      persist();
      render();
    });
  });

  document.getElementById("pickParent").addEventListener("click", () => post("pickParent"));
  document.getElementById("revealParent").addEventListener("click", () => post("revealParent"));

  if (tab === "create") {
    const slugInput = document.getElementById("slug");
    const descInput = document.getElementById("desc");
    slugInput.addEventListener("input", () => {
      const cleaned = slugInput.value.replace(/[^A-Za-z0-9_-]/g, "");
      if (cleaned !== slugInput.value) slugInput.value = cleaned;
      state.slug = slugInput.value;
      persist();
      const next = state.slug;
      const valid = isValidWorkspaceName(next);
      const launch = document.getElementById("launch");
      if (launch && !state.launching) {
        launch.disabled = !(valid && selected.size > 0);
        const existing = valid && state.slices.some((s) => s.slug === next);
        launch.textContent = existing ? "Update Workspace" : "Launch Workspace";
      }
    });
    descInput.addEventListener("input", () => {
      state.desc = descInput.value;
      persist();
    });

    document.getElementById("toggleRepos").addEventListener("click", () => {
      state.reposExpanded = state.reposExpanded === false;
      persist();
      rememberRepoScroll();
      render();
    });
    document.getElementById("addLocal").addEventListener("click", () => post("addLocal"));
    document.getElementById("addRemote").addEventListener("click", () => post("addRemote"));
    if (state.reposExpanded !== false) restoreRepoScroll();
    document.getElementById("launch").addEventListener("click", () => {
      const liveSlug = String((slugInput && slugInput.value) || state.slug || "");
      const liveDesc = String((descInput && descInput.value) || state.desc || "");
      post("launch", {
        slug: liveSlug,
        desc: liveDesc,
        repos: [...selected].map((alias) => ({
          alias,
          branch: (state.branches[alias] || "").trim(),
        })),
      });
    });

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
  } else {
    const sliceQueryInput = document.getElementById("sliceQuery");
    if (sliceQueryInput) {
      sliceQueryInput.addEventListener("input", () => {
        state.sliceQuery = sliceQueryInput.value;
        persist();
        render();
        const el = document.getElementById("sliceQuery");
        if (el) {
          el.focus();
          const len = el.value.length;
          el.setSelectionRange(len, len);
        }
      });
    }
    root.querySelectorAll("[data-open]").forEach((btn) => {
      btn.addEventListener("click", () => post("openSlice", { slug: btn.getAttribute("data-open") }));
    });
    root.querySelectorAll("[data-load]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.panelTab = "create";
        persist();
        post("loadSlice", { slug: btn.getAttribute("data-load") });
      });
    });
  }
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
  if (payload.resetForm) {
    state.slug = payload.slug || "";
    state.desc = payload.desc || "";
    state.selected = Array.isArray(payload.selected) ? payload.selected : [];
    state.branches =
      payload.branches && typeof payload.branches === "object" ? Object.assign({}, payload.branches) : {};
    state.focusSlug = !!payload.focusSlug;
    repoListScroll = 0;
  } else {
    if (!("slug" in payload) && !state.slug && prev.slug) state.slug = prev.slug;
    if (!("desc" in payload) && !state.desc && prev.desc) state.desc = prev.desc;
    if (!("sliceQuery" in payload) && prev.sliceQuery && !state.sliceQuery) state.sliceQuery = prev.sliceQuery;
    if (!("selected" in payload) && (!state.selected || state.selected.length === 0) && prev.selected) {
      state.selected = prev.selected;
    }
    state.branches = Object.assign({}, prev.branches || {}, state.branches || {});
  }
  if (payload.focusSlug) state.panelTab = "create";
  if (!("panelTab" in payload) && prev.panelTab && !payload.focusSlug) {
    state.panelTab = prev.panelTab === "existing" ? "existing" : state.panelTab || "create";
  }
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
  state.desc = restored.desc || "";
  state.selected = restored.selected || [];
  state.branches = restored.branches || {};
  if ("reposExpanded" in restored) state.reposExpanded = restored.reposExpanded !== false;
  if (restored.panelTab === "existing") state.panelTab = "existing";
  if (typeof restored.sliceQuery === "string") state.sliceQuery = restored.sliceQuery;
}

post("ready");
