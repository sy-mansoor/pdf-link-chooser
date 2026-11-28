const DEFAULT_SETTINGS = {
  enabled: true,
  matchPdfPathSegment: true,
  openInNewTab: true,
  rememberedChoicesBySite: {},
  pdfAppName: "",
  autoCloseSeconds: 10
};

const CHOICE_LABELS = {
  open: "Open in Chrome",
  save: "Download only",
  app: "Download and open"
};

const enabledSwitch = document.getElementById("enabledSwitch");
const newTabSwitch = document.getElementById("newTabSwitch");
const pdfPathSwitch = document.getElementById("pdfPathSwitch");
const pdfAppInput = document.getElementById("pdfAppInput");
const detectAppBtn = document.getElementById("detectAppBtn");
const detectedBadge = document.getElementById("detectedBadge");
const autoCloseInput = document.getElementById("autoCloseInput");
const rememberedHint = document.getElementById("rememberedHint");
const resetRememberedBtn = document.getElementById("resetRememberedBtn");
const siteListEl = document.getElementById("siteList");

let activeSiteKey = "";

function setSwitch(el, on) {
  el.setAttribute("aria-checked", on ? "true" : "false");
}

function getSiteKeyFromUrl(rawUrl) {
  if (!rawUrl) return "";
  try {
    const u = new URL(rawUrl);
    if (u.protocol === "file:") return "local-files";
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return (u.host || u.hostname || "").toLowerCase();
  } catch {
    return "";
  }
}

function renderRememberedSites(map) {
  const safeMap = map && typeof map === "object" ? map : {};
  const entries = Object.entries(safeMap).filter(([, v]) => Boolean(CHOICE_LABELS[v]));

  siteListEl.textContent = "";

  if (entries.length === 0) {
    rememberedHint.textContent = "Ask me on every PDF click";
    resetRememberedBtn.disabled = true;
    return;
  }

  resetRememberedBtn.disabled = false;
  if (activeSiteKey && safeMap[activeSiteKey]) {
    rememberedHint.textContent = `This site (${activeSiteKey}): ${CHOICE_LABELS[safeMap[activeSiteKey]]}`;
  } else {
    rememberedHint.textContent = `${entries.length} site${entries.length === 1 ? "" : "s"} saved`;
  }

  // Sort active site first, then alphabetically.
  entries.sort(([a], [b]) => {
    if (a === activeSiteKey) return -1;
    if (b === activeSiteKey) return 1;
    return a.localeCompare(b);
  });

  for (const [site, choice] of entries) {
    const row = document.createElement("div");
    row.style.cssText =
      "display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 10px;border-radius:8px;background:var(--icon);font-size:12px;";

    const info = document.createElement("div");
    info.style.cssText = "min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";

    const hostSpan = document.createElement("strong");
    hostSpan.textContent = site;
    hostSpan.style.fontWeight = "600";

    const choiceSpan = document.createElement("span");
    choiceSpan.textContent = ` · ${CHOICE_LABELS[choice]}`;
    choiceSpan.style.color = "var(--muted)";

    info.append(hostSpan, choiceSpan);
    info.title = `${site}: ${CHOICE_LABELS[choice]}`;

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.textContent = "×";
    removeBtn.title = `Forget choice for ${site}`;
    removeBtn.style.cssText =
      "border:0;background:transparent;color:var(--muted);cursor:pointer;font-size:15px;line-height:1;padding:2px 6px;border-radius:6px;";
    removeBtn.addEventListener("click", () => {
      const next = { ...safeMap };
      delete next[site];
      chrome.storage.local.set({ rememberedChoicesBySite: next }, () => {
        renderRememberedSites(next);
      });
    });

    row.append(info, removeBtn);
    siteListEl.appendChild(row);
  }
}

chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
  if (!chrome.runtime.lastError && tabs && tabs[0] && tabs[0].url) {
    activeSiteKey = getSiteKeyFromUrl(tabs[0].url);
  }
  chrome.storage.local.get(DEFAULT_SETTINGS, (stored) => {
    const settings = { ...DEFAULT_SETTINGS, ...stored };
    setSwitch(enabledSwitch, Boolean(settings.enabled));
    setSwitch(newTabSwitch, Boolean(settings.openInNewTab));
    setSwitch(pdfPathSwitch, Boolean(settings.matchPdfPathSegment));
    pdfAppInput.value = settings.pdfAppName || "";
    if (autoCloseInput) {
      autoCloseInput.value = typeof settings.autoCloseSeconds === "number" ? settings.autoCloseSeconds : 10;
    }
    renderRememberedSites(settings.rememberedChoicesBySite);

    // Auto-fetch fresh from Windows
    fetchDefaultViewer();
  });
});

function fetchDefaultViewer() {
  if (detectedBadge) detectedBadge.textContent = "Checking...";
  chrome.runtime.sendMessage({ type: "SYNC_DEFAULT_VIEWER" }, (resp) => {
    if (resp && resp.ok && resp.appName) {
      pdfAppInput.value = resp.appName;
      if (detectedBadge) detectedBadge.textContent = "Auto-detected";
    } else {
      if (detectedBadge) detectedBadge.textContent = "Manual";
    }
  });
}

if (detectAppBtn) {
  detectAppBtn.addEventListener("click", () => fetchDefaultViewer());
}

function bindSwitch(el, storageKey) {
  el.addEventListener("click", () => {
    const next = el.getAttribute("aria-checked") !== "true";
    setSwitch(el, next);
    chrome.storage.local.set({ [storageKey]: next });
  });
}

bindSwitch(enabledSwitch, "enabled");
bindSwitch(newTabSwitch, "openInNewTab");
bindSwitch(pdfPathSwitch, "matchPdfPathSegment");

pdfAppInput.addEventListener("input", () => {
  chrome.storage.local.set({ pdfAppName: pdfAppInput.value.trim() });
});

if (autoCloseInput) {
  autoCloseInput.addEventListener("input", () => {
    const val = parseInt(autoCloseInput.value, 10);
    const sec = Number.isNaN(val) ? 10 : Math.max(0, Math.min(120, val));
    chrome.storage.local.set({ autoCloseSeconds: sec });
  });

  const autoCloseDecBtn = document.getElementById("autoCloseDecBtn");
  const autoCloseIncBtn = document.getElementById("autoCloseIncBtn");

  if (autoCloseDecBtn) {
    autoCloseDecBtn.addEventListener("click", () => {
      let val = parseInt(autoCloseInput.value, 10) || 0;
      val = Math.max(0, val - 1);
      autoCloseInput.value = val;
      chrome.storage.local.set({ autoCloseSeconds: val });
    });
  }

  if (autoCloseIncBtn) {
    autoCloseIncBtn.addEventListener("click", () => {
      let val = parseInt(autoCloseInput.value, 10) || 0;
      val = Math.min(60, val + 1);
      autoCloseInput.value = val;
      chrome.storage.local.set({ autoCloseSeconds: val });
    });
  }
}

resetRememberedBtn.addEventListener("click", () => {
  chrome.storage.local.set({ rememberedChoicesBySite: {} }, () => {
    renderRememberedSites({});
  });
});
