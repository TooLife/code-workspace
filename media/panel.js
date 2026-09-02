const vscode = acquireVsCodeApi();

const state = {
  parent: "",
  repos: [],
  slices: [],
  selected: [],
  branches: {},
  bases: {},
  modes: {},
  branchLists: {},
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

const FROM_PLACEHOLDER = "Select branch";
const BRANCH_PLACEHOLDER = "New branch";
const ICO_WORKTREE = `<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="3" width="12" height="3.2" rx="1" fill="currentColor"/><rect x="3.5" y="7.4" width="9" height="3.2" rx="1" fill="currentColor" opacity=".7"/><rect x="5" y="11.8" width="6" height="3.2" rx="1" fill="currentColor" opacity=".4"/></svg>`;
const ICO_CHECKOUT = `<svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M3.2 8.2h5.6V6.4L12.8 8.8 8.8 11.2V9.4H3.2z"/><path fill="none" stroke="currentColor" stroke-width="1.3" d="M12.2 3.2h1.2v9.6H12.2"/></svg>`;
let repoListScroll = 0;
let fromOpen = "";
let fromQuery = "";
let fromFetchBusy = "";
let fromFetchError = "";

function closeFromMenu() {
  fromOpen = "";
  fromQuery = "";
  fromFetchBusy = "";
  fromFetchError = "";
}

function focusFromQuery() {
  const el = document.getElementById("fromQuery");
  if (!el) return;
  el.focus();
  const len = el.value.length;
  el.setSelectionRange(len, len);
}

function bindFromMenu(root) {
  const menu = root.querySelector(".from-menu");
  if (menu) menu.addEventListener("click", (e) => e.stopPropagation());
  const input = document.getElementById("fromQuery");
  if (!input) return;
  input.addEventListener("input", () => {
    fromQuery = input.value;
    rememberRepoScroll();
    render();
    focusFromQuery();
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeFromMenu();
      persist();
      rememberRepoScroll();
      render();
      return;
    }
    if (e.key !== "Enter") return;
    e.preventDefault();
    e.stopPropagation();
    if (fromFetchBusy) return;
    const first = menu && menu.querySelector("[data-from-pick]");
    if (first) {
      first.click();
      return;
    }
    const typed = menu && menu.querySelector("[data-from-fetch-one]");
    if (typed) typed.click();
  });
}

function filterBranchNames(names, query) {
  const q = String(query || "")
    .trim()
    .toLowerCase();
  const list = Array.isArray(names) ? names : [];
  if (!q) return list;
  return list.filter((name) => String(name).toLowerCase().includes(q));
}

function syncSelectedTagBranch(el, shown) {
  const tagBranch = el.querySelector(".branch");
  if (!shown) {
    if (tagBranch) tagBranch.remove();
    return;
  }
  if (tagBranch) {
    tagBranch.textContent = shown;
    tagBranch.title = shown;
    return;
  }
  const aliasEl = el.querySelector(".alias");
  if (!aliasEl) return;
  aliasEl.insertAdjacentHTML("afterend", `<span class="branch" title="${esc(shown)}">${esc(shown)}</span>`);
}

function isValidWorkspaceName(raw) {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(String(raw || ""));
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
    bases: state.bases,
    modes: state.modes,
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
  state.bases = {};
  state.modes = {};
  closeFromMenu();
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

function normalizeFromMode(mode) {
  return String(mode || "").trim() === "checkout" ? "checkout" : "worktree";
}

function tagBranchText(alias) {
  const typed = String(state.branches[alias] || "").trim();
  if (typed) return typed;
  if (normalizeFromMode(state.modes[alias]) !== "checkout") return "";
  const from = String(state.bases[alias] || "").trim();
  if (from) return from;
  const repo = (state.repos || []).find((r) => r.alias === alias);
  return String((repo && repo.currentBranch) || "").trim();
}

function fillDefaultBranches() {
  if (!state.branches) state.branches = {};
  if (!state.bases) state.bases = {};
  const editing = !!String(state.editingSlug || "");
  for (const repo of state.repos) {
    const alias = repo.alias;
    if (!editing) {
      if (state.branches[alias] === undefined) state.branches[alias] = "";
      if (state.bases[alias] === undefined) {
        state.bases[alias] = String(repo.last_form_branch || "").trim();
      }
      continue;
    }
    if (state.branches[alias] === undefined) state.branches[alias] = "";
    if (state.bases[alias] === undefined) state.bases[alias] = "";
  }
}

function fillDefaultModes() {
  if (!state.modes) state.modes = {};
  const editing = !!String(state.editingSlug || "");
  for (const repo of state.repos) {
    const alias = repo.alias;
    if (state.modes[alias] !== undefined) continue;
    if (!editing) {
      state.modes[alias] = normalizeFromMode(repo.last_from_mode);
    } else {
      state.modes[alias] = "worktree";
    }
  }
}

function repoRowValues(alias, checked) {
  const editing = !!String(state.editingSlug || "");
  if (editing && !checked) return { branchVal: "", fromVal: "" };
  return {
    branchVal: String(state.branches[alias] || ""),
    fromVal: String(state.bases[alias] || "").trim(),
  };
}

function nameKnown(local, remote, name) {
  const n = String(name || "")
    .trim()
    .toLowerCase();
  if (!n) return false;
  return [...(local || []), ...(remote || [])].some((x) => String(x).toLowerCase() === n);
}

function branchNameOk(name) {
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(String(name || "").trim());
}

function fromMenuHtml(alias) {
  const lists = (state.branchLists && state.branchLists[alias]) || null;
  if (!lists) {
    return `<div class="from-menu" data-from-menu="${esc(alias)}"><div class="from-empty">Loading…</div></div>`;
  }
  const localAll = Array.isArray(lists.local) ? lists.local : [];
  const remoteAll = Array.isArray(lists.remote) ? lists.remote : [];
  const hasOrigin = lists.hasOrigin !== false;
  const local = filterBranchNames(localAll, fromQuery);
  const remote = filterBranchNames(remoteAll, fromQuery);
  const current = String(state.bases[alias] || "").trim();
  const q = String(fromQuery || "").trim();
  const fetchLocked = !!fromFetchBusy || !hasOrigin;
  const fetchAllLabel = fromFetchBusy === "all" ? "Fetching…" : "Fetch";
  const canTyped = hasOrigin && q && branchNameOk(q) && !nameKnown(localAll, remoteAll, q);
  const block = (title, names) => {
    if (!names.length) return "";
    const opts = names
      .map((name) => {
        const on = name === current ? " on" : "";
        return `<button type="button" class="from-opt${on}" data-from-pick="${esc(alias)}" data-from-name="${esc(name)}">${esc(name)}</button>`;
      })
      .join("");
    return `<div class="from-grp">${esc(title)}</div>${opts}`;
  };
  let body = `${block("Local", local)}${block("Remote", remote)}`;
  if (!hasOrigin && !remoteAll.length && !q) {
    body = `${block("Local", local)}<div class="from-grp">Remote</div><div class="from-empty">No origin remote.</div>`;
  } else if (!body) {
    body = localAll.length || remoteAll.length
      ? `<div class="from-empty">No branches match “${esc(q)}”</div>`
      : `<div class="from-empty">No branches found</div>`;
  }
  const err = fromFetchError ? `<div class="from-empty">${esc(fromFetchError)}</div>` : "";
  const typed = canTyped
    ? `<button type="button" class="from-act" data-from-fetch-one="${esc(alias)}" data-from-name="${esc(q)}" ${fromFetchBusy ? "disabled" : ""}>${fromFetchBusy === "one" ? "Fetching…" : `Fetch remote origin/${esc(q)}`}</button>`
    : "";
  return `<div class="from-menu" data-from-menu="${esc(alias)}"><div class="from-find"><input type="search" id="fromQuery" value="${esc(fromQuery)}" placeholder="Search branches" /><button type="button" class="from-fetch" data-from-fetch="${esc(alias)}" title="${hasOrigin ? "Fetch origin" : "No origin remote"}" ${fetchLocked ? "disabled" : ""}>${fetchAllLabel}</button></div>${err}<div class="from-opts">${body}</div>${typed}</div>`;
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

function sliceReposLine(s) {
  const names = Array.isArray(s.folderNames)
    ? s.folderNames.map((n) => String(n || "").trim()).filter(Boolean)
    : [];
  const count = Number(s.folderCount);
  const n = Number.isFinite(count) && count >= 0 ? count : names.length;
  const label = `${n} repo${n === 1 ? "" : "s"}`;
  if (!names.length) return `<span class="path">${esc(label)}</span>`;
  const joined = names.join(", ");
  return `<span class="path slice-repos" title="${esc(joined)}">${esc(label)} · ${esc(joined)}</span>`;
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
    const current = String(
      repo.currentBranch || repo.last_form_branch || repo.branch || ""
    ).toLowerCase();
    return alias.includes(q) || typed.includes(q) || current.includes(q);
  });
}

function render() {
  const root = document.getElementById("app");
  fillDefaultBranches();
  fillDefaultModes();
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
          const { branchVal, fromVal } = repoRowValues(repo.alias, checked);
          const fromEmpty = !fromVal;
          const menuOpen = fromOpen === repo.alias;
          const fromMode = normalizeFromMode(state.modes[repo.alias]);
          const isCheckout = fromMode === "checkout";
          const modeTitle = isCheckout ? "Checkout" : "Worktree";
          return `<div class="repo${checked ? " is-checked" : ""}${isCheckout ? " is-checkout" : ""}">
          <input type="checkbox" data-alias="${esc(repo.alias)}" ${checked ? "checked" : ""}/>
          <div class="repo-body">
            <div class="repo-head">
              <span class="alias" title="${esc(repo.path)}${esc(sub)}">${esc(repo.alias)}</span>
              <button type="button" class="from-pick${fromEmpty ? " is-empty" : ""}" data-from-toggle="${esc(repo.alias)}" aria-label="${esc(fromEmpty ? FROM_PLACEHOLDER : "From " + fromVal)}" title="Base branch if the target does not exist" ${state.launching ? "disabled" : ""}>${fromEmpty ? "" : `<span class="from-lab">From:</span>`}<span class="from-name">${esc(fromEmpty ? FROM_PLACEHOLDER : fromVal)}</span><span class="from-caret" aria-hidden="true">▾</span></button>
              ${menuOpen ? fromMenuHtml(repo.alias) : ""}
            </div>
            <div class="branch-wrap">
              <input type="text" data-branch-alias="${esc(repo.alias)}" value="${esc(branchVal)}" placeholder="${esc(BRANCH_PLACEHOLDER)}" title="New branch" ${state.launching ? "disabled" : ""}/>
            </div>
          </div>
          <span class="side">
            <button type="button" class="icon" data-remove="${esc(repo.alias)}" title="Remove from catalog">×</button>
            <button type="button" class="mode${isCheckout ? " is-checkout" : ""}" data-from-mode-toggle="${esc(repo.alias)}" title="${modeTitle}" ${state.launching ? "disabled" : ""}>${isCheckout ? ICO_CHECKOUT : ICO_WORKTREE}</button>
          </span>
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
          ${sliceReposLine(s)}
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
            const fromMode = normalizeFromMode(state.modes[alias]);
            const modeLabel = fromMode === "checkout" ? "Checkout" : "Worktree";
            const shown = tagBranchText(alias);
            const branchChip = shown
              ? `<span class="branch" title="${esc(shown)}">${esc(shown)}</span>`
              : "";
            return `<span class="selected-tag" data-selected-alias="${esc(alias)}" title="${esc(alias)}${shown ? ` · ${esc(shown)}` : ""} · ${modeLabel}">
              <span class="alias" title="${esc(alias)}">${esc(alias)}</span>
              ${branchChip}
              <span class="mode-chip${fromMode === "checkout" ? " is-checkout" : ""}">${modeLabel}</span>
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
          <input type="text" id="slug" value="${esc(slug)}" placeholder="e.g. requirement-v1.1" ${state.launching ? "disabled" : ""}/>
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
            <button type="button" class="ghost" id="addLocal">Browse</button>
            <button type="button" class="ghost" id="addRemote">From URL</button>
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
        const cleaned = slugInput.value.replace(/[^A-Za-z0-9._-]/g, "");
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
          from: (state.bases[alias] || "").trim(),
          from_mode: normalizeFromMode(state.modes[alias]),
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
          syncSelectedTagBranch(el, tagBranchText(alias));
        });
      });
    });
    root.querySelectorAll("[data-from-toggle]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const alias = btn.getAttribute("data-from-toggle");
        fromQuery = "";
        fromOpen = fromOpen === alias ? "" : alias;
        if (fromOpen && !(state.branchLists && state.branchLists[fromOpen])) {
          post("listBranches", { alias: fromOpen });
        }
        rememberRepoScroll();
        persist();
        render();
      });
    });
    root.querySelectorAll("[data-from-pick]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const alias = btn.getAttribute("data-from-pick");
        const name = btn.getAttribute("data-from-name");
        if (!name) return;
        if (!state.bases) state.bases = {};
        state.bases[alias] = name;
        closeFromMenu();
        persist();
        rememberRepoScroll();
        render();
      });
    });
    root.querySelectorAll("[data-from-fetch]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (fromFetchBusy) return;
        const alias = btn.getAttribute("data-from-fetch");
        fromFetchBusy = "all";
        fromFetchError = "";
        rememberRepoScroll();
        render();
        post("fetchBranches", { alias });
      });
    });
    root.querySelectorAll("[data-from-fetch-one]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (fromFetchBusy) return;
        const alias = btn.getAttribute("data-from-fetch-one");
        const name = btn.getAttribute("data-from-name");
        if (!name) return;
        fromFetchBusy = "one";
        fromFetchError = "";
        rememberRepoScroll();
        render();
        post("fetchBranches", { alias, name });
      });
    });
    root.querySelectorAll("[data-from-mode-toggle]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const alias = btn.getAttribute("data-from-mode-toggle");
        if (!state.modes) state.modes = {};
        state.modes[alias] = normalizeFromMode(state.modes[alias]) === "checkout" ? "worktree" : "checkout";
        persist();
        rememberRepoScroll();
        render();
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
    bindFromMenu(root);
    if (fromOpen) focusFromQuery();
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
  if (!msg || !msg.type) return;
  if (msg.type === "branchList") {
    if (!state.branchLists) state.branchLists = {};
    state.branchLists[msg.alias] = {
      local: Array.isArray(msg.local) ? msg.local : [],
      remote: Array.isArray(msg.remote) ? msg.remote : [],
      hasOrigin: msg.hasOrigin !== false,
    };
    fromFetchBusy = "";
    fromFetchError = String(msg.error || "");
    const fetched = String(msg.fetched || "").trim();
    if (fetched && !msg.error && fromOpen === msg.alias) {
      if (!state.bases) state.bases = {};
      state.bases[msg.alias] = fetched;
      closeFromMenu();
    }
    persist();
    rememberRepoScroll();
    render();
    if (fromOpen) focusFromQuery();
    return;
  }
  if (msg.type !== "state") return;
  const prev = vscode.getState() || {};
  const payload = msg.payload || {};
  Object.assign(state, payload);
  if (payload.resetForm) {
    state.slug = payload.slug || "";
    state.desc = payload.desc || "";
    state.selected = Array.isArray(payload.selected) ? payload.selected : [];
    state.branches =
      payload.branches && typeof payload.branches === "object" ? Object.assign({}, payload.branches) : {};
    state.bases =
      payload.bases && typeof payload.bases === "object" ? Object.assign({}, payload.bases) : {};
    state.modes =
      payload.modes && typeof payload.modes === "object" ? Object.assign({}, payload.modes) : {};
    state.focusSlug = !!payload.focusSlug;
    state.editingSlug = payload.focusSlug && payload.slug ? String(payload.slug) : "";
    closeFromMenu();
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
    state.bases = Object.assign({}, prev.bases || {}, state.bases || {});
    state.modes = Object.assign({}, prev.modes || {}, state.modes || {});
  }
  if (payload.focusSlug) {
    state.panelTab = "create";
    if (payload.slug) state.editingSlug = String(payload.slug);
  }
  if (!("panelTab" in payload) && prev.panelTab && !payload.focusSlug) {
    state.panelTab = prev.panelTab === "existing" ? "existing" : state.panelTab || "create";
  }
  fillDefaultBranches();
  fillDefaultModes();
  persist();
  render();
  if (payload.focusSlug) {
    const el = document.querySelector(".name-value") || document.getElementById("slug");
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
  if (restored.editingSlug) {
    state.bases = restored.bases || {};
    state.modes = restored.modes || {};
  } else {
    const keptBases = {};
    const prevBases = restored.bases || {};
    for (const alias of Object.keys(prevBases)) {
      const value = String(prevBases[alias] || "").trim();
      if (value) keptBases[alias] = prevBases[alias];
    }
    state.bases = keptBases;
    const keptModes = {};
    const prevModes = restored.modes || {};
    for (const alias of Object.keys(prevModes)) {
      keptModes[alias] = normalizeFromMode(prevModes[alias]);
    }
    state.modes = keptModes;
    const kept = {};
    const prevBranches = restored.branches || {};
    for (const alias of Object.keys(prevBranches)) {
      const value = String(prevBranches[alias] || "").trim();
      if (value) kept[alias] = prevBranches[alias];
    }
    state.branches = kept;
  }
}

persist();
post("ready");

document.addEventListener("click", () => {
  if (!fromOpen) return;
  closeFromMenu();
  persist();
  render();
});
