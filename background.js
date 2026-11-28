const DEFAULT_SETTINGS = {
  enabled: true,
  matchPdfPathSegment: true,
  openInNewTab: true,
  rememberedChoicesBySite: {},
  pdfAppName: "",
  autoCloseSeconds: 10
};

const MENU_ID = "pdf-link-chooser-menu";
const RULE_CLEANUP_PREFIX = "cleanup-rule-";
const DOWNLOAD_WIN_SIZE = { width: 476, height: 292 };
const CHOOSE_WIN_SIZE = { width: 420, height: 340 };

async function getSettings() {
  const stored = await chrome.storage.local.get(DEFAULT_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...stored };
}

function syncDefaultPdfApp(callback) {
  try {
    chrome.runtime.sendNativeMessage(
      "com.pdf.opener",
      { action: "getDefaultViewer" },
      (response) => {
        if (chrome.runtime.lastError) {
          console.warn("Could not query default PDF viewer:", chrome.runtime.lastError.message);
          callback?.({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        if (response && response.appName) {
          chrome.storage.local.set({ pdfAppName: response.appName });
          callback?.({ ok: true, appName: response.appName });
        } else {
          callback?.({ ok: false });
        }
      }
    );
  } catch (err) {
    callback?.({ ok: false, error: String(err) });
  }
}

function registerContextMenu() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: "PDF Link Chooser...",
      contexts: ["link"]
    });
  });
}

chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.local.get(null);
  const toSet = {};
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    if (!(k in existing)) toSet[k] = v;
  }
  if (Object.keys(toSet).length > 0) {
    await chrome.storage.local.set(toSet);
  }
  registerContextMenu();
  syncDefaultPdfApp();
});

chrome.runtime.onStartup.addListener(() => {
  registerContextMenu();
  syncDefaultPdfApp();
});

// Sync on service worker initialization
syncDefaultPdfApp();

function sanitizeFilename(name) {
  if (!name || typeof name !== "string") return "";
  const cleaned = name
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_")
    .replace(/^\.+/, "")
    .trim();
  if (!cleaned) return "";
  return cleaned.toLowerCase().endsWith(".pdf") ? cleaned : `${cleaned}.pdf`;
}

async function removeTabSessionRule(ruleId) {
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleId]
    });
  } catch {
    // Ignore if already removed.
  }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name.startsWith(RULE_CLEANUP_PREFIX)) {
    const ruleId = Number(alarm.name.slice(RULE_CLEANUP_PREFIX.length));
    if (Number.isInteger(ruleId) && ruleId > 0) {
      removeTabSessionRule(ruleId);
    }
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId > 0) {
    removeTabSessionRule(tabId);
  }
});

async function handleOpenInChrome(url, senderTab) {
  const settings = await getSettings();
  let targetTabId;

  if (settings.openInNewTab || !senderTab || !senderTab.id) {
    const createOpts = { url: "about:blank", active: true };
    if (senderTab && typeof senderTab.index === "number") {
      createOpts.index = senderTab.index + 1;
    }
    const newTab = await chrome.tabs.create(createOpts);
    targetTabId = newTab.id;
  } else {
    targetTabId = senderTab.id;
  }

  const ruleId = targetTabId;
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [ruleId],
    addRules: [
      {
        id: ruleId,
        priority: 100,
        action: {
          type: "modifyHeaders",
          responseHeaders: [
            {
              header: "content-disposition",
              operation: "set",
              value: "inline"
            }
          ]
        },
        condition: {
          tabIds: [targetTabId],
          resourceTypes: ["main_frame", "sub_frame"]
        }
      }
    ]
  });

  chrome.alarms.create(`${RULE_CLEANUP_PREFIX}${ruleId}`, {
    delayInMinutes: 0.5
  });

  await chrome.tabs.update(targetTabId, { url });
  return { ok: true, tabId: targetTabId };
}

async function startDownload(url, suggestedFilename) {
  const opts = {
    url,
    saveAs: false
  };
  const safeName = sanitizeFilename(suggestedFilename);
  if (safeName) {
    opts.filename = safeName;
  }
  const downloadId = await chrome.downloads.download(opts);
  return downloadId;
}

async function createPopupWindow(url, size, bounds) {
  let targetLeft = bounds && Number.isFinite(bounds.left) ? bounds.left : null;
  let targetTop = bounds && Number.isFinite(bounds.top) ? bounds.top : null;

  try {
    const activeWin = await chrome.windows.getLastFocused();
    if (activeWin && Number.isFinite(activeWin.left) && Number.isFinite(activeWin.width)) {
      targetLeft = Math.round(activeWin.left + (activeWin.width - size.width) / 2);
      targetTop = Math.round(activeWin.top + (activeWin.height - size.height) / 2);
    }
  } catch {}

  const winOpts = {
    url,
    type: "popup",
    state: "normal",
    width: size.width,
    height: size.height,
    focused: true
  };
  if (Number.isFinite(targetLeft) && Number.isFinite(targetTop)) {
    winOpts.left = Math.max(0, Math.round(targetLeft));
    winOpts.top = Math.max(0, Math.round(targetTop));
  }
  const win = await chrome.windows.create(winOpts);
  if (win) {
    try {
      const updateOpts = {
        state: "normal",
        width: size.width,
        height: size.height
      };
      if (Number.isFinite(winOpts.left) && Number.isFinite(winOpts.top)) {
        updateOpts.left = winOpts.left;
        updateOpts.top = winOpts.top;
      }
      await chrome.windows.update(win.id, updateOpts);
    } catch {}
  }
  return win;
}

async function handleDownloadAndOpen(url, suggestedFilename, openerWindowBounds) {
  const downloadId = await startDownload(url, suggestedFilename);
  const openerUrl = chrome.runtime.getURL(
    `opener.html?downloadId=${encodeURIComponent(String(downloadId))}&url=${encodeURIComponent(url)}`
  );

  await createPopupWindow(openerUrl, DOWNLOAD_WIN_SIZE, openerWindowBounds);
  return { ok: true, downloadId };
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== MENU_ID || !info.linkUrl) return;

  if (tab && tab.id) {
    try {
      await chrome.tabs.sendMessage(
        tab.id,
        {
          type: "SHOW_CHOOSER",
          url: info.linkUrl,
          filename: ""
        },
        { frameId: 0 }
      );
      return;
    } catch {
      // Tab may not have content script (e.g., opened before install); fall back to chooser popup window.
    }
  }

  const chooserUrl = chrome.runtime.getURL(
    `opener.html?mode=choose&url=${encodeURIComponent(info.linkUrl)}`
  );
  await createPopupWindow(chooserUrl, CHOOSE_WIN_SIZE, null);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;

  (async () => {
    try {
      if (message.type === "OPEN_IN_CHROME") {
        const res = await handleOpenInChrome(message.url, sender.tab);
        sendResponse(res);
      } else if (message.type === "DOWNLOAD_ONLY") {
        const downloadId = await startDownload(message.url, message.filename);
        sendResponse({ ok: true, downloadId });
      } else if (message.type === "DOWNLOAD_AND_OPEN") {
        const res = await handleDownloadAndOpen(
          message.url,
          message.filename,
          message.windowBounds
        );
        sendResponse(res);
      } else if (message.type === "SYNC_DEFAULT_VIEWER") {
        syncDefaultPdfApp((res) => sendResponse(res));
        return;
      } else {
        sendResponse({ ok: false, error: "Unknown message type" });
      }
    } catch (err) {
      sendResponse({
        ok: false,
        error: err && err.message ? err.message : String(err)
      });
    }
  })();

  return true;
});
