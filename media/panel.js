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
  repoQuery: "",
  editingSlug: "",
  settingsOpen: false,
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
    repoQuery: String(state.repoQuery || ""),
    editingSlug: String(state.editingSlug || ""),
  });
}

function clearCreateForm() {
  state.editingSlug = "";
  state.slug = "";
  state.desc = "";
  state.selected = [];
  state.branches = {};
  state.error = "";
  state.info = "";
  repoListScroll = 0;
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

function filterRepos(repos, branches, query) {
  const q = String(query || "")
    .trim()
    .toLowerCase();
  if (!q) return repos || [];
  const branchMap = branches && typeof branches === "object" ? branches : {};
  return (repos || []).filter((repo) => {
    const alias = String(repo.alias || "").toLowerCase();
    const typed = String(branchMap[repo.alias] || "").toLowerCase();
    const current = String(repo.currentBranch || repo.branch || "").toLowerCase();
    return alias.includes(q) || typed.includes(q) || current.includes(q);
  });
}

function render() {
  const root = document.getElementById("app");
  fillDefaultBranches();
  const selected = new Set(state.selected.filter((a) => state.repos.some((r) => r.alias === a)));
  const editingSlug = String(state.editingSlug || "");
  const editing = !!editingSlug;
  const slug = editing ? editingSlug : String(state.slug || "");
  const nameValid = isValidWorkspaceName(slug);
  const nameTaken = !editing && nameValid && state.slices.some((s) => s.slug === slug);
  const isUpdate = editing;
  const launchLabel = state.launching
    ? isUpdate
      ? "Updating…"
      : "Creating…"
    : isUpdate
      ? "Update Workspace"
      : "Create Workspace";
  const canLaunch = nameValid && selected.size > 0 && !state.launching && !nameTaken;
  const tab = activeTab();
  const existingCount = state.slices.length;
  const createTabLabel = editing ? "Editing" : "New";
  const recentTabLabel = `Recent${existingCount ? ` (${existingCount})` : ""}`;

  const banners = [];
  if (state.error) banners.push(`<div class="banner error">${esc(state.error)}</div>`);
  if (state.info) banners.push(`<div class="banner info">${esc(state.info)}</div>`);
  if (editing && tab === "create") {
    banners.push(`<div class="banner editing" id="editingBanner">
      <div>Editing <strong>${esc(editingSlug)}</strong></div>
    </div>`);
  }

  let repoBlock;
  if (state.repos.length === 0) {
    repoBlock = `<div class="empty">No repositories yet.<br/>Add a local folder or clone a remote URL.</div>`;
  } else {
    const visibleRepos = filterRepos(state.repos, state.branches, state.repoQuery);
    if (visibleRepos.length === 0) {
      repoBlock = `<div class="list-scroll list-scroll-repos" id="repoScroll"><div class="empty">No repositories match “${esc(String(state.repoQuery || "").trim())}”.</div></div>`;
    } else {
      const listHtml = `<div class="row-list">${visibleRepos
        .map((repo) => {
          const checked = selected.has(repo.alias);
          const sub = repo.subpath ? ` / ${repo.subpath}` : "";
          const branchVal = state.branches[repo.alias] || "";
          const placeholder = repo.currentBranch
            ? `current: ${repo.currentBranch}`
            : "empty = keep current branch";
          return `<div class="repo${checked ? " is-checked" : ""}">
          <input type="checkbox" data-alias="${esc(repo.alias)}" ${checked ? "checked" : ""}/>
          <div class="repo-body">
            <span class="alias" title="${esc(repo.path)}${esc(sub)}">${esc(repo.alias)}</span>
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
          ${
            editing && s.slug === editingSlug
              ? `<button type="button" class="ghost editing" disabled title="Currently editing">Editing</button>`
              : `<button type="button" class="ghost" data-load="${esc(s.slug)}">Edit</button>`
          }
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

  const selectedOrder = state.selected.filter((a) => selected.has(a));
  const selectedTagsHtml =
    selectedOrder.length === 0
      ? `<div class="selected-tags" aria-label="Selected repositories"><span class="selected-empty">Select repos &amp; branches</span></div>`
      : `<div class="selected-tags" aria-label="Selected repositories">${selectedOrder
          .map((alias) => {
            const repo = state.repos.find((r) => r.alias === alias);
            const typed = String(state.branches[alias] || "").trim();
            const branchShown = typed || (repo && repo.currentBranch) || "current";
            return `<span class="selected-tag" data-selected-alias="${esc(alias)}" title="${esc(alias)} · ${esc(branchShown)}">
              <span class="alias" title="${esc(alias)}">${esc(alias)}</span>
              <span class="branch" title="${esc(branchShown)}">${esc(branchShown)}</span>
              <button type="button" class="tag-x" data-unselect="${esc(alias)}" title="Uncheck" ${state.launching ? "disabled" : ""}>×</button>
            </span>`;
          })
          .join("")}</div>`;

  const createPane = `
      <section class="section section-form">
        ${
          editing
            ? `<div class="field form-row name-readonly">
          <span>Name</span>
          <span class="name-value" title="${esc(slug)}">${esc(slug)}</span>
        </div>`
            : `<label class="field form-row">
          <span>Name</span>
          <input type="text" id="slug" value="${esc(slug)}" placeholder="e.g. kafka-canary-v1" ${state.launching ? "disabled" : ""}/>
        </label>`
        }
        ${
          nameTaken
            ? `<div class="hint name-taken" id="nameTakenHint">Name already exists. Use Recent → Edit.</div>`
            : ""
        }
        <label class="field form-row">
          <span>Desc</span>
          <input type="text" id="desc" value="${esc(state.desc)}" placeholder="optional description" ${state.launching ? "disabled" : ""}/>
        </label>
        ${selectedTagsHtml}
        <div class="actions">
          <button type="button" class="primary" id="launch" ${canLaunch ? "" : "disabled"}>
            ${launchLabel}
          </button>
          ${
            editing
              ? `<button type="button" class="linkish start-new" id="startNewWorkspace">← Start new workspace</button>`
              : ""
          }
        </div>
      </section>
      <section class="section ${state.reposExpanded !== false ? "section-fill" : ""}">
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
        ${
          state.reposExpanded !== false
            ? `<label class="field search-field">
          <input type="search" id="repoQuery" value="${esc(state.repoQuery)}" placeholder="Search alias or branch" ${state.launching ? "disabled" : ""}/>
        </label>
        ${repoBlock}`
            : ""
        }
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
      <div class="tabs-bar">
        <div class="tabs" role="tablist">
          <button type="button" class="tab ${tab === "create" ? "on" : ""}" data-tab="create" role="tab" aria-selected="${tab === "create"}">${createTabLabel}</button>
          <button type="button" class="tab ${tab === "existing" ? "on" : ""}" data-tab="existing" role="tab" aria-selected="${tab === "existing"}">${recentTabLabel}</button>
        </div>
        <button type="button" class="gear ${state.settingsOpen ? "on" : ""}" id="toggleSettings" title="Settings" aria-expanded="${state.settingsOpen ? "true" : "false"}" aria-controls="settingsPopover">⚙</button>
        ${
          state.settingsOpen
            ? `<div class="settings-popover" id="settingsPopover" role="dialog" aria-label="Settings">
          <div class="hint">Workspaces folder</div>
          <div class="path">${esc(state.parent)}</div>
          <button type="button" class="linkish" id="pickParent">Change folder</button>
          <button type="button" class="linkish" id="revealParent">Reveal folder</button>
        </div>`
            : ""
        }
      </div>
      <div class="pane ${tab === "existing" ? "pane-fill" : "pane-create"}">
      ${tab === "create" ? createPane : existingPane}
      </div>
    </div>
  `;

  root.querySelectorAll("[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.getAttribute("data-tab") === "existing" ? "existing" : "create";
      if (next === activeTab()) return;
      if (activeTab() === "create") rememberRepoScroll();
      state.panelTab = next;
      state.settingsOpen = false;
      persist();
      render();
    });
  });

  const toggleSettings = document.getElementById("toggleSettings");
  if (toggleSettings) {
    toggleSettings.addEventListener("click", (e) => {
      e.stopPropagation();
      state.settingsOpen = !state.settingsOpen;
      render();
    });
  }
  const pickParent = document.getElementById("pickParent");
  const revealParent = document.getElementById("revealParent");
  if (pickParent) pickParent.addEventListener("click", () => post("pickParent"));
  if (revealParent) revealParent.addEventListener("click", () => post("revealParent"));
  if (state.settingsOpen) {
    const onDocClick = (e) => {
      const bar = root.querySelector(".tabs-bar");
      if (bar && bar.contains(e.target)) return;
      state.settingsOpen = false;
      document.removeEventListener("click", onDocClick, true);
      render();
    };
    setTimeout(() => document.addEventListener("click", onDocClick, true), 0);
  }

  if (tab === "create") {
    const startNew = document.getElementById("startNewWorkspace");
    if (startNew) {
      startNew.addEventListener("click", () => {
        clearCreateForm();
        persist();
        render();
      });
    }

    const slugInput = document.getElementById("slug");
    const descInput = document.getElementById("desc");
    if (slugInput && !editing) {
      slugInput.addEventListener("input", () => {
        const cleaned = slugInput.value.replace(/[^A-Za-z0-9_-]/g, "");
        if (cleaned !== slugInput.value) slugInput.value = cleaned;
        state.slug = slugInput.value;
        persist();
        render();
        const el = document.getElementById("slug");
        if (el) {
          el.focus();
          const len = el.value.length;
          el.setSelectionRange(len, len);
        }
      });
    }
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
    const repoQueryInput = document.getElementById("repoQuery");
    if (repoQueryInput) {
      repoQueryInput.addEventListener("input", () => {
        state.repoQuery = repoQueryInput.value;
        persist();
        rememberRepoScroll();
        render();
        const el = document.getElementById("repoQuery");
        if (el) {
          el.focus();
          const len = el.value.length;
          el.setSelectionRange(len, len);
        }
      });
    }
    if (state.reposExpanded !== false) restoreRepoScroll();
    document.getElementById("launch").addEventListener("click", () => {
      const liveSlug = editing
        ? editingSlug
        : String((slugInput && slugInput.value) || state.slug || "");
      if (
        !editing &&
        isValidWorkspaceName(liveSlug) &&
        state.slices.some((s) => s.slug === liveSlug)
      ) {
        return;
      }
      const liveDesc = String((descInput && descInput.value) || state.desc || "");
      post("launch", {
        slug: liveSlug,
        desc: liveDesc,
        update: editing,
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
        const alias = input.getAttribute("data-branch-alias");
        state.branches[alias] = input.value;
        persist();
        root.querySelectorAll("[data-selected-alias]").forEach((el) => {
          if (el.getAttribute("data-selected-alias") !== alias) return;
          const tagBranch = el.querySelector(".branch");
          if (!tagBranch) return;
          const repo = state.repos.find((r) => r.alias === alias);
          const shown = String(input.value || "").trim() || (repo && repo.currentBranch) || "current";
          tagBranch.textContent = shown;
          tagBranch.title = shown;
        });
      });
    });
    root.querySelectorAll("[data-unselect]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        const alias = btn.getAttribute("data-unselect");
        selected.delete(alias);
        state.selected = [...selected];
        persist();
        rememberRepoScroll();
        render();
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
    state.editingSlug = payload.focusSlug && payload.slug ? String(payload.slug) : "";
    repoListScroll = 0;
  } else {
    if (!("slug" in payload) && !state.slug && prev.slug) state.slug = prev.slug;
    if (!("desc" in payload) && !state.desc && prev.desc) state.desc = prev.desc;
    if (!("sliceQuery" in payload) && prev.sliceQuery && !state.sliceQuery) state.sliceQuery = prev.sliceQuery;
    if (!("repoQuery" in payload) && prev.repoQuery && !state.repoQuery) state.repoQuery = prev.repoQuery;
    if (!("editingSlug" in payload) && prev.editingSlug && !state.editingSlug) {
      state.editingSlug = prev.editingSlug;
    }
    if (!("selected" in payload) && (!state.selected || state.selected.length === 0) && prev.selected) {
      state.selected = prev.selected;
    }
    state.branches = Object.assign({}, prev.branches || {}, state.branches || {});
  }
  if (payload.focusSlug) {
    state.panelTab = "create";
    if (payload.slug) state.editingSlug = String(payload.slug);
  }
  if (!("panelTab" in payload) && prev.panelTab && !payload.focusSlug) {
    state.panelTab = prev.panelTab === "existing" ? "existing" : state.panelTab || "create";
  }
  fillDefaultBranches();
  persist();
  render();
  if (payload.focusSlug) {
    const el = document.getElementById("editingBanner") || document.getElementById("slug");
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
  if (typeof restored.repoQuery === "string") state.repoQuery = restored.repoQuery;
  if (typeof restored.editingSlug === "string") state.editingSlug = restored.editingSlug;
}

post("ready");
