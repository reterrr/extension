import {
  buildDurableSelectors,
  buildCapturedSelectorVersion,
  selectionContainer,
  type DurableSelectorSet,
} from "./durable-selector";
import { runExtractionRules } from "./extraction-runner";
import { createDOMSelectorRuntime } from "../../packages/monitoring-agent/src/content/selector-resolver";
import { readSelectionFromDocument } from "./selection-fallback";
import {
  isPickerRequest,
  isPickerSelectionRequest,
  type PickerPortMessage,
  type PickerRpcValue,
  type PickerSelectionResponse,
} from "../shared/messaging/picker";
import { selectorColor } from "../shared/selectorPalette";
import {
  createRemoteFileSourceCandidate,
  sourceFileTypeFromHint,
  sourceFileTypeFromUrl,
} from "../shared/sources/remoteFile";
import type {
  AttributeExtraction,
  SupportedExtractionAttribute,
} from "../shared/types/extraction";
import type {
  ElementExtractionCandidate,
  ElementExtractionCandidateOption,
} from "../shared/types/picker";

if (!globalThis.__burbotPickerLoaded) {
  globalThis.__burbotPickerLoaded = true;

  const C = BurbotCore;

  function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  function fileLinkContextHint(link: HTMLAnchorElement): string {
    const scope =
      link.closest("li,tr,td,div,p,section,article") ?? link.parentElement;
    const image = scope?.querySelector("img");
    return [
      link.type,
      link.download,
      link.title,
      link.getAttribute("aria-label"),
      scope?.getAttribute("class"),
      scope?.getAttribute("data-type"),
      image?.getAttribute("src"),
      image?.getAttribute("alt"),
      image?.getAttribute("title"),
    ]
      .filter((value): value is string => Boolean(value))
      .join(" ");
  }

  function fileLinkNameHint(link: HTMLAnchorElement): string {
    return (
      link.download ||
      link.title ||
      link.getAttribute("aria-label") ||
      link.textContent ||
      ""
    ).trim();
  }

  function fileLinkTypeHint(link: HTMLAnchorElement) {
    return sourceFileTypeFromHint(fileLinkContextHint(link));
  }

  function isLikelyRemoteFileLink(link: HTMLAnchorElement): boolean {
    if (sourceFileTypeFromUrl(link.href) || fileLinkTypeHint(link)) return true;
    if (link.hasAttribute("download")) return true;

    try {
      const url = new URL(link.href);
      if (url.protocol !== "http:" && url.protocol !== "https:") return false;
      return /\/(?:download|downloads|pobierz|plik|file|attachment|document)(?:\/|$)/i.test(
        url.pathname,
      );
    } catch {
      return false;
    }
  }

  function candidateFor(
    element: Element | null,
    range?: Range,
  ): ElementExtractionCandidate {
    if (!element || element.getRootNode() !== document) {
      throw new Error("Shadow DOM is not supported in this version.");
    }

    if (
      element.closest(
        'input,textarea,select,[contenteditable]:not([contenteditable="false"])',
      )
    ) {
      throw new Error("Choose page content outside editable controls.");
    }

    let selectors: DurableSelectorSet;
    let quoteOnly = false;
    try {
      selectors = buildDurableSelectors(element);
    } catch (error) {
      if (!range) throw error;

      // A text selection already has a durable quote (exact/prefix/suffix).
      // Do not reject it only because the surrounding DOM is a repeated card
      // with no unique CSS selector. "body" is only a compatibility container;
      // extraction/highlighting still resolves the exact quote.
      selectors = { primary: "body", fallbacks: [] };
      quoteOnly = true;
    }

    const options: ElementExtractionCandidateOption[] = [];
    const full = C.clean(element.textContent);
    const exact = range ? C.clean(range.toString()) : null;
    if (range && !exact)
      throw new Error("Select nonempty text or pick the intended element.");

    if (range && exact) {
      const preceding = document.createRange();

      preceding.selectNodeContents(element);
      preceding.setEnd(range.startContainer, range.startOffset);

      const before = C.clean(preceding.toString());
      const positions = C.occurrences(full, exact).filter(
        (index) => C.clean(full.slice(0, index)) === before,
      );

      if (positions.length !== 1) {
        throw new Error("Could not anchor the selection. Pick its whole element.");
      }

      const start = positions[0];
      const end = start + exact.length;
      const quote = {
        exact,
        prefix: full.slice(Math.max(0, start - 60), start),
        suffix: full.slice(end, end + 60),
      };

      options.push({
        label: "Exact selected text",
        raw: exact,
        extraction: { type: "selection", quote },
      });
    }

    const wholeTarget = !element.matches("html,head,body") &&
      (!range || (exact === full &&
        !element.querySelector("article,section,div,p,li,dt,dd,td,th")));
    if (!quoteOnly && wholeTarget && full) {
      options.push({
        label: "Current element text (dynamic)",
        raw: full,
        extraction: { type: "text" },
      });
    }

    if (!quoteOnly) {
      const attributes: SupportedExtractionAttribute[] = [
        "href",
        "src",
        "datetime",
        "title",
        "alt",
        "content",
      ];

      for (const attribute of attributes) {
        try {
          const extraction: AttributeExtraction = { type: "attribute", attribute };
          const raw = C.readElement(element, extraction);

          if (raw) {
            options.push({
              label: `Attribute: ${attribute}`,
              raw,
              extraction,
            });
          }
        } catch {
          // Missing/unsupported attributes are simply omitted from the UI options.
        }
      }
    }

    const verifiedOptions: ElementExtractionCandidateOption[] = [];
    for (const option of options.filter((item) => item.raw.length <= 100000)) {
      try {
        verifiedOptions.push({
          ...option,
          selectorVersion: buildCapturedSelectorVersion(
            element, selectors, option.extraction, option.raw,
            option.extraction.type === "selection" ? range : undefined,
            true,
          ),
        });
      } catch {
        // Another extraction option (for example an attribute) may still work.
      }
    }
    if (!verifiedOptions.length) throw new Error("No extraction option could be verified on the current DOM.");

    return {
      pageUrl: location.href,
      selector: selectors.primary,
      ...(selectors.fallbacks.length
        ? { selectorFallbacks: selectors.fallbacks }
        : {}),
      options: verifiedOptions,
    };
  }

  let lastSelection: ElementExtractionCandidate | null = null;

  function selectionCandidate(): ElementExtractionCandidate {
    const selection = window.getSelection();

    if (selection && !selection.isCollapsed && selection.rangeCount) {
      const range = selection.getRangeAt(0);
      lastSelection = candidateFor(selectionContainer(range), range);
    }

    if (!lastSelection || lastSelection.pageUrl !== location.href) {
      throw new Error("Select text on this page first.");
    }

    return lastSelection;
  }

  document.addEventListener(
    "contextmenu",
    () => {
      try {
        selectionCandidate();
      } catch {
        // Context-menu creation is best-effort; the background validates the result.
      }
    },
    true,
  );

  browser.runtime.onMessage.addListener((message: unknown) => {
    if (!isPickerSelectionRequest(message)) return undefined;

    try {
      const response: PickerSelectionResponse = {
        ok: true,
        value: selectionCandidate(),
      };
      return Promise.resolve(response);
    } catch (error) {
      const response: PickerSelectionResponse = {
        ok: false,
        error: errorMessage(error),
      };
      return Promise.resolve(response);
    }
  });

  // Only one picker is allowed to own page-level mouse/keyboard listeners at a
  // time. The workspace and the file-source UI use separate runtime ports, and
  // previously each connection installed its own permanent document listeners.
  // A leaked/stale port therefore multiplied pointer handlers indefinitely.
  let stopActiveInteractiveSession: (() => void) | null = null;
  let selectionPort: browser.runtime.Port | null = null;
  let selectionSender: ((candidate: ElementExtractionCandidate) => void) | null = null;
  let selectionTimer: ReturnType<typeof setTimeout> | undefined;

  function scheduleSelectionCapture(): void {
    if (!selectionSender || stopActiveInteractiveSession) return;
    if (selectionTimer !== undefined) clearTimeout(selectionTimer);
    selectionTimer = setTimeout(() => {
      selectionTimer = undefined;
      if (!selectionSender || stopActiveInteractiveSession) return;

      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || !selection.rangeCount) return;

      try {
        const candidate = selectionCandidate();
        if (candidate.options.length) selectionSender(candidate);
      } catch {
        // Explicit SELECTION RPC will surface a useful error if needed.
      }
    }, 0);
  }

  // Keep automatic selected-text capture, but install these listeners only once
  // for the whole content runtime instead of once per connected picker port.
  document.addEventListener("pointerup", scheduleSelectionCapture);
  document.addEventListener("keyup", scheduleSelectionCapture);

  browser.runtime.onConnect.addListener((port) => {
    if (!["burbot-picker", "burbot-file-picker"].includes(port.name)) return;

    let picking = false;
    let filePicking = false;
    let overlay: HTMLDivElement | null = null;
    let listenersAttached = false;

    const send = (message: PickerPortMessage): void => {
      try {
        port.postMessage(message);
      } catch {
        // The side panel can disappear while a page event is being handled.
      }
    };

    if (port.name === "burbot-picker") {
      selectionPort = port;
      selectionSender = (candidate) => send({ event: "CAPTURE", candidate });
    }

    function draw(event: PointerEvent): void {
      if (!picking || !overlay || !(event.target instanceof Element)) return;

      const target = filePicking
        ? event.target.closest("a[href]") ?? event.target
        : event.target;
      const rect = target.getBoundingClientRect();

      if (filePicking) {
        const link =
          target instanceof HTMLAnchorElement
            ? target
            : target.closest("a[href]");
        const supported =
          link instanceof HTMLAnchorElement && isLikelyRemoteFileLink(link);
        overlay.style.borderColor = supported ? "#2f7659" : "#b78024";
        overlay.style.background = supported ? "#2f765924" : "#b780241a";
      } else {
        try {
          const color = selectorColor(buildDurableSelectors(target).primary);
          overlay.style.borderColor = color.border;
          overlay.style.background = color.fill;
        } catch {
          // Keep the default pastel picker color until a selector can be built.
        }
      }

      Object.assign(overlay.style, {
        top: `${rect.top}px`,
        left: `${rect.left}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
      });
    }

    function block(event: Event): void {
      if (!picking) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }

    function fail(error: unknown): void {
      send({ event: "ERROR", error: errorMessage(error) });
    }

    function click(event: MouseEvent): void {
      if (!picking) return;

      block(event);
      const element = event.target instanceof Element ? event.target : null;

      if (filePicking) {
        try {
          const link = element?.closest("a[href]");
          if (!(link instanceof HTMLAnchorElement)) {
            throw new Error("Kliknij link do pliku lub dokumentu.");
          }
          if (!isLikelyRemoteFileLink(link)) {
            throw new Error(
              "Ten link nie wygląda jak plik. Wybierz link pobierania, załącznik lub dokument.",
            );
          }
          const file = createRemoteFileSourceCandidate(
            link.href,
            location.href,
            fileLinkNameHint(link),
            fileLinkTypeHint(link),
          );
          // File Add Mode is persistent: capture the file but keep the picker
          // session, overlay and event listeners active for the next file.
          send({ event: "FILE_CAPTURE", file });
        } catch (error) {
          fail(error);
        }
        return;
      }

      stop();
      try {
        const candidate = candidateFor(element);

        if (!candidate.options.length) {
          throw new Error("This element has no usable text or attribute.");
        }

        send({ event: "CAPTURE", candidate });
      } catch (error) {
        fail(error);
      }
    }

    function key(event: KeyboardEvent): void {
      if (picking && event.key === "Escape") {
        block(event);
        stop();
      }
    }

    function attachInteractionListeners(): void {
      if (listenersAttached) return;
      listenersAttached = true;
      document.addEventListener("pointermove", draw, true);
      document.addEventListener("pointerdown", block, true);
      document.addEventListener("pointerup", block, true);
      document.addEventListener("click", click, true);
      document.addEventListener("keydown", key, true);
    }

    function detachInteractionListeners(): void {
      if (!listenersAttached) return;
      listenersAttached = false;
      document.removeEventListener("pointermove", draw, true);
      document.removeEventListener("pointerdown", block, true);
      document.removeEventListener("pointerup", block, true);
      document.removeEventListener("click", click, true);
      document.removeEventListener("keydown", key, true);
    }

    function stop(notifyMode = true): void {
      const wasInteractive = picking || listenersAttached || overlay !== null;
      picking = false;
      filePicking = false;
      overlay?.remove();
      overlay = null;
      detachInteractionListeners();
      if (stopActiveInteractiveSession === stop) {
        stopActiveInteractiveSession = null;
      }
      if (notifyMode && wasInteractive) {
        send({ event: "MODE", picking: false });
      }
    }

    function start(fileMode: boolean): void {
      if (
        stopActiveInteractiveSession &&
        stopActiveInteractiveSession !== stop
      ) {
        stopActiveInteractiveSession();
      }

      // Reset this port without announcing MODE=false. Announcing a stop here
      // made the sidepanel interpret every PICK_FILE start as an Esc/exit.
      stop(false);
      picking = true;
      filePicking = fileMode;
      overlay = document.createElement("div");
      overlay.dataset.burbotPicker = "true";
      overlay.style.cssText =
        "position:fixed;pointer-events:none;z-index:2147483647;" +
        "box-sizing:border-box;border-radius:4px;border:2px solid #6f98bd;" +
        "background:#6f98bd24;box-shadow:0 0 0 1px #ffffffaa inset;";
      document.documentElement.append(overlay);
      attachInteractionListeners();
      stopActiveInteractiveSession = stop;
      send({ event: "MODE", picking: true });
    }

    port.onMessage.addListener((message: unknown) => {
      if (!isPickerRequest(message)) return;

      try {
        let value: PickerRpcValue;

        switch (message.op) {
          case "PICK":
            start(false);
            value = true;
            break;

          case "PICK_FILE":
            start(true);
            value = true;
            break;

          case "STOP":
            stop();
            value = true;
            break;

          case "RUN":
            value = runExtractionRules(message.rules, {
              pageUrl: location.href,
              selectorRuntime: createDOMSelectorRuntime(document),
              selectAll: (selector) => Array.from(document.querySelectorAll(selector)),
              readElement: (element, extraction) =>
                C.readElement(element, extraction),
              readSelectionFromPage: readSelectionFromDocument,
            });
            break;

          // Saved selector rendering has a dedicated content runtime now. Keep
          // this for backward compatibility with an older sidepanel build.
          case "SHOW_SELECTORS":
            value = true;
            break;

          case "URL":
            value = location.href;
            break;

          case "SELECTION":
            value = selectionCandidate();
            break;
        }

        send({ id: message.id, ok: true, value });
      } catch (error) {
        send({ id: message.id, ok: false, error: errorMessage(error) });
      }
    });

    port.onDisconnect.addListener(() => {
      stop();
      if (selectionPort === port) {
        selectionPort = null;
        selectionSender = null;
        if (selectionTimer !== undefined) {
          clearTimeout(selectionTimer);
          selectionTimer = undefined;
        }
      }
    });
  });
}

export {};
