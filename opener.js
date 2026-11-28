const params = new URLSearchParams(window.location.search);
const mode = params.get("mode") || "open";
let targetUrl = params.get("url") || "";
let currentDownloadId = params.has("downloadId")
  ? Number(params.get("downloadId"))
  : null;

// Ensure window opens in normal (compact) popup size and centered
try {
  chrome.windows.getCurrent((win) => {
    if (!win) return;
    const width = mode === "choose" ? 420 : 476;
    const height = mode === "choose" ? 340 : 292;
    const screenW = window.screen.availWidth || window.screen.width || 1920;
    const screenH = window.screen.availHeight || window.screen.height || 1080;
    const screenL = window.screen.availLeft || 0;
    const screenT = window.screen.availTop || 0;

    const centerX = Math.max(0, Math.round(screenL + (screenW - width) / 2));
    const centerY = Math.max(0, Math.round(screenT + (screenH - height) / 2));

    if (win.state === "maximized" || (win.left <= 20 && win.top <= 20)) {
      chrome.windows.update(win.id, {
        state: "normal",
        left: centerX,
        top: centerY,
        width: width,
        height: height
      });
    }
  });
} catch {}

const ICONS = {
  downloading: "M12 4v11M7 10l5 5 5-5M5 20h14",
  done: "M5 13l4 4L19 7",
  failed: "M12 7v6M12 17h.01"
};

const fileTitleEl = document.getElementById("fileTitle");
const statusRowEl = document.getElementById("statusRow");
const statusPathEl = document.getElementById("statusPath");
const statusTextEl = document.getElementById("statusText");
const handlerPillEl = document.getElementById("handlerPill");
const handlerNameEl = document.getElementById("handlerName");
const progressFillEl = document.getElementById("progressFill");
const downloadViewEl = document.getElementById("downloadView");
const chooseViewEl = document.getElementById("chooseView");
const downloadFooterEl = document.getElementById("downloadFooter");
const dismissBtn = document.getElementById("dismissBtn");
const showFolderBtn = document.getElementById("showFolderBtn");
const primaryBtn = document.getElementById("primaryBtn");

const chooseChromeBtn = document.getElementById("chooseChromeBtn");
const chooseDlOnlyBtn = document.getElementById("chooseDlOnlyBtn");
const chooseDlOpenBtn = document.getElementById("chooseDlOpenBtn");
const chooseAppHintEl = document.getElementById("chooseAppHint");

let pdfAppName = "";
let autoCloseSeconds = 10;
let autoCloseTimer = null;
let remainingSeconds = 10;
let currentState = "in_progress";

function startAutoCloseTimer() {
  if (autoCloseTimer) return;
  if (!Number.isFinite(autoCloseSeconds) || autoCloseSeconds <= 0) {
    dismissBtn.textContent = "Close";
    return;
  }
  remainingSeconds = autoCloseSeconds;
  dismissBtn.textContent = `Close (${remainingSeconds}s)`;

  autoCloseTimer = setInterval(() => {
    remainingSeconds--;
    if (remainingSeconds <= 0) {
      clearInterval(autoCloseTimer);
      autoCloseTimer = null;
      window.close();
    } else {
      dismissBtn.textContent = `Close (${remainingSeconds}s)`;
    }
  }, 1000);
}

function cancelAutoCloseTimer() {
  if (autoCloseTimer) {
    clearInterval(autoCloseTimer);
    autoCloseTimer = null;
    dismissBtn.textContent = "Close";
  }
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

function basename(path) {
  if (!path) return "";
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : path;
}

function applyHandlerLabel() {
  const label = pdfAppName.trim();
  handlerNameEl.textContent = label || "Default Windows PDF app (set name in Settings)";
  chooseAppHintEl.textContent = label
    ? `Open the PDF in ${label}`
    : "Open the PDF in your default PDF app";
  if (currentState === "complete") {
    primaryBtn.textContent = label ? `Open in ${label}` : "Open PDF";
  }
}

chrome.storage.local.get({ pdfAppName: "", autoCloseSeconds: 10 }, (stored) => {
  if (!chrome.runtime.lastError && stored) {
    pdfAppName = stored.pdfAppName || "";
    if (typeof stored.autoCloseSeconds === "number") {
      autoCloseSeconds = stored.autoCloseSeconds;
    }
    applyHandlerLabel();
  }
});

// Ensure fresh default viewer from Windows
chrome.runtime.sendMessage({ type: "SYNC_DEFAULT_VIEWER" }, (resp) => {
  if (resp && resp.ok && resp.appName) {
    pdfAppName = resp.appName;
    applyHandlerLabel();
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local") {
    if (changes.pdfAppName) {
      pdfAppName = changes.pdfAppName.newValue || "";
      applyHandlerLabel();
    }
    if (changes.autoCloseSeconds !== undefined) {
      autoCloseSeconds = typeof changes.autoCloseSeconds.newValue === "number" ? changes.autoCloseSeconds.newValue : 10;
    }
  }
});

function setStatusUI(state, text, widthPct, indeterminate = false) {
  currentState = state;
  statusRowEl.classList.remove("done", "failed");
  progressFillEl.classList.remove("done", "failed", "indeterminate");

  if (state === "complete") {
    statusRowEl.classList.add("done");
    statusPathEl.setAttribute("d", ICONS.done);
    progressFillEl.classList.add("done");
    progressFillEl.style.width = "100%";
  } else if (state === "interrupted") {
    statusRowEl.classList.add("failed");
    statusPathEl.setAttribute("d", ICONS.failed);
    progressFillEl.classList.add("failed");
    progressFillEl.style.width = `${widthPct}%`;
  } else {
    statusPathEl.setAttribute("d", ICONS.downloading);
    if (indeterminate) {
      progressFillEl.classList.add("indeterminate");
      progressFillEl.style.width = "";
    } else {
      progressFillEl.style.width = `${widthPct}%`;
    }
  }

  statusTextEl.textContent = text;
}

function applyDownloadItem(item) {
  if (!item) return;
  if (!targetUrl && item.url) targetUrl = item.url;

  const displayName = basename(item.filename) || basename(item.url) || "PDF Document";
  fileTitleEl.textContent = displayName;
  fileTitleEl.title = item.filename || item.url || "";

  if (item.state === "complete") {
    const sizeText = formatBytes(item.fileSize || item.bytesReceived);
    setStatusUI("complete", `Downloaded · ${sizeText}`, 100);
    showFolderBtn.disabled = false;
    primaryBtn.disabled = false;
    applyHandlerLabel();
    primaryBtn.focus();
    startAutoCloseTimer();
  } else if (item.state === "interrupted") {
    const received = item.bytesReceived || 0;
    const total = item.totalBytes || 0;
    const pct = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 50;
    const reason = item.error ? ` (${item.error})` : "";
    setStatusUI("interrupted", `Download failed${reason}`, pct);
    dismissBtn.textContent = "Close";
    showFolderBtn.disabled = true;
    primaryBtn.disabled = !targetUrl;
    primaryBtn.textContent = "Try again";
  } else {
    const received = item.bytesReceived || 0;
    const total = item.totalBytes || 0;
    dismissBtn.textContent = "Cancel";
    showFolderBtn.disabled = true;
    primaryBtn.disabled = true;
    primaryBtn.textContent = pdfAppName.trim() ? `Open in ${pdfAppName.trim()}` : "Open PDF";

    if (total > 0) {
      const pct = Math.min(100, Math.round((received / total) * 100));
      setStatusUI("in_progress", `Downloading · ${pct}%`, pct, false);
    } else {
      setStatusUI("in_progress", `Downloading · ${formatBytes(received)}`, 0, true);
    }
  }
}

function refreshDownload() {
  if (!Number.isInteger(currentDownloadId)) return;
  chrome.downloads.search({ id: currentDownloadId }, (items) => {
    if (chrome.runtime.lastError) {
      setStatusUI("interrupted", chrome.runtime.lastError.message, 0);
      return;
    }
    if (items && items.length > 0) {
      applyDownloadItem(items[0]);
    } else {
      setStatusUI("interrupted", "Download item was not found.", 0);
    }
  });
}

function startWatchDownload(downloadId) {
  currentDownloadId = downloadId;
  downloadViewEl.classList.remove("hidden");
  downloadFooterEl.classList.remove("hidden");
  handlerPillEl.classList.remove("hidden");
  chooseViewEl.classList.add("hidden");
  refreshDownload();
}

chrome.downloads.onChanged.addListener((delta) => {
  if (!Number.isInteger(currentDownloadId) || delta.id !== currentDownloadId) return;
  refreshDownload();
});

function openDownloadedFile(downloadId) {
  chrome.downloads.search({ id: downloadId }, (items) => {
    const item = items && items[0];
    if (item && item.filename) {
      chrome.runtime.sendNativeMessage(
        "com.pdf.opener",
        { filePath: item.filename },
        (response) => {
          if (chrome.runtime.lastError) {
            console.warn(
              "Native helper error, falling back to chrome.downloads.open:",
              chrome.runtime.lastError.message
            );
            chrome.downloads.open(downloadId, () => {
              if (chrome.runtime.lastError) {
                setStatusUI("interrupted", chrome.runtime.lastError.message, 100);
                return;
              }
              window.close();
            });
            return;
          }
          window.close();
        }
      );
    } else {
      chrome.downloads.open(downloadId, () => {
        if (chrome.runtime.lastError) {
          setStatusUI("interrupted", chrome.runtime.lastError.message, 100);
          return;
        }
        window.close();
      });
    }
  });
}

primaryBtn.addEventListener("click", () => {
  cancelAutoCloseTimer();
  if (currentState === "interrupted") {
    if (!targetUrl) return;
    primaryBtn.disabled = true;
    chrome.downloads.download({ url: targetUrl, saveAs: false }, (newId) => {
      if (chrome.runtime.lastError || !newId) {
        setStatusUI(
          "interrupted",
          chrome.runtime.lastError?.message || "Could not restart download.",
          0
        );
        return;
      }
      startWatchDownload(newId);
    });
    return;
  }

  if (!Number.isInteger(currentDownloadId)) return;
  openDownloadedFile(currentDownloadId);
});

showFolderBtn.addEventListener("click", () => {
  cancelAutoCloseTimer();
  if (!Number.isInteger(currentDownloadId)) return;
  chrome.downloads.show(currentDownloadId);
});

dismissBtn.addEventListener("click", () => {
  cancelAutoCloseTimer();
  if (currentState === "in_progress" && Number.isInteger(currentDownloadId)) {
    chrome.downloads.cancel(currentDownloadId, () => window.close());
  } else {
    window.close();
  }
});

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    window.close();
  }
});

if (mode === "choose" && targetUrl) {
  downloadViewEl.classList.add("hidden");
  downloadFooterEl.classList.add("hidden");
  handlerPillEl.classList.add("hidden");
  chooseViewEl.classList.remove("hidden");
  fileTitleEl.textContent = basename(targetUrl.split("?")[0]) || targetUrl;
  fileTitleEl.title = targetUrl;
  statusTextEl.textContent = "How do you want to open it?";

  chooseChromeBtn.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "OPEN_IN_CHROME", url: targetUrl }, () => {
      window.close();
    });
  });

  chooseDlOnlyBtn.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "DOWNLOAD_ONLY", url: targetUrl }, () => {
      window.close();
    });
  });

  chooseDlOpenBtn.addEventListener("click", () => {
    chrome.downloads.download({ url: targetUrl, saveAs: false }, (downloadId) => {
      if (chrome.runtime.lastError || !downloadId) {
        downloadViewEl.classList.remove("hidden");
        downloadFooterEl.classList.remove("hidden");
        chooseViewEl.classList.add("hidden");
        setStatusUI(
          "interrupted",
          chrome.runtime.lastError?.message || "Could not start download.",
          0
        );
        return;
      }
      startWatchDownload(downloadId);
    });
  });
} else if (Number.isInteger(currentDownloadId)) {
  startWatchDownload(currentDownloadId);
} else {
  setStatusUI("interrupted", "No download specified.", 0);
}
