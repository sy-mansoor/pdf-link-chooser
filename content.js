(() => {
  const DEFAULT_SETTINGS = {
    enabled: true,
    matchPdfPathSegment: true,
    openInNewTab: true,
    rememberedChoicesBySite: {},
    pdfAppName: "",
    autoCloseSeconds: 10
  };

  let settings = { ...DEFAULT_SETTINGS };
  let activeHost = null;
  let activeCleanup = null;

  chrome.storage.local.get(DEFAULT_SETTINGS, (stored) => {
    if (!chrome.runtime.lastError && stored) {
      settings = { ...DEFAULT_SETTINGS, ...stored };
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    for (const [key, change] of Object.entries(changes)) {
      if (key in DEFAULT_SETTINGS) {
        settings[key] = change.newValue;
      }
    }
  });

  function findAnchorFromEvent(e) {
    if (typeof e.composedPath === "function") {
      for (const node of e.composedPath()) {
        if (node && node.tagName === "A" && node.hasAttribute("href")) {
          return node;
        }
      }
    }
    let el = e.target;
    while (el && el !== document) {
      if (el.tagName === "A" && el.hasAttribute("href")) return el;
      el = el.parentElement;
    }
    return null;
  }

  function isPdfLink(anchor) {
    if (!anchor) return false;
    const rawHref = anchor.getAttribute("href");
    if (!rawHref) return false;

    let url;
    try {
      url = new URL(anchor.href, window.location.href);
    } catch {
      return false;
    }

    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return false;
    }

    if (
      url.origin === window.location.origin &&
      url.pathname === window.location.pathname &&
      url.search === window.location.search &&
      url.hash
    ) {
      return false;
    }

    const typeAttr = (anchor.getAttribute("type") || "").toLowerCase().trim();
    if (typeAttr === "application/pdf") return true;

    const downloadAttr = (anchor.getAttribute("download") || "").toLowerCase().trim();
    if (downloadAttr.endsWith(".pdf")) return true;

    const pathname = url.pathname.toLowerCase();
    if (pathname.endsWith(".pdf")) return true;

    if (
      /[?&](file|filename|doc|document|url|path|format|download)=[^&#]*\.pdf(?:&|$)/i.test(
        url.search
      )
    ) {
      return true;
    }

    if (settings.matchPdfPathSegment && /\/pdf(\/|$)/i.test(url.pathname)) {
      return true;
    }

    return false;
  }

  function extractDisplayName(urlString, explicitFilename) {
    if (explicitFilename) return explicitFilename;
    try {
      const u = new URL(urlString);
      const last = u.pathname.split("/").filter(Boolean).pop();
      if (last) return decodeURIComponent(last);
      return u.hostname;
    } catch {
      return urlString;
    }
  }

  function createSvgIcon(pathD, size = 20, strokeWidth = 1.75) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("viewBox", size === 16 ? "0 0 16 16" : "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", String(strokeWidth));
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");

    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", pathD);
    svg.appendChild(path);
    return svg;
  }

  function getCenteredPopupBounds() {
    const width = 476;
    const height = 292;
    const left = (window.screenX || 0) + Math.max(0, Math.round((window.outerWidth - width) / 2));
    const top = (window.screenY || 0) + Math.max(0, Math.round((window.outerHeight - height) / 2));
    return { left, top };
  }

  function getSiteKey() {
    if (window.location.protocol === "file:") return "local-files";
    return (window.location.host || window.location.hostname || "").toLowerCase();
  }

  function runAction(choiceId, url, explicitFilename, rememberChecked, callbacks) {
    const siteKey = getSiteKey();
    try {
      if (rememberChecked && siteKey) {
        chrome.storage.local.get({ rememberedChoicesBySite: {} }, (stored) => {
          if (chrome.runtime.lastError) return;
          const currentMap =
            stored && stored.rememberedChoicesBySite && typeof stored.rememberedChoicesBySite === "object"
              ? stored.rememberedChoicesBySite
              : {};
          const nextMap = { ...currentMap, [siteKey]: choiceId };
          settings.rememberedChoicesBySite = nextMap;
          chrome.storage.local.set({ rememberedChoicesBySite: nextMap });
        });
      }

      if (choiceId === "open") {
        chrome.runtime.sendMessage({ type: "OPEN_IN_CHROME", url }, (resp) => {
          if (chrome.runtime.lastError || !resp || !resp.ok) {
            callbacks?.onError?.(
              chrome.runtime.lastError?.message || resp?.error || "Could not open PDF."
            );
            return;
          }
          callbacks?.onSuccess?.("open");
        });
      } else if (choiceId === "save") {
        chrome.runtime.sendMessage(
          { type: "DOWNLOAD_ONLY", url, filename: explicitFilename },
          (resp) => {
            if (chrome.runtime.lastError || !resp || !resp.ok) {
              callbacks?.onError?.(
                chrome.runtime.lastError?.message || resp?.error || "Download failed."
              );
              return;
            }
            callbacks?.onSuccess?.("save");
          }
        );
      } else if (choiceId === "app") {
        chrome.runtime.sendMessage(
          {
            type: "DOWNLOAD_AND_OPEN",
            url,
            filename: explicitFilename,
            windowBounds: getCenteredPopupBounds()
          },
          (resp) => {
            if (chrome.runtime.lastError || !resp || !resp.ok) {
              callbacks?.onError?.(
                chrome.runtime.lastError?.message || resp?.error || "Download failed."
              );
              return;
            }
            callbacks?.onSuccess?.("app");
          }
        );
      }
    } catch (err) {
      callbacks?.onError?.(
        err && err.message ? `${err.message} (refresh the tab and try again)` : "Extension context invalidated. Refresh the tab."
      );
    }
  }

  function closeChooser() {
    if (activeCleanup) {
      activeCleanup();
      activeCleanup = null;
    }
    if (activeHost && activeHost.parentNode) {
      activeHost.parentNode.removeChild(activeHost);
    }
    activeHost = null;
  }

  function freezeBackground(host) {
    const docEl = document.documentElement;
    const body = document.body;
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const scrollbarWidth = Math.max(0, window.innerWidth - docEl.clientWidth);
    const prevDocOverflow = docEl.style.overflow;
    const prevDocPaddingRight = docEl.style.paddingRight;
    const prevBodyOverflow = body ? body.style.overflow : "";

    docEl.style.overflow = "hidden";
    if (scrollbarWidth > 0) {
      const computedPad = parseFloat(window.getComputedStyle(docEl).paddingRight) || 0;
      docEl.style.paddingRight = `${computedPad + scrollbarWidth}px`;
    }
    if (body) {
      body.style.overflow = "hidden";
    }

    const blockScrollEvent = (ev) => {
      if (ev.composedPath().includes(host)) return;
      ev.preventDefault();
      ev.stopPropagation();
    };

    const blockPointerEvent = (ev) => {
      if (ev.composedPath().includes(host)) return;
      ev.preventDefault();
      ev.stopPropagation();
    };

    window.addEventListener("wheel", blockScrollEvent, { capture: true, passive: false });
    window.addEventListener("touchmove", blockScrollEvent, { capture: true, passive: false });
    window.addEventListener("mousedown", blockPointerEvent, true);
    window.addEventListener("pointerdown", blockPointerEvent, true);

    return () => {
      window.removeEventListener("wheel", blockScrollEvent, true);
      window.removeEventListener("touchmove", blockScrollEvent, true);
      window.removeEventListener("mousedown", blockPointerEvent, true);
      window.removeEventListener("pointerdown", blockPointerEvent, true);

      docEl.style.overflow = prevDocOverflow;
      docEl.style.paddingRight = prevDocPaddingRight;
      if (body) {
        body.style.overflow = prevBodyOverflow;
      }
      if (prevFocus && typeof prevFocus.focus === "function") {
        try {
          prevFocus.focus({ preventScroll: true });
        } catch {
          // Ignore focus restore errors.
        }
      }
    };
  }

  function showChooser(url, explicitFilename) {
    closeChooser();

    const mountTarget = document.body || document.documentElement;
    if (!mountTarget) return;

    const host = document.createElement("div");
    host.id = "pdf-link-chooser-host";
    host.style.cssText =
      "position:fixed;inset:0;z-index:2147483647;pointer-events:auto;";

    const unfreeze = freezeBackground(host);
    const shadow = host.attachShadow({ mode: "closed" });

    const appLabel = (settings.pdfAppName || "").trim();
    const appHint = appLabel
      ? `Open the PDF in ${appLabel}`
      : "Open the PDF in your default PDF app";

    const style = document.createElement("style");
    style.textContent = `
      :host {
        all: initial;
        --card: #15181E;
        --line: #2A2F39;
        --key-line: #3A414E;
        --text: #F2F4F7;
        --muted: #A4ADBB;
        --accent: #6AA6FF;
        --sel: #1C2738;
        --icon: #232833;
        --on-accent: #0B1220;
        --ok-bg: rgba(76, 203, 127, 0.14);
        --ok-text: #4CCB7F;
        --err-bg: rgba(255, 138, 128, 0.14);
        --err-text: #FF8A80;
      }
      @media (prefers-color-scheme: light) {
        :host {
          --card: #FFFFFF;
          --line: #E4E7EC;
          --key-line: #D0D5DD;
          --text: #141821;
          --muted: #556070;
          --accent: #1D5FD1;
          --sel: #EDF3FE;
          --icon: #F0F2F5;
          --on-accent: #FFFFFF;
          --ok-bg: rgba(23, 121, 74, 0.10);
          --ok-text: #17794A;
          --err-bg: rgba(179, 38, 30, 0.10);
          --err-text: #B3261E;
        }
      }
      * {
        box-sizing: border-box;
        font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }
      .backdrop {
        position: fixed;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 16px;
        background: rgba(15, 23, 42, 0.48);
        backdrop-filter: blur(3px);
        -webkit-backdrop-filter: blur(3px);
      }
      .card {
        width: 380px;
        max-width: 100%;
        background: var(--card);
        border: 1px solid var(--line);
        border-radius: 16px;
        box-shadow: 0 20px 48px rgba(0, 0, 0, 0.28);
        overflow: hidden;
        color: var(--text);
        animation: popIn 130ms ease-out;
      }
      @keyframes popIn {
        from { opacity: 0; transform: translateY(-6px) scale(0.98); }
        to { opacity: 1; transform: translateY(0) scale(1); }
      }
      .header {
        display: flex;
        align-items: center;
        gap: 12px;
        padding: 16px;
        border-bottom: 1px solid var(--line);
      }
      .pdf-badge {
        width: 40px;
        height: 44px;
        flex: none;
        border-radius: 8px;
        background: #C4302B;
        color: #FFFFFF;
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.3px;
      }
      .title-col {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 2px;
      }
      .filename {
        font-size: 15px;
        font-weight: 600;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .subtitle {
        font-size: 12px;
        color: var(--muted);
      }
      .close-btn {
        width: 44px;
        height: 44px;
        flex: none;
        display: flex;
        align-items: center;
        justify-content: center;
        border: 0;
        border-radius: 10px;
        background: transparent;
        color: var(--muted);
        cursor: pointer;
        transition: background 120ms ease, color 120ms ease;
      }
      .close-btn:hover, .close-btn:focus-visible {
        background: var(--icon);
        color: var(--text);
        outline: none;
      }
      .options {
        display: flex;
        flex-direction: column;
        gap: 4px;
        padding: 8px;
      }
      .option-btn {
        display: flex;
        align-items: center;
        gap: 12px;
        width: 100%;
        padding: 12px;
        text-align: left;
        font-family: inherit;
        color: var(--text);
        background: transparent;
        border: 1px solid transparent;
        border-radius: 12px;
        cursor: pointer;
        transition: background 120ms ease, border-color 120ms ease;
      }
      .option-btn.active {
        background: var(--sel);
        border-color: var(--accent);
      }
      .option-btn:focus-visible {
        outline: none;
      }
      .option-btn:disabled {
        opacity: 0.6;
        cursor: wait;
      }
      .opt-icon {
        width: 40px;
        height: 40px;
        flex: none;
        border-radius: 10px;
        display: flex;
        align-items: center;
        justify-content: center;
        background: var(--icon);
        color: var(--text);
        transition: background 120ms ease, color 120ms ease;
      }
      .option-btn.active .opt-icon {
        background: var(--accent);
        color: var(--on-accent);
      }
      .opt-text {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 2px;
      }
      .opt-title {
        font-size: 14px;
        font-weight: 600;
      }
      .opt-hint {
        font-size: 12px;
        color: var(--muted);
      }
      .opt-key {
        width: 24px;
        height: 24px;
        flex: none;
        border-radius: 6px;
        border: 1px solid var(--key-line);
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 12px;
        font-weight: 500;
        color: var(--muted);
      }
      .status {
        margin: 0 12px 8px;
        padding: 8px 10px;
        border-radius: 8px;
        font-size: 12px;
        font-weight: 500;
        display: none;
      }
      .status.ok {
        display: block;
        background: var(--ok-bg);
        color: var(--ok-text);
      }
      .status.error {
        display: block;
        background: var(--err-bg);
        color: var(--err-text);
      }
      .footer {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 0 16px;
        border-top: 1px solid var(--line);
        font-size: 12px;
        color: var(--muted);
      }
      .remember-label {
        display: flex;
        align-items: center;
        gap: 8px;
        min-height: 48px;
        cursor: pointer;
        user-select: none;
      }
      .remember-label input {
        width: 16px;
        height: 16px;
        margin: 0;
        accent-color: var(--accent);
        cursor: pointer;
      }
    `;

    const backdrop = document.createElement("div");
    backdrop.className = "backdrop";

    const card = document.createElement("div");
    card.className = "card";
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    card.setAttribute("aria-label", "Choose how to open this PDF");

    // Header
    const header = document.createElement("div");
    header.className = "header";

    const badge = document.createElement("div");
    badge.className = "pdf-badge";
    badge.textContent = "PDF";

    const titleCol = document.createElement("div");
    titleCol.className = "title-col";

    const nameEl = document.createElement("div");
    nameEl.className = "filename";
    nameEl.textContent = extractDisplayName(url, explicitFilename);
    nameEl.title = url;

    const subtitleEl = document.createElement("div");
    subtitleEl.className = "subtitle";
    subtitleEl.textContent = "How do you want to open it?";

    titleCol.append(nameEl, subtitleEl);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "close-btn";
    closeBtn.setAttribute("aria-label", "Close");
    closeBtn.appendChild(createSvgIcon("M3 3l10 10M13 3L3 13", 16, 1.75));
    closeBtn.addEventListener("click", closeChooser);

    header.append(badge, titleCol, closeBtn);

    // Options
    const optionsWrap = document.createElement("div");
    optionsWrap.className = "options";

    const statusEl = document.createElement("div");
    statusEl.className = "status";

    // Footer
    const footer = document.createElement("div");
    footer.className = "footer";

    const rememberLabel = document.createElement("label");
    rememberLabel.className = "remember-label";

    const rememberInput = document.createElement("input");
    rememberInput.type = "checkbox";

    const rememberSpan = document.createElement("span");
    const siteKey = getSiteKey();
    rememberSpan.textContent = "Remember for this site";
    if (siteKey) {
      rememberLabel.title = `Remember this choice on ${siteKey}`;
    }

    rememberLabel.append(rememberInput, rememberSpan);

    const escHint = document.createElement("span");
    escHint.textContent = "Esc to close";

    footer.append(rememberLabel, escHint);

    const specs = [
      {
        id: "open",
        key: "1",
        title: "Open in Chrome",
        hint: "View in a browser tab",
        icon: "M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"
      },
      {
        id: "save",
        key: "2",
        title: "Download only",
        hint: "Save the file without opening it",
        icon: "M12 4v11M7 10l5 5 5-5M5 20h14"
      },
      {
        id: "app",
        key: "3",
        title: "Download and open",
        hint: appHint,
        icon: "M14 3H7a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V7zM14 3v4h4M12 11v6M9 14l3 3 3-3"
      }
    ];

    let activeIndex = 0;
    let isBusy = false;
    const optionButtons = [];

    function setActiveIndex(idx) {
      activeIndex = (idx + optionButtons.length) % optionButtons.length;
      optionButtons.forEach((btn, i) => {
        const on = i === activeIndex;
        btn.classList.toggle("active", on);
        btn.setAttribute("aria-pressed", on ? "true" : "false");
      });
    }

    function triggerOption(index) {
      if (isBusy) return;
      isBusy = true;
      setActiveIndex(index);
      optionButtons.forEach((b) => {
        b.disabled = true;
      });

      const spec = specs[index];
      runAction(spec.id, url, explicitFilename, rememberInput.checked, {
        onSuccess(choiceId) {
          if (choiceId === "save") {
            statusEl.textContent = "Download started.";
            statusEl.className = "status ok";
            setTimeout(closeChooser, 800);
          } else {
            closeChooser();
          }
        },
        onError(errMsg) {
          isBusy = false;
          optionButtons.forEach((b) => {
            b.disabled = false;
          });
          statusEl.textContent = errMsg;
          statusEl.className = "status error";
        }
      });
    }

    specs.forEach((spec, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "option-btn";

      const iconWrap = document.createElement("span");
      iconWrap.className = "opt-icon";
      iconWrap.appendChild(createSvgIcon(spec.icon, 20, 1.75));

      const textWrap = document.createElement("span");
      textWrap.className = "opt-text";

      const titleSpan = document.createElement("span");
      titleSpan.className = "opt-title";
      titleSpan.textContent = spec.title;

      const hintSpan = document.createElement("span");
      hintSpan.className = "opt-hint";
      hintSpan.textContent = spec.hint;

      textWrap.append(titleSpan, hintSpan);

      const keySpan = document.createElement("span");
      keySpan.className = "opt-key";
      keySpan.textContent = spec.key;

      btn.append(iconWrap, textWrap, keySpan);

      btn.addEventListener("mouseenter", () => setActiveIndex(idx));
      btn.addEventListener("focus", () => setActiveIndex(idx));
      btn.addEventListener("click", () => triggerOption(idx));

      optionButtons.push(btn);
      optionsWrap.appendChild(btn);
    });

    setActiveIndex(0);

    card.append(header, optionsWrap, statusEl, footer);
    backdrop.appendChild(card);
    shadow.append(style, backdrop);

    backdrop.addEventListener("click", (ev) => {
      if (ev.target === backdrop) {
        closeChooser();
      }
    });

    const focusables = [...optionButtons, rememberInput, closeBtn];

    const onKeyDown = (ev) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        closeChooser();
        return;
      }
      if (ev.key === "1") {
        ev.preventDefault();
        ev.stopPropagation();
        triggerOption(0);
        return;
      }
      if (ev.key === "2") {
        ev.preventDefault();
        ev.stopPropagation();
        triggerOption(1);
        return;
      }
      if (ev.key === "3") {
        ev.preventDefault();
        ev.stopPropagation();
        triggerOption(2);
        return;
      }
      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        ev.stopPropagation();
        const next = (activeIndex + 1) % optionButtons.length;
        setActiveIndex(next);
        optionButtons[next].focus();
        return;
      }
      if (ev.key === "ArrowUp") {
        ev.preventDefault();
        ev.stopPropagation();
        const prev = (activeIndex - 1 + optionButtons.length) % optionButtons.length;
        setActiveIndex(prev);
        optionButtons[prev].focus();
        return;
      }
      if (ev.key === "PageDown" || ev.key === "PageUp" || ev.key === "Home" || ev.key === "End") {
        ev.preventDefault();
        ev.stopPropagation();
        return;
      }
      if (ev.key === " " && !ev.composedPath().includes(host)) {
        ev.preventDefault();
        ev.stopPropagation();
        return;
      }
      if (ev.key === "Tab") {
        ev.preventDefault();
        ev.stopPropagation();
        const currentEl = shadow.activeElement;
        const curIdx = focusables.indexOf(currentEl);
        const dir = ev.shiftKey ? -1 : 1;
        const nextIdx =
          curIdx === -1
            ? 0
            : (curIdx + dir + focusables.length) % focusables.length;
        focusables[nextIdx].focus();
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    activeCleanup = () => {
      window.removeEventListener("keydown", onKeyDown, true);
      unfreeze();
    };

    mountTarget.appendChild(host);
    activeHost = host;
    optionButtons[0].focus({ preventScroll: true });
  }

  document.addEventListener(
    "click",
    (e) => {
      if (!settings.enabled) return;
      if (e.button !== 0) return;
      if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      if (activeHost && e.composedPath().includes(activeHost)) return;

      const anchor = findAnchorFromEvent(e);
      if (!isPdfLink(anchor)) return;

      e.preventDefault();
      e.stopPropagation();
      if (typeof e.stopImmediatePropagation === "function") {
        e.stopImmediatePropagation();
      }

      const explicitFilename = (anchor.getAttribute("download") || "").trim();
      const siteKey = getSiteKey();
      const map = settings.rememberedChoicesBySite;
      const remembered =
        siteKey && map && typeof map === "object" ? map[siteKey] : "";

      if (remembered === "open" || remembered === "save" || remembered === "app") {
        runAction(remembered, anchor.href, explicitFilename, false);
        return;
      }

      showChooser(anchor.href, explicitFilename);
    },
    true
  );

  chrome.runtime.onMessage.addListener((message) => {
    if (!message || message.type !== "SHOW_CHOOSER" || !message.url) return;
    showChooser(message.url, message.filename || "");
  });
})();
