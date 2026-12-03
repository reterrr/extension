import { ensureGeographyCatalog } from "./geographyCatalog";
import { renderSelectorTreeEditor } from "./selectorTreeEditor";
import { validateSelectorTree } from "../../packages/monitoring-agent/src/shared/selectors/validation.js";
import { readWorkspaceState } from "./workspaceData";
import {
  createCapturedExtractionInput,
  createPageUrlCandidate,
} from "../shared/extraction/rules";
import {
  buildGeographySearchIndex,
  compileObjectSearch,
  createObjectSearchDocument,
} from "../shared/search/objectSearch.js";
import {
  aiViewExportFilename,
  createAiViewExport,
} from "../shared/export/aiViewExport.js";
import {
  fundingInheritanceStatus,
  fundingMetadataInheritanceStatus,
  recruitmentConditionsInheritanceStatus,
} from "../shared/configurationInheritance";
import {
  OBJECT_VIEW_STORAGE_KEY,
  addObjectToView,
  createObjectView,
  normalizeObjectView,
  objectInView,
  objectsInView,
  removeObjectFromView,
} from "../shared/search/objectView.js";
import { createPickerClient } from "./pickerRpc";
import {
  patchSidepanelUiState,
  readSidepanelUiState,
} from "./uiSessionState";

export const workspaceReady = (() => {
  const $ = (id) => document.getElementById(id),
    C = BurbotCore;
  const pluralRules = new Intl.PluralRules("pl");
  let db = C.empty(),
    objectId = "",
    active = null,
    candidate = null,
    draft = "",
    methodIndex = 0;
  let preview = null,
    evidenceCandidate = null,
    evidenceMethodIndex = 0,
    evidencePicking = false,
    windowId,
    tabId = null,
    pageUrl = "",
    port = null,
    pickerClient = null,
    generation = 0,
    viewEpoch = 0;
  let busy = false,
    picking = false,
    focusStamp = "",
    descriptors = [],
    ready = false,
    switcherQuery = "",
    switcherType = "all",
    switcherScrollTop = 0,
    uiPersistTimer = null,
    pendingViewportAnchor = null,
    objectView = null;
  const expanded = new Set();
  const evidenceExpanded = new Set();
  const normalFieldRows = new Map();
  let normalFieldOwner = "";
  const chosen = () => db.objects.find((o) => o.id === objectId);
  const keyOf = (descriptor) =>
    descriptor ? C.targetKey(descriptor.target) + "/" + descriptor.field : "";
  const fieldEvidenceFor = (descriptor = active) =>
    descriptor
      ? (db.fieldEvidence || []).filter(
          (entry) =>
            entry.objectId === objectId &&
            entry.field === descriptor.field &&
            C.targetKey(entry.target) === C.targetKey(descriptor.target),
        )
      : [];

  const evidenceKindLabel = (entry) => {
    const type = entry?.extraction?.type;
    if (type === "selection") return "Zaznaczenie";
    if (type === "pageUrl") return "URL strony";
    if (type === "attribute")
      return entry.extraction.attribute === "href" ? "Link" : "Atrybut";
    if (type === "text") return "Element";
    return "Evidence";
  };

  function activeUiState() {
    if (!active || !objectId) return null;
    return {
      objectId,
      field: active.field,
      ...(active.target ? { target: active.target } : {}),
      ...(active.context ? { context: active.context } : {}),
    };
  }

  function persistWorkspaceUi(extra = {}) {
    if (!Number.isInteger(windowId)) return Promise.resolve();
    return patchSidepanelUiState(windowId, {
      workspace: {
        objectId,
        focusStamp,
        active: activeUiState(),
        expanded: [...expanded],
        switcher: {
          query: switcherQuery,
          type: switcherType,
          scrollTop: switcherScrollTop,
        },
        ...extra,
      },
    });
  }

  function scheduleWorkspaceUiPersist(extra = {}) {
    if (uiPersistTimer !== null) clearTimeout(uiPersistTimer);
    uiPersistTimer = setTimeout(() => {
      uiPersistTimer = null;
      void persistWorkspaceUi(extra);
    }, 100);
  }

  function rememberViewportAnchor(selector, focus = false) {
    const element = document.querySelector(selector);
    if (!(element instanceof HTMLElement)) return;
    pendingViewportAnchor = {
      selector,
      top: element.getBoundingClientRect().top,
      focus,
    };
  }

  function restoreViewportAnchor() {
    if (busy) return;
    const anchor = pendingViewportAnchor;
    pendingViewportAnchor = null;
    if (!anchor) return;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const element = document.querySelector(anchor.selector);
        if (!(element instanceof HTMLElement)) return;
        const delta = element.getBoundingClientRect().top - anchor.top;
        if (Math.abs(delta) > 0.5) window.scrollBy(0, delta);

        const dock = $("capture-area");
        if (dock && !dock.hidden) {
          const rect = element.getBoundingClientRect();
          const dockRect = dock.getBoundingClientRect();
          const dockTop = dockRect.top;
          const overlaps = rect.left < dockRect.right && rect.right > dockRect.left;
          if (overlaps && rect.bottom > dockTop - 10) {
            window.scrollBy(0, rect.bottom - dockTop + 10);
          }
        }

        if (anchor.focus) {
          try {
            element.focus({ preventScroll: true });
          } catch {
            element.focus();
          }
        }
      });
    });
  }

  const activeInfo = () =>
    active && chosen()
      ? C.fieldContext(db, chosen(), active.field, active.target)
      : null;
  const activeRule = () =>
    active
      ? db.rules.find((r) =>
          C.matches(r, objectId, active.field, active.target),
        )
      : null;
  function publishSelectorPreview() {
    let detail = null;
    if (
      active &&
      candidate &&
      typeof candidate.selector === "string" &&
      candidate.selector.length > 0
    ) {
      const option = candidate.options[methodIndex];
      const quote =
        option?.extraction?.type === "selection"
          ? option.extraction.quote
          : undefined;
      detail = {
        objectId,
        field: active.field,
        targetKey: C.targetKey(active.target),
        pageUrl: candidate.pageUrl,
        highlight: {
          id:
            "preview:" +
            objectId +
            ":" +
            C.targetKey(active.target) +
            ":" +
            active.field,
          selector: candidate.selector,
          ...(candidate.selectorFallbacks?.length
            ? { selectorFallbacks: candidate.selectorFallbacks }
            : {}),
          ...(quote ? { quote } : {}),
        },
      };
    }
    window.dispatchEvent(
      new CustomEvent("burbot:selector-capture-preview", { detail }),
    );
  }
  const node = (tag, className, text) => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  };
  function notice(text, error = false) {
    $("notice").textContent = text;
    $("notice").className = error ? "error" : "";
  }

  function normalizedObjectView() {
    objectView = normalizeObjectView(objectView, db.objects);
    return objectView;
  }

  function renderObjectViewIndicator() {
    const root = $("active-object-view");
    if (!root) return;
    const view = normalizedObjectView();
    root.hidden = !view;
    if (!view) return;
    const count = view.objectIds.length;
    $("active-object-view-count").textContent =
      count + (count === 1 ? " obiekt" : " obiektów");
    const query = view.query || (view.type !== "all" ? "type:" + view.type : "");
    $("active-object-view-query").textContent = query;
    $("active-object-view-query").hidden = !query;
    root.title = query
      ? "Widok utworzony z: " + query
      : "Tymczasowy widok roboczy";
  }

  async function persistObjectView(next) {
    objectView = normalizeObjectView(next, db.objects);
    if (objectView) {
      await browser.storage.session.set({
        [OBJECT_VIEW_STORAGE_KEY]: objectView,
      });
    } else {
      await browser.storage.session.remove(OBJECT_VIEW_STORAGE_KEY);
    }
  }

  async function setObjectView(objects, query, type) {
    const next = createObjectView(
      objects,
      query,
      type,
      new Date().toISOString(),
    );
    await persistObjectView(next);
    if (!objectInView(objectView, objectId)) {
      objectId = objectView.objectIds[0] || "";
      active = null;
      preview = null;
      resetCapture();
    }
    scheduleWorkspaceUiPersist();
    render();
    notice("Widok roboczy ustawiony: " + objectView.objectIds.length + " obiektów.");
  }

  async function clearObjectView() {
    objectView = null;
    await browser.storage.session.remove(OBJECT_VIEW_STORAGE_KEY);
    scheduleWorkspaceUiPersist();
    render();
    notice("Widok wyczyszczony. Pokazuję wszystkie obiekty.");
  }

  async function addToObjectView(id) {
    const next = addObjectToView(objectView, id, db.objects);
    await persistObjectView(next);
    render();
    notice("Dodano obiekt do View.");
  }

  async function removeFromObjectView(id) {
    if (!objectView) {
      throw new Error("Najpierw ustaw aktywny View.");
    }
    const next = removeObjectFromView(objectView, id, db.objects);
    await persistObjectView(next);
    if (objectId === id && !objectInView(objectView, id)) {
      objectId = objectView?.objectIds?.[0] || "";
      active = null;
      preview = null;
      resetCapture();
    }
    render();
    notice("Usunięto obiekt z View.");
  }

  async function stageCurrentObject() {
    if (!objectId) throw new Error("Wybierz obiekt.");
    const result = await browser.runtime.sendMessage({
      type: "BURBOT_COMMIT",
      op: "STAGE_OBJECT",
      objectId,
    });
    if (!result?.ok) throw new Error(result?.error || "Nie udało się dodać do commita.");
    window.dispatchEvent(new Event("burbot:commit-changed"));
    await syncObjectWorkflowControls();
    notice("Obiekt dodany do Commit.");
  }

  async function syncObjectWorkflowControls() {
    const stage = $("stage-object");
    const remove = $("remove-object-from-view");
    if (!stage || !remove) return;

    remove.hidden = !objectView || !objectInView(objectView, objectId);
    if (!objectId) {
      stage.disabled = true;
      stage.textContent = "Dodaj do Commit";
      return;
    }

    const response = await browser.runtime.sendMessage({
      type: "BURBOT_COMMIT",
      op: "GET",
    });
    if (!response?.ok) {
      stage.disabled = true;
      return;
    }
    const entry = response.value?.objects?.find((object) => object.id === objectId);
    const changed = entry && entry.status !== "UNCHANGED";
    stage.disabled = busy || !changed || Boolean(entry?.staged);
    stage.textContent = entry?.staged
      ? "✓ W Commit"
      : changed
        ? "Dodaj do Commit"
        : "Brak zmian";
  }
  function downloadJsonFile(filename, value) {
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(value, null, 2)], {
        type: "application/json",
      }),
    );
    const link = node("a");
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportObjectViewForAi() {
    const view = normalizedObjectView();
    if (!view) throw new Error("Najpierw ustaw View z wyników wyszukiwania.");
    const exportedAt = new Date().toISOString();
    const payload = createAiViewExport({
      state: db,
      view,
      schema: BurbotSchema,
      geographyCatalog: globalThis.BurbotGeography?.catalog || [],
      exportedAt,
      includeWorkspaceProof: true,
    });
    downloadJsonFile(aiViewExportFilename(exportedAt), payload);
    notice("Wyeksportowano View dla AI: " + payload.objects.length + " obiektów.");
  }

  function adopt(next) {
    if (next?.objects && next.revision >= db.revision) {
      if (next.revision > db.revision) preview = null;
      db = next;
    }
  }
  async function data(op, extra = {}) {
    if (op === "GET") { const state = await readWorkspaceState(Boolean(extra.refresh)); adopt(state); return state; }
    const result = await browser.runtime.sendMessage({
      type: "BURBOT_DATA",
      op,
      expectedRevision: db.revision,
      ...extra,
    });
    if (!result?.ok) throw Error(result?.error || "Storage is unavailable.");
    adopt(result.value);
    return result.value;
  }
  function rpc(op, extra = {}) {
    if (!pickerClient) return Promise.reject(Error("Connect this page first."));
    return op === "RUN"
      ? pickerClient.request("RUN", extra)
      : pickerClient.request(op);
  }
  function resetCapture() {
    candidate = null;
    methodIndex = 0;
    evidenceCandidate = null;
    evidenceMethodIndex = 0;
    evidencePicking = false;
    publishSelectorPreview();
    try {
      draft = activeInfo()?.values[active.field] ?? "";
    } catch {
      active = null;
      draft = "";
    }
  }
  function disconnect() {
    $("connection").dataset.connected = "false";
    generation++;
    viewEpoch++;
    const previousClient = pickerClient;
    pickerClient = null;
    previousClient?.dispose(Error("Page connection changed. Try again."));
    const previous = port;
    port = null;
    previous?.disconnect();
    picking = false;
    pageUrl = "";
    preview = null;
    resetCapture();
  }
  async function connect() {
    if (!ready) return;
    disconnect();
    const token = generation;
    $("connection").textContent = "Łączenie…";
    render();
    try {
      const tabs = await browser.tabs.query({ active: true, windowId });
      if (token !== generation || !tabs[0]) return;
      tabId = tabs[0].id;
      await browser.scripting.executeScript({
        target: { tabId },
        files: ["core.js", "picker.js"],
      });
      if (token !== generation) return;
      port = browser.tabs.connect(tabId, { name: "burbot-picker", frameId: 0 });
      pickerClient = createPickerClient(port, (message) => {
        if (token !== generation) return;
        if (message.event === "CAPTURE") {
          if (!busy && active) {
            if (evidencePicking) acceptEvidenceCapture(message.candidate);
            else acceptCapture(message.candidate);
          }
        } else if (message.event === "ERROR") notice(message.error, true);
        else if (message.event === "MODE") {
          picking = message.picking;
          if (!message.picking) evidencePicking = false;
          controls();
        }
      });
      port.onDisconnect.addListener(() => {
        if (token !== generation) return;
        disconnect();
        $("connection").textContent =
          "Strona rozłączona · połącz ponownie";
        render();
      });
      const url = await rpc("URL");
      if (token !== generation) return;
      pageUrl = url;
      $("connection").dataset.connected = "true";
      $("connection").textContent = new URL(url).hostname + " · połączono";
      render();
    } catch {
      if (token !== generation) return;
      disconnect();
      $("connection").textContent =
        "Otwórz stronę źródłową i wybierz Połącz stronę.";
      render();
    }
  }
  function normalFields(object) {
    return Object.entries(BurbotSchema[object.type]?.fields || {}).filter(
      ([key, definition]) =>
        !definition.hidden &&
        (!definition.legacy ||
          C.hasValue(object.values[key]) ||
          db.rules.some((r) => C.matches(r, object.id, key))),
    );
  }
  function chooseObject(id, next = false) {
    if (port && picking) void rpc("STOP").catch(() => {});
    objectId = id;
    active = null;
    preview = null;
    viewEpoch++;
    resetCapture();
    scheduleWorkspaceUiPersist();
    render();
    if (next) {
      const object = chosen();
      const field =
        object &&
        normalFields(object).find(([key]) => !C.hasValue(object.values[key]));
      if (field) selectField({ field: field[0] });
    }
  }
  async function receiveFocus(message) {
    if (!ready || !message || message.stamp === focusStamp) return;
    focusStamp = message.stamp;
    if (message.error) {
      notice(message.error, true);
      return;
    }
    await data("GET");
    if (focusStamp !== message.stamp) return;
    if (db.objects.some((o) => o.id === message.objectId)) {
      const view = normalizedObjectView();
      if (!view || !objectInView(view, message.objectId)) {
        await addToObjectView(message.objectId);
      }
      // Focusing an existing object from Active View is navigation only.
      // Do not immediately select a missing field or reconnect the picker:
      // both operations rebuild large editor subtrees and are only needed
      // when focus originates from a webpage creation/capture flow.
      const focusComesFromPage = Number.isInteger(message.tabId);
      chooseObject(message.objectId, focusComesFromPage);
      scheduleWorkspaceUiPersist();
      notice(
        message.note ||
          (focusComesFromPage
            ? "Choose a field to capture."
            : "Obiekt otwarty. Wybierz pole, jeśli chcesz je edytować."),
      );
      if (
        focusComesFromPage &&
        (!port || tabId !== message.tabId)
      ) {
        await connect();
      }
    }
  }
  function selectField(descriptor) {
    if (busy) return;
    if (port && picking) void rpc("STOP").catch(() => {});
    active = descriptor;
    viewEpoch++;
    resetCapture();
    scheduleWorkspaceUiPersist();
    if (descriptor.target?.kind === "funding")
      expanded.add("funding:" + descriptor.target.id);
    if (descriptor.target?.kind === "operator_contact") {
      expanded.add("operator_contact:" + descriptor.target.id);
      $("operator-contacts-panel").open = true;
    }
    const rows = Array.from($("workspace").querySelectorAll(".field-row"));
    const selected = rows.find((row) =>
      row.dataset.field === descriptor.field && row.dataset.target === C.targetKey(descriptor.target));
    if (!selected) {
      render();
      return;
    }
    for (const row of rows) {
      row.classList.toggle("selected", row === selected);
      row.setAttribute("aria-pressed", String(row === selected));
    }
    const variant = selected.closest("details.variant");
    if (variant) variant.open = true;
    renderEditor();
    controls();
    window.dispatchEvent(new Event("burbot:workspace-rendered"));
  }
  function acceptCapture(value) {
    if (!active || !chosen()) {
      notice("Select a field first.");
      return;
    }
    candidate = value;
    methodIndex = 0;
    preview = null;
    const definition = activeInfo().definition;
    if (definition.type === "url") {
      const href = candidate.options.findIndex(
        (o) => o.extraction.attribute === "href",
      );
      if (href >= 0) methodIndex = href;
    } else {
      const text = candidate.options.findIndex((option) => option.extraction.type === "text");
      if (text >= 0) methodIndex = text;
    }
    updateDraftFromCapture();
    publishSelectorPreview();
    renderEditor();
    controls();
    notice("Sprawdź pobraną wartość i zapisz regułę odczytu.");
  }
  function acceptEvidenceCapture(value) {
    if (!active || !chosen()) {
      notice("Najpierw wybierz pole.");
      return;
    }
    evidenceCandidate = value;
    evidenceMethodIndex = 0;
    const href = value.options.findIndex(
      (option) => option.extraction?.type === "attribute" && option.extraction.attribute === "href",
    );
    const text = value.options.findIndex(
      (option) => option.extraction?.type === "text",
    );
    if (href >= 0 && activeInfo()?.definition?.type === "url")
      evidenceMethodIndex = href;
    else if (text >= 0)
      evidenceMethodIndex = text;
    evidencePicking = false;
    renderEditor();
    controls();
    notice("Evidence przygotowane. Sprawdź podgląd i zapisz.");
  }

  function updateDraftFromCapture() {
    const raw = candidate.options[methodIndex]?.raw ?? "";
    try {
      draft = C.coerceField(raw, activeInfo().definition, db);
    } catch {
      draft = ["enum", "reference", "boolean", "date", "time"].includes(
        activeInfo().definition.type,
      )
        ? ""
        : raw;
    }
  }
  function fieldRow(
    container,
    field,
    definition,
    values,
    target,
    context = "",
  ) {
    const descriptor = { field, target, context };
    const readOnly = Boolean(definition.readonly || definition.system);
    if (!readOnly) descriptors.push(descriptor);
    const button = node(
      "button",
      "field-row" +
        (keyOf(active) === keyOf(descriptor) ? " selected" : "") +
        (readOnly ? " system-field" : ""),
    );
    button.type = "button";
    button.dataset.field = field;
    button.dataset.target = C.targetKey(target);
    button.setAttribute(
      "aria-pressed",
      String(!readOnly && keyOf(active) === keyOf(descriptor)),
    );
    if (readOnly) {
      button.setAttribute("aria-readonly", "true");
      button.tabIndex = -1;
    }
    button.disabled = busy;
    const copy = node("span", "field-copy");
    copy.append(node("span", "field-label", definition.label));
    const set = C.hasValue(values[field]);
    copy.append(
      node(
        "span",
        "field-value" + (set ? "" : " empty"),
        C.formatValue(values[field], definition, db),
      ),
    );
    const evidenceCount = readOnly ? 0 : fieldEvidenceFor(descriptor).length;
    button.dataset.evidenceCount = String(evidenceCount);
    const markText = readOnly
      ? set
        ? "AUTO"
        : ""
      : [set ? "✓" : "", evidenceCount ? "EV " + evidenceCount : ""]
          .filter(Boolean)
          .join(" · ");
    button.append(copy, node("span", "field-mark", markText));
    if (!readOnly) button.onclick = (event) => {
      selectField(descriptor);
      if (event.detail === 0) {
        requestAnimationFrame(() => {
          if ($("capture-area").classList.contains("is-collapsed")) $("capture-collapse").click();
          ($("edit-value") || $("value-control").querySelector("input, button"))?.focus({ preventScroll: true });
        });
      }
    };
    container.append(button);
    return button;
  }
  function refreshNormalFieldRow(button, field, definition, values) {
    const descriptor = { field };
    const readOnly = Boolean(definition.readonly || definition.system);
    if (!readOnly) descriptors.push(descriptor);
    const selected = !readOnly && keyOf(active) === keyOf(descriptor);
    button.classList.toggle("selected", selected);
    button.setAttribute("aria-pressed", String(selected));
    button.disabled = busy;
    const value = button.querySelector(".field-value");
    const formatted = C.formatValue(values[field], definition, db);
    if (value.textContent !== formatted) value.textContent = formatted;
    const set = C.hasValue(values[field]);
    value.classList.toggle("empty", !set);
    const count = readOnly ? 0 : fieldEvidenceFor(descriptor).length;
    button.dataset.evidenceCount = String(count);
    const mark = button.querySelector(".field-mark");
    const text = readOnly ? (set ? "AUTO" : "")
      : [set ? "✓" : "", count ? "EV " + count : ""].filter(Boolean).join(" · ");
    if (mark.textContent !== text) mark.textContent = text;
  }
  function trackExpansion(details, key) {
    details.open = expanded.has(key);
    details.addEventListener("toggle", () => {
      if (!details.isConnected) return;
      details.open ? expanded.add(key) : expanded.delete(key);
      scheduleWorkspaceUiPersist();
    });
  }
  function renderSwitcher() {
    const root = $("object-options");
    const switcher = $("switcher");
    root.dataset.activeObjectId = objectId;
    root.replaceChildren();

    const view = normalizedObjectView();
    const scopedObjects = objectsInView(db.objects, view);
    const geographyByObject = buildGeographySearchIndex(
      db.geographies || [],
      globalThis.BurbotGeography?.catalog || [],
    );
    const objectKind = (object) =>
      object.type === "nabor" ? "recruitment" : object.type;

    const picker = node("div", "object-picker object-picker-view-only");
    const toolbar = node("div", "object-picker-toolbar");
    const search = document.createElement("input");
    search.type = "search";
    search.className = "object-picker-search";
    search.placeholder = view
      ? "Szukaj w aktywnym View…"
      : "Szukaj w bazie…";
    search.autocomplete = "off";
    search.setAttribute("aria-label", "Szukaj obiektu do otwarcia");
    search.value = switcherQuery;

    const feedback = node("div", "object-picker-search-feedback");
    toolbar.append(search, feedback);

    const results = node("div", "object-picker-results");
    picker.append(toolbar, results);
    root.append(picker);

    const visibleButtons = () =>
      Array.from(results.querySelectorAll("button.object-option"));

    const focusRelative = (button, direction) => {
      const buttons = visibleButtons();
      if (!buttons.length) return;
      const current = Math.max(0, buttons.indexOf(button));
      const next = (current + direction + buttons.length) % buttons.length;
      buttons[next].focus();
    };

    const chooseFromKeyboard = (button, event) => {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        focusRelative(button, 1);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        focusRelative(button, -1);
      } else if (event.key === "Escape") {
        event.preventDefault();
        switcher.open = false;
        switcher.querySelector("summary")?.focus();
      }
    };

    function objectButton(object) {
      const button = node("button", "object-option");
      button.type = "button";
      button.dataset.objectId = object.id;
      button.setAttribute("aria-current", String(object.id === objectId));
      button.disabled = busy;

      const copy = node("span", "object-option-copy");
      copy.append(node("strong", "object-option-name", C.displayName(object)));

      const typeLabel = BurbotSchema[object.type]?.label || object.type;
      const meta = [typeLabel];
      if (object.values?.number) meta.push(String(object.values.number));
      else if (object.values?.external_number)
        meta.push(String(object.values.external_number));
      else if (object.values?.nip) meta.push("NIP " + object.values.nip);
      copy.append(node("small", "object-option-meta", meta.join(" · ")));

      button.append(copy);
      if (object.id === objectId)
        button.append(node("span", "object-option-current", "✓"));

      button.onclick = () => chooseObject(object.id);
      button.onkeydown = (event) => chooseFromKeyboard(button, event);
      return button;
    }

    function appendGroup(title, objects) {
      if (!objects.length) return;
      const group = node("section", "object-picker-group");
      const heading = node("div", "switch-group");
      heading.append(
        node("span", "", title),
        node("small", "object-picker-count", String(objects.length)),
      );
      group.append(heading);
      for (const object of objects) group.append(objectButton(object));
      results.append(group);
    }

    function renderResults() {
      results.replaceChildren();
      feedback.replaceChildren();

      const compiled = compileObjectSearch(switcherQuery);
      search.classList.toggle("is-invalid", Boolean(compiled.error));
      search.setAttribute("aria-invalid", String(Boolean(compiled.error)));

      if (compiled.error) {
        feedback.append(
          node("small", "object-picker-search-error", compiled.error),
        );
        return;
      }

      feedback.append(
        node(
          "small",
          "object-picker-search-hint",
          view
            ? "Przełącznik pokazuje wyłącznie obiekty należące do aktywnego View."
            : "Brak aktywnego View — przełącznik pokazuje całą bazę.",
        ),
      );

      const matches = scopedObjects.filter((object) => {
        const typeLabel = BurbotSchema[object.type]?.label || object.type;
        return compiled.matches(
          createObjectSearchDocument(
            object,
            C.displayName(object),
            typeLabel,
            geographyByObject.get(object.id) || {},
          ),
        );
      });

      appendGroup(
        "Projekty",
        matches.filter((o) => objectKind(o) === "project"),
      );
      appendGroup(
        "Operatorzy",
        matches.filter((o) => objectKind(o) === "operator"),
      );
      appendGroup(
        "Nabory",
        matches.filter((o) => objectKind(o) === "recruitment"),
      );

      if (!results.childElementCount) {
        const empty = node("div", "object-picker-empty");
        empty.append(
          node(
            "strong",
            "",
            view && !view.objectIds.length
              ? "Aktywny View jest pusty"
              : "Brak pasujących obiektów",
          ),
          node(
            "small",
            "",
            view
              ? "Dodaj obiekty w panelu Active View powyżej."
              : "Zmień wyszukiwanie.",
          ),
        );
        results.append(empty);
      }
    }

    search.oninput = () => {
      switcherQuery = search.value;
      scheduleWorkspaceUiPersist();
      renderResults();
    };
    search.onkeydown = (event) => {
      const buttons = visibleButtons();
      if (event.key === "ArrowDown" && buttons.length) {
        event.preventDefault();
        buttons[0].focus();
      } else if (event.key === "ArrowUp" && buttons.length) {
        event.preventDefault();
        buttons.at(-1).focus();
      } else if (event.key === "Enter" && buttons.length) {
        event.preventDefault();
        buttons[0].click();
      } else if (event.key === "Escape") {
        event.preventDefault();
        switcher.open = false;
        switcher.querySelector("summary")?.focus();
      }
    };

    results.onscroll = () => {
      switcherScrollTop = results.scrollTop;
      scheduleWorkspaceUiPersist();
    };

    switcher.ontoggle = () => {
      if (!switcher.open) {
        switcherScrollTop = results.scrollTop;
        scheduleWorkspaceUiPersist();
        return;
      }
      search.value = switcherQuery;
      renderResults();
      requestAnimationFrame(() => {
        results.scrollTop = switcherScrollTop;
        search.focus();
      });
    };

    renderResults();
    requestAnimationFrame(() => {
      results.scrollTop = switcherScrollTop;
    });
  }
  function renderOperatorContacts(object) {
    const root = $("operator-contacts");
    root.replaceChildren();
    const rows = (db.operatorContacts || []).filter(
      (r) => r.objectId === object.id,
    );
    $("operator-contact-count").textContent = rows.length
      ? rows.length + (rows.length === 1 ? " kontakt" : " kontaktów")
      : "Brak kontaktów";

    for (const [kind, label] of Object.entries(BurbotOperatorContacts.kinds)) {
      const variants = rows
        .filter((row) => row.kind === kind)
        .sort((a, b) => a.variant_no - b.variant_no);
      const group = node("div", "size-group");
      const heading = node("div", "size-heading");
      heading.append(
        node("h3", "", label),
        node(
          "span",
          "",
          variants.length
            ? variants.length +
                (variants.length === 1 ? " wariant" : " wariantów")
            : "Brak",
        ),
      );
      group.append(heading);

      for (const variant of variants) {
        const details = node("details", "variant");
        trackExpansion(details, "operator_contact:" + variant.id);
        const summary = node(
          "summary",
          "variant-summary",
          label + " " + variant.variant_no,
        );
        summary.append(
          node(
            "small",
            "",
            C.hasValue(variant.value) ? String(variant.value) : "Nie ustawiono",
          ),
        );
        details.append(summary);

        const grid = node("div", "funding-field-grid");
        fieldRow(
          grid,
          "value",
          BurbotOperatorContacts.fields[kind].value,
          variant,
          { kind: "operator_contact", id: variant.id },
          label + " · Wariant " + variant.variant_no,
        );
        details.append(grid);

        const remove = node("button", "text-button danger", "Usuń kontakt");
        remove.disabled = busy;
        remove.onclick = action(async () => {
          if (!confirm("Usunąć ten kontakt i jego reguły ekstrakcji?")) return;
          rememberViewportAnchor(
            '[data-operator-contact-add="' + kind + '"]',
          );
          await data("REMOVE_OPERATOR_CONTACT", {
            objectId,
            contactId: variant.id,
          });
          if (active?.target?.id === variant.id) {
            active = null;
            resetCapture();
          }
        });
        details.append(remove);
        group.append(details);
      }

      const add = node("button", "text-button", "+ Dodaj " + label.toLowerCase());
      add.dataset.operatorContactAdd = kind;
      add.disabled = busy;
      add.onclick = action(async () => {
        rememberViewportAnchor(
          '[data-operator-contact-add="' + kind + '"]',
          true,
        );
        const id = objectId,
          epoch = viewEpoch;
        await data("ADD_OPERATOR_CONTACT", {
          objectId: id,
          contactKind: kind,
        });
        if (epoch !== viewEpoch) return;
        const variant = (db.operatorContacts || [])
          .filter((row) => row.objectId === id && row.kind === kind)
          .sort((a, b) => a.variant_no - b.variant_no)
          .at(-1);
        if (!variant) throw Error("Nie udało się utworzyć kontaktu.");
        expanded.add("operator_contact:" + variant.id);
        active = {
          field: "value",
          target: { kind: "operator_contact", id: variant.id },
          context: label + " · Wariant " + variant.variant_no,
        };
        resetCapture();
        scheduleWorkspaceUiPersist();
      });
      group.append(add);
      root.append(group);
    }
  }

  function renderFunding(object) {
    const root = $("funding");
    root.replaceChildren();

    const inheritRoot = $("funding-inherit");
    const inheritButton = $("funding-inherit-button");
    const inheritStatus = $("funding-inherit-status");
    if (object.type === "recruitment") {
      const inheritance = fundingInheritanceStatus(db, object);
      inheritRoot.hidden = false;
      if (!inheritance.project) {
        inheritButton.disabled = true;
        inheritButton.textContent = "↳ Dziedzicz warianty";
        inheritStatus.textContent = "Najpierw przypisz projekt do naboru.";
      } else if (!inheritance.projectVariants.length) {
        inheritButton.disabled = true;
        inheritButton.textContent = "Projekt nie ma wariantów";
        inheritStatus.textContent =
          "Przypisany projekt nie ma wariantów dofinansowania do skopiowania.";
      } else if (!inheritance.pendingVariants.length) {
        inheritButton.disabled = true;
        inheritButton.textContent =
          "✓ Warianty projektu skopiowane (" +
          inheritance.projectVariants.length +
          ")";
        inheritStatus.textContent =
          "Brak nowych wariantów. Istniejące kopie nie synchronizują się z projektem.";
      } else {
        inheritButton.disabled = busy;
        inheritButton.textContent =
          "↳ Skopiuj warianty z projektu (" +
          inheritance.pendingVariants.length +
          ")";
        inheritStatus.textContent =
          "Powstaną niezależne kopie. Późniejsze zmiany projektu ich nie zmienią.";
      }
      inheritButton.onclick = action(async () => {
        const id = object.id;
        await data("INHERIT_PROJECT_FUNDING", { objectId: id });
      });
    } else {
      inheritRoot.hidden = true;
      inheritButton.disabled = true;
      inheritButton.onclick = null;
    }

    const projectForServices =
      object.type === "project"
        ? object
        : object.type === "recruitment"
          ? db.objects.find(
              (candidate) =>
                candidate.type === "project" &&
                (candidate.id === object.values?.project_id ||
                  candidate.importKey === object.values?.project_id),
            )
          : null;
    const services = (db.serviceCategories || [])
      .filter((row) => row.objectId === projectForServices?.id)
      .sort((a, b) => String(a.label).localeCompare(String(b.label), "pl"));

    if (object.type === "project") {
      const manager = node("section", "project-service-manager");
      const heading = node("div", "project-service-manager-heading");
      const copy = node("div");
      copy.append(
        node("strong", "", "Usługi"),
        node(
          "small",
          "",
          "Twórz usługi projektu w runtime i przypisuj do nich warianty dofinansowania.",
        ),
      );
      heading.append(copy);

      const addRow = node("div", "project-service-add");
      const input = node("input");
      input.type = "text";
      input.maxLength = 200;
      input.placeholder = "np. Szkolenia, doradztwo, studia podyplomowe";
      input.setAttribute("aria-label", "Nazwa nowej usługi");
      const addButton = node("button", "text-button", "+ Dodaj usługę");
      addButton.type = "button";
      addButton.disabled = busy;
      const addService = action(async () => {
        const label = input.value.trim();
        if (!label) {
          notice("Wpisz nazwę usługi.", true);
          input.focus();
          return;
        }
        await data("ADD_SERVICE_CATEGORY", { objectId: object.id, label });
      });
      addButton.onclick = addService;
      input.onkeydown = (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          addButton.click();
        }
      };
      addRow.append(input, addButton);

      manager.append(heading, addRow);

      if (!services.length) {
        manager.append(
          node(
            "p",
            "project-service-empty",
            "Brak usług. Wariant może pozostać bez przypisania do usługi.",
          ),
        );
      } else {
        const list = node("div", "project-service-list");
        for (const service of services) {
          const row = node("div", "project-service-row");
          const serviceInput = node("input");
          serviceInput.type = "text";
          serviceInput.maxLength = 200;
          serviceInput.value = service.label;
          serviceInput.setAttribute("aria-label", "Nazwa usługi");
          const save = node("button", "text-button", "Zapisz");
          save.type = "button";
          save.disabled = busy;
          save.onclick = action(async () => {
            await data("UPDATE_SERVICE_CATEGORY", {
              objectId: object.id,
              serviceId: service.id,
              label: serviceInput.value,
            });
          });
          const remove = node("button", "text-button danger", "Usuń");
          remove.type = "button";
          remove.disabled = busy;
          remove.onclick = action(async () => {
            if (
              !confirm(
                "Usunąć usługę? Przypisania wariantów do tej usługi zostaną wyczyszczone.",
              )
            )
              return;
            await data("REMOVE_SERVICE_CATEGORY", {
              objectId: object.id,
              serviceId: service.id,
            });
          });
          row.append(serviceInput, save, remove);
          list.append(row);
        }
        manager.append(list);
      }
      root.append(manager);
    }

    const rows = (db.financingRules || []).filter(
      (r) => r.objectId === object.id,
    );
    for (const [size, label] of Object.entries(BurbotFunding.sizes)) {
      const variants = rows
        .filter((r) => r.company_size === size)
        .sort((a, b) => a.variant_no - b.variant_no);
      const group = node("div", "size-group"),
        heading = node("div", "size-heading");
      heading.append(
        node("h3", "", label),
        node(
          "span",
          "",
          variants.length
            ? variants.length +
                (variants.length === 1 ? " wariant" : " wariantów")
            : "Nie skonfigurowano",
        ),
      );
      group.append(heading);
      for (const variant of variants) {
        const details = node("details", "variant");
        trackExpansion(details, "funding:" + variant.id);
        const summary = node(
          "summary",
          "variant-summary",
          "Wariant " + variant.variant_no,
        );
        const service = services.find(
          (entry) => entry.id === variant.service_category_id,
        );
        if (service) {
          summary.append(
            node("span", "badge funding-service-badge", service.label),
          );
        }
        if (variant.copiedFromProjectId) {
          const inheritedBadge = node(
            "span",
            "badge configuration-inherited-badge",
            "kopia z projektu",
          );
          inheritedBadge.title =
            "Ten wariant jest niezależną kopią. Zmiany wariantu projektu nie aktualizują go automatycznie.";
          summary.append(inheritedBadge);
        }
        const parts = [];
        const hasMin = C.hasValue(variant.refund_percent_min),
          hasMax = C.hasValue(variant.refund_percent_max);
        if (hasMin || hasMax) {
          const minText = hasMin
              ? C.formatValue(
                  variant.refund_percent_min,
                  BurbotFunding.fields.refund_percent_min,
                  db,
                )
              : "",
            maxText = hasMax
              ? C.formatValue(
                  variant.refund_percent_max,
                  BurbotFunding.fields.refund_percent_max,
                  db,
                )
              : "";
          if (hasMin && hasMax)
            parts.push(
              minText === maxText
                ? minText
                : minText.replace(/%$/, "") + "–" + maxText,
            );
          else if (hasMin) parts.push("od " + minText);
          else parts.push("do " + maxText);
        } else if (C.hasValue(variant.refund_percent_standard)) {
          parts.push(
            C.formatValue(
              variant.refund_percent_standard,
              BurbotFunding.fields.refund_percent_standard,
              db,
            ),
          );
        } else if (C.hasValue(variant.refund_percent_base)) {
          parts.push(
            "baza " +
              C.formatValue(
                variant.refund_percent_base,
                BurbotFunding.fields.refund_percent_base,
                db,
              ),
          );
        } else if (C.hasValue(variant.refund_percent)) {
          // Compatibility before an old state/import has been normalized.
          parts.push(
            C.formatValue(
              variant.refund_percent,
              BurbotFunding.fields.refund_percent,
              db,
            ),
          );
        }
        if (C.hasValue(variant.max_amount_pln))
          parts.push(
            "max " +
              C.formatValue(
                variant.max_amount_pln,
                BurbotFunding.fields.max_amount_pln,
                db,
              ),
          );
        summary.append(
          node("small", "", parts.join(" · ") || "Brak danych"),
        );
        summary.append(
          node(
            "small",
            "",
            C.formatValue(
              variant.own_contribution_form,
              BurbotFunding.fields.own_contribution_form,
              db,
            ),
          ),
        );
        details.append(summary);

        const serviceField = node("label", "funding-service-field");
        serviceField.append(node("span", "", "Usługa"));
        const serviceSelect = node("select");
        serviceSelect.append(new Option("Bez przypisanej usługi", ""));
        for (const service of services) {
          serviceSelect.append(new Option(service.label, service.id));
        }
        serviceSelect.value = variant.service_category_id || "";
        serviceSelect.disabled = busy || !projectForServices;
        serviceSelect.title = projectForServices
          ? "Przypisz wariant do usługi zdefiniowanej na projekcie."
          : "Najpierw przypisz projekt.";
        serviceSelect.onchange = action(async () => {
          await data("SET_FUNDING_SERVICE", {
            objectId: object.id,
            variantId: variant.id,
            serviceId: serviceSelect.value,
          });
        });
        serviceField.append(serviceSelect);
        if (!services.length) {
          serviceField.append(
            node(
              "small",
              "hint",
              object.type === "project"
                ? "Najpierw dodaj usługę powyżej."
                : "Przypisany projekt nie ma zdefiniowanych usług.",
            ),
          );
        }
        details.append(serviceField);

        const fundingFieldGroups = new Map();
        for (const [field, definition] of Object.entries(BurbotFunding.fields)) {
          const groupName = definition.group || "Inne";
          if (!fundingFieldGroups.has(groupName))
            fundingFieldGroups.set(groupName, []);
          fundingFieldGroups.get(groupName).push([field, definition]);
        }

        for (const [groupName, fields] of fundingFieldGroups) {
          const section = node("section", "funding-field-group");
          section.dataset.group = groupName;

          const groupHeading = node("div", "funding-field-group-heading");
          const headingCopy = node("div", "funding-field-group-heading-copy");
          headingCopy.append(node("strong", "", groupName));

          const filled = fields.filter(([field]) =>
            C.hasValue(variant[field]),
          ).length;
          headingCopy.append(
            node(
              "small",
              "",
              filled + "/" + fields.length + " pól",
            ),
          );

          const unit = groupName.includes("(%)")
            ? "%"
            : groupName.includes("(PLN)")
              ? "PLN"
              : "";
          groupHeading.append(headingCopy);
          if (unit)
            groupHeading.append(
              node("span", "funding-field-group-unit", unit),
            );

          const grid = node("div", "funding-field-grid");
          for (const [field, definition] of fields)
            fieldRow(
              grid,
              field,
              definition,
              variant,
              { kind: "funding", id: variant.id },
              label + " · Wariant " + variant.variant_no,
            );

          section.append(groupHeading, grid);
          details.append(section);
        }

        const remove = node("button", "text-button danger", "Usuń wariant");
        remove.disabled = busy;
        remove.onclick = action(async () => {
          if (!confirm("Usunąć ten wariant finansowania i jego reguły ekstrakcji?"))
            return;
          rememberViewportAnchor(
            '[data-funding-add="' + size + '"]',
          );
          await data("REMOVE_FUNDING", { objectId, variantId: variant.id });
          if (active?.target?.id === variant.id) {
            active = null;
            resetCapture();
          }
        });
        details.append(remove);
        group.append(details);
      }
      const add = node("button", "text-button", "+ Dodaj wariant");
      add.dataset.fundingAdd = size;
      add.disabled = busy;
      add.onclick = action(async () => {
        rememberViewportAnchor(
          '[data-funding-add="' + size + '"]',
          true,
        );
        const id = objectId,
          epoch = viewEpoch;
        await data("ADD_FUNDING", { objectId: id, companySize: size });
        if (epoch !== viewEpoch) return;
        const variant = db.financingRules
          .filter((r) => r.objectId === id && r.company_size === size)
          .at(-1);
        expanded.add("funding:" + variant.id);
        active = {
          field: "refund_percent_min",
          target: { kind: "funding", id: variant.id },
          context: label + " · Wariant " + variant.variant_no,
        };
        resetCapture();
        scheduleWorkspaceUiPersist();
      });
      group.append(add);
      root.append(group);
    }
  }
  function fieldGroupBody(groupName) {
    const redesigned = Array.from(
      $("fields").querySelectorAll(".workspace-section-card[data-section-key]"),
    ).find(
      (section) => section.dataset.sectionKey === groupName,
    );
    if (redesigned)
      return redesigned.querySelector(".workspace-section-body");

    return Array.from($("fields").querySelectorAll(".field-group")).find(
      (section) =>
        section.querySelector(":scope > h2")?.textContent?.trim() ===
        groupName,
    );
  }

  function fundingMetadataGroupBody() {
    return fieldGroupBody("Dofinansowanie");
  }

  function renderProjectConditionsInheritance(object) {
    let root = $("project-conditions-inherit");
    if (object.type !== "recruitment") {
      root?.remove();
      return;
    }

    const container = fieldGroupBody("Warunki naboru");
    if (!container) {
      root?.remove();
      return;
    }

    if (!root) {
      root = node("div", "configuration-inherit");
      root.id = "project-conditions-inherit";
    }
    if (root.parentElement !== container) container.prepend(root);
    root.replaceChildren();

    const status = recruitmentConditionsInheritanceStatus(db, object);
    const copy = node("div");
    copy.append(
      node("strong", "", "Dziedzicz warunki z projektu"),
    );
    const description = node("small");
    copy.append(description);

    const button = node(
      "button",
      "text-button",
      "↳ Dziedzicz warunki",
    );
    button.type = "button";

    if (!status.project) {
      button.disabled = true;
      description.textContent = "Najpierw przypisz projekt do naboru.";
    } else if (!status.projectFields.length) {
      button.disabled = true;
      description.textContent =
        "Przypisany projekt nie ma uzupełnionych warunków projektu.";
    } else if (!status.pendingFields.length) {
      button.disabled = true;
      button.textContent = "✓ Warunki są już ustawione";
      description.textContent = status.protectedFields.length
        ? "Wartości naboru pozostają nadrzędne. Dziedziczenie nie nadpisuje istniejących danych."
        : "Nabór ma już wartości odpowiadające projektowi.";
    } else {
      button.disabled = busy;
      button.textContent =
        "↳ Uzupełnij z projektu (" + status.pendingFields.length + ")";
      const protectedText = status.protectedFields.length
        ? " " +
          status.protectedFields.length +
          " istniejących pól naboru pozostanie bez zmian."
        : "";
      description.textContent =
        "Skopiuje tylko brakujące warunki jako niezależny snapshot." +
        protectedText;
      button.onclick = action(async () => {
        await data("INHERIT_PROJECT_CONDITIONS", {
          objectId: object.id,
        });
      });
    }

    root.append(copy, button);
  }

  function renderFundingMetadataInheritance(object) {
    let root = $("funding-metadata-inherit");
    if (object.type !== "recruitment") {
      root?.remove();
      return;
    }

    const container = fundingMetadataGroupBody();
    if (!container) {
      root?.remove();
      return;
    }

    if (!root) {
      root = node("div", "configuration-inherit");
      root.id = "funding-metadata-inherit";
    }
    if (root.parentElement !== container) container.prepend(root);
    root.replaceChildren();

    const status = fundingMetadataInheritanceStatus(db, object);
    const copy = node("div");
    copy.append(
      node("strong", "", "Dziedzicz dane finansowania z projektu"),
    );
    const description = node("small");
    copy.append(description);

    const button = node(
      "button",
      "text-button",
      "↳ Dziedzicz dane finansowania",
    );
    button.type = "button";

    if (!status.project) {
      button.disabled = true;
      description.textContent = "Najpierw przypisz projekt do naboru.";
    } else if (!status.projectFields.length) {
      button.disabled = true;
      description.textContent =
        "Przypisany projekt nie ma uzupełnionych zasad, daty ani źródła weryfikacji finansowania.";
    } else if (!status.pendingFields.length) {
      button.disabled = true;
      button.textContent = "✓ Pola finansowania są już ustawione";
      description.textContent = status.protectedFields.length
        ? "Dane naboru pozostają nadrzędne. Dziedziczenie nie nadpisuje istniejących wartości."
        : "Nabór ma już wartości odpowiadające projektowi.";
    } else {
      button.disabled = busy;
      button.textContent =
        "↳ Uzupełnij z projektu (" + status.pendingFields.length + ")";
      const protectedText = status.protectedFields.length
        ? " " +
          status.protectedFields.length +
          " istniejących pól naboru pozostanie bez zmian."
        : "";
      description.textContent =
        "Skopiuje tylko brakujące pola jako niezależny snapshot." +
        protectedText;
      button.onclick = action(async () => {
        await data("INHERIT_PROJECT_FUNDING_METADATA", {
          objectId: object.id,
        });
      });
    }

    root.append(copy, button);
  }

  function renderReferenceObjectPicker(root, definition) {
    const referencedType = definition.references;
    const candidates = db.objects.filter((object) => object.type === referencedType);
    const geographyByObject = buildGeographySearchIndex(
      db.geographies || [],
      globalThis.BurbotGeography?.catalog || [],
    );

    if (db.geographies?.length) void ensureGeographyCatalog().catch(error => notice(error.message, true));
    const picker = node("div", "reference-object-picker");
    const selected = node("div", "reference-object-picker-selected");
    const search = document.createElement("input");
    search.type = "search";
    search.className = "object-picker-search reference-object-picker-search";
    search.autocomplete = "off";
    search.spellcheck = false;
    const typeLabel =
      BurbotSchema[referencedType]?.label ||
      (referencedType === "project" ? "Projekt" : referencedType);
    search.placeholder = "Szukaj: " + typeLabel.toLocaleLowerCase("pl-PL") + "…";
    search.setAttribute("aria-label", "Szukaj obiektu referencyjnego");

    const feedback = node("div", "object-picker-search-feedback");
    const results = node("div", "reference-object-picker-results");
    const footer = node("div", "reference-object-picker-footer");
    picker.append(selected, search, feedback, results, footer);
    root.append(picker);

    let query = "";

    const candidateMeta = (object) => {
      const meta = [];
      if (object.values?.number) meta.push("Numer " + object.values.number);
      if (object.values?.external_number)
        meta.push(String(object.values.external_number));
      if (object.values?.nip) meta.push("NIP " + object.values.nip);
      if (object.importKey) meta.push(String(object.importKey));
      return meta.join(" · ");
    };

    const searchDocument = (object) =>
      createObjectSearchDocument(
        object,
        C.displayName(object),
        BurbotSchema[object.type]?.label || object.type,
        geographyByObject.get(object.id) || {},
      );

    const selectObject = (object) => {
      draft = object.id;
      renderResults();
      controls();
    };

    const visibleButtons = () =>
      Array.from(results.querySelectorAll("button.reference-object-option"));

    const moveFocus = (button, direction) => {
      const buttons = visibleButtons();
      if (!buttons.length) return;
      const current = Math.max(0, buttons.indexOf(button));
      buttons[(current + direction + buttons.length) % buttons.length].focus();
    };

    const optionButton = (object) => {
      const button = node("button", "object-option reference-object-option");
      button.type = "button";
      button.dataset.objectId = object.id;
      const isSelected = String(object.id) === String(draft);
      button.setAttribute("aria-selected", String(isSelected));
      button.disabled = busy;

      const copy = node("span", "object-option-copy");
      copy.append(node("strong", "object-option-name", C.displayName(object)));
      const meta = candidateMeta(object);
      if (meta) copy.append(node("small", "object-option-meta", meta));
      button.append(copy);
      if (isSelected)
        button.append(node("span", "object-option-current", "✓"));

      button.onclick = () => selectObject(object);
      button.onkeydown = (event) => {
        if (event.key === "ArrowDown") {
          event.preventDefault();
          moveFocus(button, 1);
        } else if (event.key === "ArrowUp") {
          event.preventDefault();
          moveFocus(button, -1);
        } else if (event.key === "Escape") {
          event.preventDefault();
          search.focus();
        }
      };
      return button;
    };

    function renderSelected() {
      selected.replaceChildren();
      const current = candidates.find(
        (object) => String(object.id) === String(draft),
      );
      if (!current) {
        selected.hidden = true;
        return;
      }
      selected.hidden = false;
      const copy = node("span", "reference-object-picker-selected-copy");
      copy.append(
        node("small", "reference-object-picker-selected-label", "Wybrano"),
        node("strong", "", C.displayName(current)),
      );
      const meta = candidateMeta(current);
      if (meta) copy.append(node("small", "object-option-meta", meta));
      const clear = node("button", "text-button reference-object-picker-clear", "Wyczyść");
      clear.type = "button";
      clear.disabled = busy;
      clear.onclick = () => {
        draft = "";
        renderResults();
        controls();
        search.focus();
      };
      selected.append(copy, clear);
    }

    function renderResults() {
      renderSelected();
      results.replaceChildren();
      feedback.replaceChildren();

      const compiled = compileObjectSearch(query);
      search.classList.toggle("is-invalid", Boolean(compiled.error));
      search.setAttribute("aria-invalid", String(Boolean(compiled.error)));

      if (compiled.error) {
        feedback.append(
          node("small", "object-picker-search-error", compiled.error),
        );
        footer.textContent = "Niepoprawne wyszukiwanie";
        return;
      }

      feedback.append(
        node(
          "small",
          "object-picker-search-hint",
          "Tekst · * wildcard · /regex/i · name: · number: · nip: · id: · geo:",
        ),
      );

      const matches = candidates.filter((object) =>
        compiled.matches(searchDocument(object)),
      );
      footer.textContent =
        matches.length +
        (matches.length === 1 ? " wynik" : " wyników") +
        " · " +
        typeLabel;

      if (!matches.length) {
        results.append(
          node(
            "div",
            "reference-object-picker-empty",
            query
              ? "Brak pasujących obiektów."
              : "Brak obiektów tego typu w workspace.",
          ),
        );
        return;
      }

      for (const object of matches) results.append(optionButton(object));
    }

    search.oninput = () => {
      query = search.value;
      renderResults();
    };
    search.onkeydown = (event) => {
      const buttons = visibleButtons();
      if (event.key === "ArrowDown" && buttons.length) {
        event.preventDefault();
        buttons[0].focus();
      } else if (event.key === "ArrowUp" && buttons.length) {
        event.preventDefault();
        buttons.at(-1).focus();
      } else if (event.key === "Enter" && buttons.length) {
        event.preventDefault();
        buttons[0].click();
      }
    };

    renderResults();
  }

  function renderFieldEvidence(root) {
    if (!active || !chosen()) return;

    const section = node("details", "field-evidence-editor");
    const evidenceKey = objectId + "/" + keyOf(active);
    section.open = evidenceExpanded.has(evidenceKey) || !!evidenceCandidate || evidencePicking;
    section.addEventListener("toggle", () => {
      if (!section.isConnected) return;
      if (section.open) evidenceExpanded.add(evidenceKey);
      else evidenceExpanded.delete(evidenceKey);
    });
    const header = node("summary", "field-evidence-header");
    const headerCopy = node("div");
    headerCopy.append(
      node("strong", "", "Źródła potwierdzające"),
      node("small", "", "Opcjonalne źródła potwierdzające wartość pola."),
    );
    const count = fieldEvidenceFor().length;
    header.append(
      headerCopy,
      node("span", "field-evidence-count", count ? String(count) : "0"),
    );
    section.append(header);

    const tools = node("div", "field-evidence-tools");
    const pick = node(
      "button",
      "text-button field-evidence-action",
      picking && evidencePicking ? "Anuluj wybór" : "Wybierz element",
    );
    pick.type = "button";
    pick.disabled = !port || busy || (picking && !evidencePicking);
    pick.onclick = action(async () => {
      if (picking && evidencePicking) {
        await rpc("STOP");
        evidencePicking = false;
        return;
      }
      if (picking) await rpc("STOP");
      evidencePicking = true;
      await rpc("PICK");
    });

    const selection = node(
      "button",
      "text-button field-evidence-action",
      "Użyj zaznaczenia",
    );
    selection.type = "button";
    selection.disabled = !port || busy || picking;
    selection.onclick = action(async () => {
      evidencePicking = false;
      acceptEvidenceCapture(await rpc("SELECTION"));
    });

    const page = node(
      "button",
      "text-button field-evidence-action",
      "Użyj URL strony",
    );
    page.type = "button";
    page.disabled = !port || busy || picking;
    page.onclick = action(async () => {
      evidencePicking = false;
      acceptEvidenceCapture(createPageUrlCandidate(await rpc("URL")));
    });
    tools.append(pick, selection, page);
    section.append(tools);

    if (evidenceCandidate) {
      const previewBox = node("div", "field-evidence-preview");
      const methodLabel = node("label", "", "Odczytaj jako");
      const method = node("select", "field-evidence-method");
      method.id = "evidence-method";
      methodLabel.htmlFor = method.id;
      evidenceCandidate.options.forEach((option, index) =>
        method.append(new Option(option.label, String(index))),
      );
      method.value = String(evidenceMethodIndex);
      method.disabled = busy;
      method.onchange = () => {
        evidenceMethodIndex = Number(method.value);
        renderEditor();
        controls();
      };

      const option = evidenceCandidate.options[evidenceMethodIndex];
      previewBox.append(
        methodLabel,
        method,
        node("small", "field-evidence-source", evidenceCandidate.pageUrl),
        node("div", "field-evidence-sample", option?.raw || ""),
      );

      const actions = node("div", "field-evidence-preview-actions");
      const cancel = node("button", "text-button", "Anuluj");
      cancel.type = "button";
      cancel.disabled = busy;
      cancel.onclick = () => {
        evidenceCandidate = null;
        evidenceMethodIndex = 0;
        renderEditor();
        controls();
      };
      const saveEvidence = node("button", "field-evidence-save", "Dodaj źródło");
      saveEvidence.type = "button";
      saveEvidence.disabled = busy || !option;
      saveEvidence.onclick = action(async () => {
        const selected = active;
        const capture = evidenceCandidate;
        const selectedOption = capture?.options[evidenceMethodIndex];
        if (!selected || !capture || !selectedOption)
          throw Error("Wybierz evidence.");
        if ((await rpc("URL")) !== capture.pageUrl)
          throw Error("Strona się zmieniła. Wybierz evidence ponownie.");

        await data("ADD_FIELD_EVIDENCE", {
          objectId,
          field: selected.field,
          target: selected.target,
          candidate: createCapturedExtractionInput(capture, selectedOption),
        });
        evidenceCandidate = null;
        evidenceMethodIndex = 0;
        notice("Źródło dodane.");
      });
      actions.append(cancel, saveEvidence);
      previewBox.append(actions);
      section.append(previewBox);
    }

    const list = node("div", "field-evidence-list");
    for (const entry of fieldEvidenceFor()) {
      const row = node("div", "field-evidence-row");
      const copy = node("div", "field-evidence-copy");
      const sourceLink = node("a", "field-evidence-source", entry.pageUrl);
      sourceLink.href = entry.pageUrl;
      sourceLink.target = "_blank";
      sourceLink.rel = "noopener noreferrer";
      copy.append(
        node("strong", "", evidenceKindLabel(entry)),
        node("span", "field-evidence-raw", entry.rawValue),
        sourceLink,
      );
      const remove = node("button", "text-button danger", "Usuń");
      remove.type = "button";
      remove.disabled = busy;
      remove.onclick = action(async () => {
        await data("REMOVE_FIELD_EVIDENCE", {
          objectId,
          evidenceId: entry.id,
        });
        notice("Źródło usunięte.");
      });
      row.append(copy, remove);
      list.append(row);
    }
    if (!count) {
      list.append(
        node(
          "div",
          "field-evidence-empty",
          "Nie dodano źródeł potwierdzających. To pole jest opcjonalne.",
        ),
      );
    }
    section.append(list);
    root.append(section);
  }

  function renderEditor() {
    const info = activeInfo();
    $("capture-area").hidden = !info;
    $("capture-hint").hidden = !chosen() || !!info;
    if (!info) return;
    const { definition, values } = info;
    $("active-label").textContent = definition.label;
    $("active-context").textContent = active.context || "";
    $("capture-source").hidden = !candidate;
    if (candidate) {
      $("capture-acquire").open = true;
      $("method").replaceChildren(
        ...candidate.options.map((o, i) => new Option(o.label, String(i))),
      );
      $("method").value = String(methodIndex);
      const option = candidate.options[methodIndex];
      const locator = option?.selectorVersion?.recipes[0]?.parts[0]?.locators[0];
      const target = locator && (
        locator.kind === "css_path" ? "CSS " + locator.selector :
        locator.kind === "xpath" ? "XPath " + locator.expression :
        locator.kind === "element_id" ? "Element ID " + locator.elementId :
        "Text quote"
      );
      const literal = option?.extraction.type === "selection";
      const method = literal ? "Requires the original text." :
        option?.extraction.type === "text" ? "Reads the current text as it changes." : "";
      const advice = literal && !candidate.options.some((item) => item.extraction.type === "text")
        ? " Pick the intended element to preview its whole text."
        : "";
      $("capture-target").textContent = target ? target + " · 1 match. " + method + advice : "";
      $("sample").textContent = option?.raw || "";
    }
    const root = $("value-control");
    root.replaceChildren();
    let input = null;
    if (definition.type === "reference") {
      renderReferenceObjectPicker(root, definition);
    } else if (definition.type === "enum") {
      input = node("select");
      input.append(
        new Option(
          definition.allowEmpty
            ? definition.emptyLabel || "Nie ustawiono"
            : "Wybierz…",
          "",
        ),
      );
      const options = Object.entries(definition.options);
      for (const [value, label] of options)
        input.append(new Option(label, value));
      if (
        C.hasValue(draft) &&
        !options.some(([value]) => String(value) === String(draft))
      )
        input.append(new Option("Zapisana wartość: " + draft, draft));
      input.value = String(draft);
    } else if (definition.type === "boolean") {
      input = node("input");
      input.type = "checkbox";
      input.checked = draft === true;
      input.indeterminate = draft === "";
      const label = node("label", "toggle-control");
      label.append(input, node("span", "", "Tak"));
      root.append(label);
    } else {
      input = node(definition.multiline ? "textarea" : "input");
      if (input.tagName === "INPUT")
        input.type =
          definition.type === "date"
            ? "date"
            : definition.type === "time"
              ? "time"
              : definition.type === "url"
                ? "url"
                : definition.type === "email"
                ? "email"
                : definition.type === "phone"
                  ? "tel"
                  : definition.type === "integer"
                    ? "number"
                    : "text";
      if (["money", "percentage", "number"].includes(definition.type))
        input.inputMode = "decimal";
      if (definition.type === "integer") {
        input.step = "1";
        if (definition.min !== undefined) input.min = definition.min;
        if (definition.max !== undefined) input.max = definition.max;
      }
      input.value = String(draft);
      if (
        Number.isInteger(definition.maxLength) &&
        definition.maxLength > 0 &&
        "maxLength" in input
      ) {
        input.maxLength = definition.maxLength;
      }
    }
    if (input) {
      input.id = "edit-value";
      input.setAttribute("aria-describedby", "converted");
      input.disabled = busy;
      let characterCount = null;
      const refreshCharacterCount = () => {
        if (!characterCount) return;
        characterCount.textContent =
          String(input.value.length) +
          "/" +
          String(definition.maxLength) +
          " znaków";
      };
      input.oninput = () => {
        draft = definition.type === "boolean" ? input.checked : input.value;
        input.indeterminate = false;
        refreshCharacterCount();
        controls();
      };
      if (definition.type !== "boolean") {
        root.append(input);
        if (
          Number.isInteger(definition.maxLength) &&
          definition.maxLength > 0
        ) {
          characterCount = node("small", "field-char-count");
          root.append(characterCount);
          refreshCharacterCount();
        }
      }
    }
    if (definition.type === "url" && C.hasValue(values[active.field])) {
      try {
        const href = C.coerce(values[active.field], "url"),
          link = node("a", "open-link", "Otwórz zapisaną stronę ↗");
        link.href = href;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        root.append(link);
      } catch {}
    }
    const evidenceRoot = $("field-evidence");
    evidenceRoot.replaceChildren();
    renderFieldEvidence(evidenceRoot);

    const rule = activeRule();
    $("rule-details").hidden = !candidate && !rule;
    $("rule").textContent = JSON.stringify(
      candidate
        ? {
            pageUrl: candidate.pageUrl,
            selector: candidate.selector,
            extraction: candidate.options[methodIndex]?.extraction,
          }
        : rule,
      null,
      2,
    );
    let treeRoot = $("selector-tree-editor");
    if (treeRoot) treeRoot.remove();
    if (rule?.selectorTree && !candidate) {
      treeRoot = node("div");
      treeRoot.id = "selector-tree-editor";
      $("rule-details").append(treeRoot);
      renderSelectorTreeEditor(treeRoot, rule, {
        write: async (op, payload) => { await data(op, payload); render(); },
        evaluate: async (version) => {
          const selectorTree = structuredClone(rule.selectorTree);
          selectorTree.versions = [{ ...version, status: "active" }];
          selectorTree.selector.activeVersionUuid = version.uuid;
          validateSelectorTree(selectorTree);
          const results = await rpc("RUN", { rules: [{ ...rule, selectorTree }] });
          if (!results[0]?.evaluation) throw Error(results[0]?.error || "Selector did not return diagnostics.");
          return results[0].evaluation;
        },
        error: (error) => notice(error.message || String(error), true),
      });
    }
  }
  function controls() {
    for (const row of $("workspace").querySelectorAll(".field-row")) row.disabled = busy;
    $("pick").disabled = !port || !active || busy || evidencePicking;
    $("pick").textContent = picking && !evidencePicking ? "Anuluj wybór" : "Wybierz element";
    $("selected-text").disabled = !port || !active || busy || evidencePicking;
    $("page-url").disabled = !port || !active || busy || evidencePicking;
    $("connect").disabled = busy;
    $("connect").hidden = Boolean(port);
    $("connect").textContent = "Ponów połączenie";
    $("preview").disabled =
      !port ||
      !chosen() ||
      busy ||
      !db.rules.some((r) => r.objectId === objectId);
    $("apply").disabled = !preview?.results.length || busy;
    $("save").disabled = busy || !active;
    $("deselect").disabled = busy;
    $("method").disabled = busy;
    $("delete").disabled = busy;
    $("export").disabled = busy;
    if (!active) return;
    $("converted").classList.remove("error");
    $("edit-value")?.removeAttribute("aria-invalid");
    try {
      const definition = activeInfo().definition;
      const clearingOptionalValue =
        definition.allowEmpty === true &&
        String(draft ?? "").trim() === "";

      if (clearingOptionalValue) {
        $("converted").textContent =
          definition.emptyLabel || "Wartość zostanie wyczyszczona.";
        $("save").disabled = busy;
      } else {
        const value = C.coerceField(draft, definition, db);
        $("converted").textContent = candidate
          ? "Wartość do zapisania: " + C.formatValue(value, definition, db)
          : activeRule()
            ? "Zmiana zachowa istniejącą regułę odczytu ze strony."
            : "Wartość wpisana ręcznie. Możesz też pobrać ją ze strony.";
        $("save").disabled = busy || (candidate && !port);
      }
    } catch (error) {
      const empty = String(draft ?? "").trim() === "";
      $("converted").textContent = validationMessage(error, activeInfo().definition);
      $("converted").classList.toggle("error", !empty);
      $("edit-value")?.setAttribute("aria-invalid", String(!empty));
      $("save").disabled = true;
    }
    $("save").textContent = busy ? "Proszę czekać…" : candidate
      ? "Zapisz regułę i przejdź dalej"
      : "Zapisz wartość i przejdź dalej";
  }

  function validationMessage(error, definition) {
    const message = String(error.message || error);
    const messages = {
      "Choose or enter a value.": "Wybierz lub wpisz wartość, aby ją zapisać.",
      "The value is empty.": "Wpisz wartość, aby ją zapisać.",
      "Value is too long.": "Wartość jest zbyt długa (maksymalnie 100 000 znaków).",
      "Choose one of the available options.": "Wybierz jedną z dostępnych opcji.",
      "Choose Yes or No.": "Wybierz Tak lub Nie.",
      "Choose a geography value from search results.": "Wybierz obszar z wyników wyszukiwania.",
      "Choose an existing project. Create it from the page first if needed.": "Wybierz istniejący projekt z listy.",
      "NIP must contain 10 digits.": "NIP musi zawierać 10 cyfr.",
      "Enter an amount in PLN. Currency conversion is not automatic.": "Wpisz kwotę w PLN. Waluty nie są przeliczane automatycznie.",
      "Enter a value without a currency.": "Wpisz liczbę bez oznaczenia waluty.",
      "Enter a whole number.": "Wpisz liczbę całkowitą.",
      "Ambiguous number. Use spaces for thousands, e.g. 1 234.": "Oddziel tysiące spacją (np. 1 234), a część dziesiętną przecinkiem.",
      "Number is outside the supported range.": "Liczba przekracza obsługiwany zakres.",
      "Use a valid ISO date-time.": "Wpisz datę i godzinę w formacie ISO, np. 2026-09-28T10:00:00Z.",
      "Use YYYY-MM-DD or DD.MM.YYYY.": "Wpisz datę w formacie RRRR-MM-DD lub DD.MM.RRRR.",
      "Invalid calendar date.": "Wpisz istniejącą datę w kalendarzu.",
      "Use HH:MM, for example 10:00.": "Wpisz godzinę w formacie GG:MM, np. 10:00.",
      "Use a valid time between 00:00 and 23:59.": "Wpisz godzinę od 00:00 do 23:59.",
    };
    if (messages[message]) return messages[message];
    const length = message.match(
      /^Value exceeds maximum length of (\d+) characters\.$/,
    );
    if (length)
      return `Wartość jest zbyt długa (maksymalnie ${length[1]} znaków).`;
    if (definition.type === "url") return "Wpisz pełny adres strony, np. https://example.pl.";
    const range = message.match(/^Value must be between (.+) and (.+)\.$/);
    if (range) return `Wpisz wartość od ${range[1]} do ${range[2]}.`;
    if (/number|thousands grouping/i.test(message)) {
      return definition.type === "percentage"
        ? "Wpisz procent jako liczbę, np. 80 lub 80,5."
        : "Wpisz liczbę, np. 5 000 lub 1 234,56.";
    }
    return message;
  }
  function publishActiveObject(nextObjectId) {
    const workspace = $("workspace");
    const next = String(nextObjectId || "");
    if (workspace.dataset.activeObjectId === next) return;
    workspace.dataset.activeObjectId = next;
    window.dispatchEvent(
      new CustomEvent("burbot:active-object-changed", {
        detail: { objectId: next },
      }),
    );
  }

  function renderWorkspace() {
    const view = normalizedObjectView();

    if (!view) {
      // View is the only workspace boundary. Without it, do not keep showing
      // an arbitrary object from the full database.
      objectId = "";
      active = null;
      preview = null;
      resetCapture();
    } else if (
      !objectId ||
      !chosen() ||
      !objectInView(view, objectId)
    ) {
      objectId = objectsInView(db.objects, view).at(0)?.id || "";
      active = null;
      preview = null;
      resetCapture();
    }

    renderObjectViewIndicator();
    const object = chosen();
    publishActiveObject(object?.id || "");
    // Empty/no-View state is owned by the Active View panel above.
    $("empty").hidden = true;
    $("workspace").hidden = !object;
    descriptors = [];
    if (object) {
      $("object-kind").textContent =
        BurbotSchema[object.type]?.label || object.type;
      $("object-title").textContent = C.displayName(object);
      const fields = normalFields(object),
        businessFields = fields.filter(([, definition]) => !definition.system),
        count = businessFields.filter(([key]) => C.hasValue(object.values[key])).length;
      $("progress").textContent =
        count + " / " + businessFields.length + " fields completed";
      const rules = db.rules.filter((r) => r.objectId === objectId).length;
      $("rule-count").textContent = rules + (rules === 1 ? " rule" : " rules");
      $("progress-bar").max = businessFields.length || 1;
      $("progress-bar").value = count;
      const owner = object.id + "/" + object.type;
      const reuseFields = normalFieldOwner === owner && normalFieldRows.size === fields.length &&
        fields.every(([field]) => normalFieldRows.get(field)?.isConnected);
      if (!reuseFields) {
        $("fields").replaceChildren();
        normalFieldRows.clear();
        normalFieldOwner = owner;
      }
      const groups = new Map();
      for (const [field, definition] of fields) {
        if (reuseFields) {
          refreshNormalFieldRow(normalFieldRows.get(field), field, definition, object.values);
          continue;
        }
        if (!groups.has(definition.group)) {
          const section = node("section", "field-group");
          section.append(node("h2", "", definition.group));
          groups.set(definition.group, section);
          $("fields").append(section);
        }
        normalFieldRows.set(field, fieldRow(
          groups.get(definition.group),
          field,
          definition,
          object.values,
        ));
      }
      renderProjectConditionsInheritance(object);
      renderFundingMetadataInheritance(object);
      $("file-sources-section").hidden = false;
      $("geography-section").hidden = !BurbotSchema[object.type]?.geography;
      $("operator-assignments-section").hidden = !["project", "recruitment"].includes(object.type);

      const objectFiles = (db.fileSources || []).filter(
        (row) => row.objectId === object.id,
      );
      const objectRequirements = (db.documentRequirements || []).filter(
        (row) => row.objectId === object.id,
      );
      const representedFileIds = new Set();
      for (const requirement of objectRequirements) {
        if (requirement.original_file_source_id) {
          representedFileIds.add(requirement.original_file_source_id);
          continue;
        }
        const label = String(requirement.label || "")
          .trim()
          .toLocaleLowerCase("pl-PL");
        for (const fileId of requirement.source_file_source_ids || []) {
          const file = objectFiles.find((row) => row.id === fileId);
          const fileLabel = String(file?.display_name || file?.name || "")
            .trim()
            .toLocaleLowerCase("pl-PL");
          if (label && fileLabel === label) representedFileIds.add(fileId);
        }
      }
      const documentCount =
        objectRequirements.length +
        objectFiles.filter((row) => !representedFileIds.has(row.id)).length;
      const documentForm = pluralRules.select(documentCount);
      $("file-source-count").textContent = documentCount
        ? documentCount +
          " " +
          ["dokument", "dokumenty", "dokumentów"][
            documentForm === "one" ? 0 : documentForm === "few" ? 1 : 2
          ]
        : "Brak dokumentów";

      for (const [key, countId, forms] of [
        ["geographies", "geography-count", ["zakres", "zakresy", "zakresów"]],
        ["operatorAssignments", "operator-assignment-count", ["operator", "operatorzy", "operatorów"]],
        ["financingRules", "funding-status", ["wariant", "warianty", "wariantów"]],
        ["operatorContacts", "operator-contact-count", ["kontakt", "kontakty", "kontaktów"]],
      ]) {
        const count = (db[key] || []).filter(row => row.objectId === object.id).length;
        const form = pluralRules.select(count);
        $(countId).textContent = count ? count + " " + forms[form === "one" ? 0 : form === "few" ? 1 : 2] : "Brak " + forms[2];
      }
      const hasContacts = !!BurbotSchema[object.type]?.contacts;
      $("operator-contacts-section").hidden = !hasContacts;
      if (hasContacts && ($("operator-contacts-panel").open || active?.target?.kind === "operator_contact")) renderOperatorContacts(object);
      else $("operator-contacts").replaceChildren();

      const configured = !!BurbotSchema[object.type]?.configuration;
      $("funding-section").hidden = !configured;
      if (configured && ($("funding-panel").open || active?.target?.kind === "funding")) renderFunding(object);
      else $("funding").replaceChildren();
      if (active && !descriptors.some((d) => keyOf(d) === keyOf(active))) {
        active = null;
        resetCapture();
      }
    }
    $("results").hidden = !preview;
    renderEditor();
    controls();
    void syncObjectWorkflowControls();
    restoreViewportAnchor();
    window.dispatchEvent(new Event("burbot:workspace-rendered"));
  }
  function renderFailure(error) {
    console.error("Burbot workspace render failed", error);

    // Keep the sidepanel usable even if one imported object contains a value
    // that a specialized editor cannot render. Never let one object turn the
    // whole sidepanel into an empty white surface.
    try {
      const object = chosen();
      // Disable auxiliary object renderers while the core editor is in the
      // failure state. They listen to this contract and otherwise could repeat
      // the same object-specific failure independently.
      publishActiveObject("");
      $("empty").hidden = true;
      $("workspace").hidden = !object;

      if (object) {
        $("object-kind").textContent =
          BurbotSchema[object.type]?.label || object.type || "Obiekt";
        $("object-title").textContent = C.displayName(object);
        $("progress").textContent = "Nie udało się wyrenderować szczegółów";
        $("rule-count").textContent = "";
        $("progress-bar").max = 1;
        $("progress-bar").value = 0;
      }

      $("fields").replaceChildren();
      for (const id of [
        "operator-contacts-section",
        "file-sources-section",
        "geography-section",
        "funding-section",
      ]) {
        const section = $(id);
        if (section) section.hidden = true;
      }
      $("results").hidden = true;
      $("capture-area").hidden = true;
      $("capture-hint").hidden = true;

      const message =
        error instanceof Error ? error.message : String(error);
      notice(
        "Nie udało się wyświetlić szczegółów tego obiektu: " + message,
        true,
      );
    } catch (fallbackError) {
      console.error("Burbot workspace fallback render failed", fallbackError);
    }
  }

  function render() {
    try {
      renderWorkspace();
    } catch (error) {
      renderFailure(error);
    }
  }

  function action(handler) {
    return async (event) => {
      event?.preventDefault();
      if (busy) return;
      busy = true;
      controls();
      try {
        await handler(event);
      } catch (error) {
        notice(error.message, true);
        try {
          await data("GET");
        } catch {}
        preview = null;
      } finally {
        busy = false;
        render();
      }
    };
  }

  $("connect").onclick = () => {
    void connect();
  };
  $("pick").onclick = action(async () => {
    evidencePicking = false;
    await rpc(picking ? "STOP" : "PICK");
  });
  for (const id of ["funding-panel", "operator-contacts-panel"]) {
    $(id).addEventListener("toggle", () => { if (ready) render(); });
  }
  $("selected-text").onclick = action(async () => {
    acceptCapture(await rpc("SELECTION"));
  });
  $("page-url").onclick = action(async () => {
    const url = await rpc("URL");
    acceptCapture(createPageUrlCandidate(url));
  });
  $("method").onchange = () => {
    methodIndex = Number($("method").value);
    updateDraftFromCapture();
    publishSelectorPreview();
    renderEditor();
    controls();
  };
  $("deselect").onclick = () => {
    const previous = active;
    if (port && picking) void rpc("STOP").catch(() => {});
    active = null;
    resetCapture();
    scheduleWorkspaceUiPersist();
    render();
    if (previous) {
      const selector = `.field-row[data-field="${CSS.escape(previous.field)}"][data-target="${CSS.escape(C.targetKey(previous.target))}"]`;
      document.querySelector(selector)?.focus({ preventScroll: true });
    }
  };
  $("save").onclick = action(async () => {
    const id = objectId,
      selected = active,
      epoch = viewEpoch,
      revision = db.revision,
      value = draft,
      capture = candidate;
    const payload = {
      objectId: id,
      field: selected.field,
      target: selected.target,
      value,
      expectedRevision: revision,
    };
    if (capture) {
      const option = capture.options[methodIndex];
      if (!option) throw Error("Choose an extraction method.");
      if ((await rpc("URL")) !== capture.pageUrl || epoch !== viewEpoch)
        throw Error("The page changed. Capture the value again.");
      payload.candidate = createCapturedExtractionInput(capture, option);
    }
    const clearingOptionalValue =
      selected &&
      activeInfo()?.definition?.allowEmpty === true &&
      String(value ?? "").trim() === "";
    await data(
      capture && !clearingOptionalValue ? "ASSIGN" : "EDIT",
      payload,
    );
    if (epoch !== viewEpoch) return;
    // Continue within the object or the chosen configuration item, not an
    // unrelated document whose requirements have never been configured.
    const siblings = descriptors.filter(
      (d) => C.targetKey(d.target) === C.targetKey(selected.target),
    );
    const index = siblings.findIndex((d) => keyOf(d) === keyOf(selected));
    const next = siblings.slice(index + 1).find((d) => {
      const info = C.fieldContext(db, chosen(), d.field, d.target);
      return !C.hasValue(info.values[d.field]);
    });
    active = next || null;
    if (next?.target) expanded.add(next.target.kind + ":" + next.target.id);
    resetCapture();
    scheduleWorkspaceUiPersist();
    notice(
      clearingOptionalValue
        ? "Wartość wyczyszczona."
        : capture
          ? "Reguła odczytu zapisana."
          : "Wartość zapisana.",
    );
    requestAnimationFrame(() => {
      if (next) {
        ($("edit-value") || $("value-control").querySelector("input, button"))?.focus({ preventScroll: true });
      } else {
        const selector = `.field-row[data-field="${CSS.escape(selected.field)}"][data-target="${CSS.escape(C.targetKey(selected.target))}"]`;
        document.querySelector(selector)?.focus({ preventScroll: true });
      }
    });
  });
  $("preview").onclick = action(async () => {
    const id = objectId,
      revision = db.revision,
      epoch = viewEpoch;
    const rules = db.rules.filter((r) => r.objectId === id);
    const results = await rpc("RUN", { rules });
    if (epoch !== viewEpoch || db.revision !== revision)
      throw Error("Page or object changed. Preview again.");
    const evaluations = results.filter((result) => result.evaluation).map((result) => ({ ruleId: result.ruleId, evaluation: result.evaluation }));
    if (evaluations.length) await data("SELECTOR_RECORD_EVALUATIONS", { objectId: id, evaluations, pageUrl });
    if (epoch !== viewEpoch || objectId !== id)
      throw Error("Page or object changed. Preview again.");
    const successful = [];
    $("result-list").replaceChildren();
    for (const result of results) {
      const rule = rules.find((r) => r.id === result.ruleId),
        row = node("div", "result");
      try {
        if (result.error) throw Error(result.error);
        const info = C.fieldContext(db, chosen(), rule.field, rule.target);
        const value = C.ruleValue(db, chosen(), rule, result.raw);
        row.textContent =
          info.definition.label +
          "\n" +
          C.formatValue(info.values[rule.field], info.definition, db) +
          " → " +
          C.formatValue(value, info.definition, db);
        successful.push({ ruleId: rule.id, raw: result.raw });
      } catch (error) {
        row.classList.add("error");
        row.textContent = (rule?.field || "Field") + ": " + error.message;
      }
      $("result-list").append(row);
    }
    preview = { objectId: id, revision: db.revision, results: successful };
    notice("Review the values before applying.");
  });
  $("apply").onclick = action(async () => {
    const snapshot = preview;
    await data("APPLY", {
      objectId: snapshot.objectId,
      expectedRevision: snapshot.revision,
      results: snapshot.results,
    });
    preview = null;
    resetCapture();
    notice("Successful results applied. Other values were kept.");
  });
  $("delete").onclick = action(async () => {
    if (
      !confirm(
        'Delete "' + C.displayName(chosen()) + '" and its extraction rules?',
      )
    )
      return;
    await data("DELETE", { objectId });
    objectId = "";
    active = null;
    resetCapture();
    scheduleWorkspaceUiPersist();
    $("more").open = false;
  });
  $("export").onclick = action(async () => {
    const saved = await data("GET");
    downloadJsonFile(
      aiViewExportFilename(),
      createAiViewExport({ state: saved, schema: BurbotSchema, includeWorkspaceProof: true }),
    );
    $("more").open = false;
  });
  browser.runtime.onMessage.addListener((message) => {
    if (message?.windowId !== windowId) return undefined;
    if (message.type === "BURBOT_CONNECT") void connect();
    if (message.type === "BURBOT_FOCUS")
      void receiveFocus(message).catch((error) => notice(error.message, true));
    // Never return the GET promise: creation broadcasts while holding the write queue.
    return undefined;
  });
  browser.tabs.onActivated.addListener((info) => {
    if (info.windowId !== windowId) return;
    disconnect();
    tabId = null;
    $("connection").textContent = "Połącz stronę, aby wydzielać wartości";
    render();
  });
  browser.tabs.onUpdated.addListener((id, change) => {
    if (id !== tabId) return;
    if (change.status === "loading") {
      disconnect();
      $("connection").textContent = "Page loading…";
      render();
    } else if (change.status === "complete" || change.url) void connect();
  });
  window.addEventListener("burbot:workspace-state-changed", (event) => {
    if (!event.detail?.state) return;
    adopt(event.detail.state);
    if (!busy && ready) render();
  });
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === "session" && changes[OBJECT_VIEW_STORAGE_KEY]) {
      const rawView = changes[OBJECT_VIEW_STORAGE_KEY].newValue;
      // Creation persists the new object in the draft before it updates
      // Active View, but the sidepanel can still observe the session change
      // before its local db mirror has adopted that draft. Refresh first so
      // the fresh object id is not filtered out as "missing".
      void data("GET", { refresh: true })
        .then(() => {
          objectView = normalizeObjectView(rawView, db.objects);
          switcherQuery = "";
          switcherType = "all";
          switcherScrollTop = 0;
          render();
        })
        .catch((error) => notice(error.message, true));
    }
  });
  window.addEventListener("burbot:geography-catalog-ready", () => { if (ready) render(); });
  window.addEventListener("burbot:commit-changed", () => {
    void syncObjectWorkflowControls();
  });
  window.addEventListener("pagehide", () => {
    void persistWorkspaceUi();
    disconnect();
  });
  return (async () => {
    windowId = (await browser.windows.getCurrent()).id;
    await data("GET");
    const [storedView, uiState] = await Promise.all([
      browser.storage.session.get(OBJECT_VIEW_STORAGE_KEY),
      readSidepanelUiState(windowId),
    ]);
    objectView = normalizeObjectView(
      storedView[OBJECT_VIEW_STORAGE_KEY],
      db.objects,
    );

    // The object switcher is only a navigator now. Do not restore the old
    // View-management query that used to live inside this popover.
    switcherQuery = "";
    switcherType = "all";
    switcherScrollTop = 0;
    focusStamp = uiState.workspace.focusStamp;
    expanded.clear();
    for (const key of uiState.workspace.expanded) expanded.add(key);

    if (
      uiState.workspace.objectId &&
      db.objects.some((object) => object.id === uiState.workspace.objectId)
    ) {
      objectId = uiState.workspace.objectId;
      const savedActive = uiState.workspace.active;
      if (savedActive?.objectId === objectId) {
        active = {
          field: savedActive.field,
          ...(savedActive.target ? { target: savedActive.target } : {}),
          ...(savedActive.context ? { context: savedActive.context } : {}),
        };
        resetCapture();
      }
    }

    ready = true;
    const pendingFocus = await data("GET_FOCUS", { windowId });
    if (pendingFocus?.stamp && pendingFocus.stamp !== focusStamp) {
      await receiveFocus(pendingFocus);
    } else {
      render();
    }
    scheduleWorkspaceUiPersist();
    window.dispatchEvent(new Event("burbot:workspace-ready"));
  })().catch((error) => { notice(error.message, true); throw error; });
})();
