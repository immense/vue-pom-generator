import { arrow, autoPlacement, autoUpdate, computePosition, offset, shift, type Placement } from "@floating-ui/dom";

import { AnnotationCommentEditor } from "./comment-editor";
import { formatAnnotations, formatSingleAnnotationPreview, referenceText, targetIdentityMatches, type AnnotationReference, type FormattedAnnotation, type OutputDetail } from "./format";
import { ANNOTATOR_ROOT_ATTR, ANNOTATOR_STYLES, SOURCE_OUTLINES_CLASS, sourceOutlineStyles } from "./styles";
import { measureToolbarPosition } from "./toolbar-position";
import { normalizeInlineText } from "./text-utils";
import { resolveVueComponentInfo, type VueDetectorOptions } from "./vue-detector";

export interface AnnotatorClientOptions extends VueDetectorOptions {
  outputDetail: OutputDetail;
  copyToClipboard: boolean;
  showComponentTree: boolean;
}

interface AnnotatorSettings {
  outputDetail: OutputDetail;
  copyToClipboard: boolean;
  showComponentTree: boolean;
  /** Outline every element with a source location while selecting. */
  showSourceOutlines: boolean;
}

interface AnnotationRecord extends FormattedAnnotation {
  id: string;
  pageX: number;
  pageY: number;
}

const SETTINGS_STORAGE_KEY = "vpg-annotator-settings";
const ANNOTATIONS_STORAGE_KEY = "vpg-annotator-annotations";
const TOOLBAR_POSITION_STORAGE_KEY = "vpg-annotator-toolbar-position";
const TOOLBAR_DRAGGING_CLASS = "vpg-annotator-toolbar--dragging";
const RUNTIME_GUARD = "__VUE_POM_GENERATOR_ANNOTATOR_RUNTIME__";
/**
 * Where an app registers a submit handler at runtime. Annotator options are serialized into the
 * injected client, so a function can't be passed through the Vite config.
 */
const SUBMIT_HOOK = "__VUE_POM_GENERATOR_ANNOTATOR_SUBMIT__";

/**
 * Receives every queued annotation at once, so feedback that only makes sense together is sent
 * together. Return true only after the submission is accepted: it clears exactly the submitted
 * records that are still unchanged, without an annotator success toast; the app owns success UI.
 * Any other return (false, undefined) or a throw retains the queue with visible feedback.
 */
export type AnnotatorSubmitHandler = (
  annotations: FormattedAnnotation[],
  context: { pageUrl: string },
) => boolean | Promise<boolean>;

declare global {
  interface Window {
    [RUNTIME_GUARD]?: AnnotatorRuntime;
    [SUBMIT_HOOK]?: AnnotatorSubmitHandler;
  }
}

interface ToolbarPosition {
  left: number;
  top: number;
}

interface ButtonOptions {
  primary?: boolean;
  pressed?: boolean;
  disabled?: boolean;
}

type ToolbarIconName = "drag" | "inspect" | "preview" | "copy" | "submit" | "clear" | "settings";

const TOOLBAR_ICON_MARKUP: Record<ToolbarIconName, string> = {
  drag: '<svg viewBox="0 0 16 16"><path d="M5 3h1v1H5zM10 3h1v1h-1zM5 7h1v1H5zM10 7h1v1h-1zM5 11h1v1H5zM10 11h1v1h-1z" fill="currentColor" stroke="none" /></svg>',
  inspect: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="4.5"/><path d="M8 1v2.5M8 12.5v2.5M1 8h2.5M12.5 8h2.5"/><circle cx="8" cy="8" r="0.9" fill="currentColor" stroke="none"/></svg>',
  preview: '<svg viewBox="0 0 16 16"><path d="M1.5 8s2.4-4 6.5-4 6.5 4 6.5 4-2.4 4-6.5 4-6.5-4-6.5-4Z"/><circle cx="8" cy="8" r="1.8"/></svg>',
  copy: '<svg viewBox="0 0 16 16"><path d="M6 2.5h6.5v9H6z"/><path d="M3.5 5.5H5v6.5h5.5v1.5h-7z"/></svg>',
  submit: '<svg viewBox="0 0 16 16"><path d="M14 2 2 7.5l5 1.5 1.5 5z"/><path d="M14 2 7 9"/></svg>',
  clear: '<svg viewBox="0 0 16 16"><path d="M2.5 4.5h11"/><path d="M6 2.5h4"/><path d="M5 4.5v8"/><path d="M8 4.5v8"/><path d="M11 4.5v8"/><path d="M4 4.5h8l-.6 9H4.6z"/></svg>',
  settings: '<svg viewBox="0 0 16 16"><path d="M8 2.2l1 .6 1.2-.2.8 1 .9.7-.3 1.2.5 1-.5 1 .3 1.2-.9.7-.8 1-1.2-.2-1 .6-1-.6-1.2.2-.8-1-.9-.7.3-1.2-.5-1 .5-1-.3-1.2.9-.7.8-1 1.2.2z"/><circle cx="8" cy="8" r="2.2"/></svg>',
};



function isInsideAnnotatorTree(node: EventTarget | null): boolean {
  if (node instanceof Text) node = node.parentElement;
  return node instanceof Element && !!node.closest(`[${ANNOTATOR_ROOT_ATTR}]`);
}

function getElementSummary(element: Element): string {
  const testId = element.getAttribute("data-testid");
  if (testId) {
    return `[data-testid="${testId}"]`;
  }

  const id = element.getAttribute("id");
  if (id) {
    return `${element.tagName.toLowerCase()}#${id}`;
  }

  const classes = Array.from(element.classList).slice(0, 2).join(".");
  return classes ? `${element.tagName.toLowerCase()}.${classes}` : element.tagName.toLowerCase();
}

function getElementPath(element: Element): string {
  const segments: string[] = [];
  let current: Element | null = element;
  let depth = 0;

  while (current && current !== document.body && depth < 8) {
    const summary = getElementSummary(current);
    segments.unshift(summary);
    current = current.parentElement;
    depth += 1;
  }

  return segments.join(" > ");
}

function getNearbyText(element: Element): string | undefined {
  const ownText = normalizeInlineText(element.textContent || undefined);
  if (ownText && ownText.length >= 2) {
    return ownText.length > 160 ? `${ownText.slice(0, 160)}...` : ownText;
  }

  const parentText = normalizeInlineText(element.parentElement?.textContent || undefined);
  if (parentText) {
    return parentText.length > 160 ? `${parentText.slice(0, 160)}...` : parentText;
  }

  return undefined;
}

function getNearbyLocator(element: Element): string | undefined {
  const testId = element.getAttribute("data-testid") || element.getAttribute("data-v-pom-testid");
  if (testId) {
    return `near \`[data-testid="${testId}"]\``;
  }

  const siblings = Array.from(element.parentElement?.children || [])
    .filter(sibling => sibling !== element)
    .slice(0, 3)
    .map(getElementSummary);

  return siblings.length ? `near ${siblings.map(value => `\`${value}\``).join(", ")}` : undefined;
}

function createFloatingArrow(): HTMLDivElement {
  const arrowEl = document.createElement("div");
  arrowEl.className = "vpg-annotator-arrow";
  arrowEl.setAttribute(ANNOTATOR_ROOT_ATTR, "");
  return arrowEl;
}

function toCssPixels(value: number): string {
  return `${Math.round(value)}px`;
}

/**
 * The primary side of a Floating UI placement token (e.g. `"top"` from
 * `"top-start"`). Used to derive the static side opposite the arrow. This
 * splits a CSS placement token on its separator, not source code.
 *
 * @example
 * placementPrimarySide("top-start") // "top"
 * placementPrimarySide("right") // "right"
 */
function placementPrimarySide(placement: string): string {
  /* eslint-disable no-restricted-syntax -- splitting a CSS placement token on its separator, not parsing source code */
  return placement.split("-")[0];
  /* eslint-enable no-restricted-syntax */
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function createButtonBase(label: string, onClick: () => void, options: ButtonOptions = {}): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `vpg-annotator-btn${options.primary ? " vpg-annotator-btn--primary" : ""}`;
  button.setAttribute(ANNOTATOR_ROOT_ATTR, "");
  button.setAttribute("aria-label", label);
  button.title = label;
  if (options.pressed) {
    button.setAttribute("aria-pressed", "true");
  }
  if (options.disabled) {
    button.disabled = true;
  }
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    onClick();
  });
  return button;
}

function createIcon(iconName: ToolbarIconName): HTMLSpanElement {
  const icon = document.createElement("span");
  icon.className = "vpg-annotator-icon";
  icon.setAttribute(ANNOTATOR_ROOT_ATTR, "");
  icon.setAttribute("aria-hidden", "true");
  icon.innerHTML = TOOLBAR_ICON_MARKUP[iconName];
  return icon;
}

function createButton(label: string, onClick: () => void, options: ButtonOptions = {}): HTMLButtonElement {
  const button = createButtonBase(label, onClick, options);
  button.textContent = label;
  return button;
}

function createIconButton(
  label: string,
  iconName: ToolbarIconName,
  onClick: () => void,
  options: ButtonOptions = {},
): HTMLButtonElement {
  const button = createButtonBase(label, onClick, options);
  button.classList.add("vpg-annotator-btn--icon");
  button.appendChild(createIcon(iconName));
  return button;
}

function createToolbarHandle(): HTMLDivElement {
  const handle = document.createElement("div");
  handle.className = "vpg-annotator-toolbar-handle";
  handle.setAttribute(ANNOTATOR_ROOT_ATTR, "");
  handle.setAttribute("title", "Drag annotator toolbar");
  handle.setAttribute("aria-hidden", "true");
  handle.appendChild(createIcon("drag"));
  return handle;
}

async function copyTextToClipboard(text: string) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "true");
  textarea.style.position = "fixed";
  textarea.style.top = "0";
  textarea.style.left = "0";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();

  const copied = document.execCommand("copy");
  textarea.remove();

  if (!copied) {
    throw new Error("Clipboard copy failed.");
  }
}

function targetMatches(submitted: Omit<AnnotationReference, "id">, current: Omit<AnnotationReference, "id">): boolean {
  return targetIdentityMatches(submitted, current)
    && submitted.component === current.component
    && submitted.uiText === current.uiText
    && submitted.pageUrl === current.pageUrl;
}

function cloneAnnotation<T extends FormattedAnnotation>(annotation: T): T {
  return { ...annotation, ...(annotation.references && { references: annotation.references.map(reference => ({ ...reference })) }) };
}

function annotationMatchesSubmitted(submitted: FormattedAnnotation, current: FormattedAnnotation): boolean {
  return submitted.comment === current.comment
    && targetMatches(submitted, current)
    && submitted.references?.length === current.references?.length
    && (submitted.references?.every((reference, index) => {
      const other = current.references?.[index];
      return other !== undefined && reference.id === other.id && targetMatches(reference, other);
    }) ?? true);
}

class AnnotatorRuntime {
  private readonly options: AnnotatorClientOptions;
  private readonly settings: AnnotatorSettings;
  private annotations: AnnotationRecord[] = [];
  private hoveredElement: Element | null = null;
  private inspectMode = false;
  private pendingAnnotation: AnnotationRecord | null = null;
  private editingAnnotationId: string | null = null;
  private commentEditor: AnnotationCommentEditor | null = null;
  private pickingReference = false;
  private toolbarEl!: HTMLDivElement;
  private markerLayerEl!: HTMLDivElement;
  private panelLayerEl!: HTMLDivElement;
  private highlightEl!: HTMLDivElement;
  private highlightLabelEl!: HTMLDivElement;
  private shieldEl!: HTMLDivElement;
  private toastEl: HTMLDivElement | null = null;
  private previewButton: HTMLButtonElement | null = null;
  private settingsButton: HTMLButtonElement | null = null;
  private currentPanelCleanup: (() => void) | null = null;
  private currentPanelEl: HTMLElement | null = null;
  private toastTimer: number | null = null;
  private toolbarPosition: ToolbarPosition | null = null;
  private placementTimer?: number;
  private cancelToolbarMeasurement?: () => void;
  private submitting = false;

  constructor(options: AnnotatorClientOptions) {
    this.options = options;
    this.settings = this.loadSettings();
    this.annotations = this.loadAnnotations();
    this.toolbarPosition = this.loadToolbarPosition();
  }

  mount() {
    this.ensureStyles();
    this.createChrome();
    this.renderToolbar();
    this.renderMarkers();
    this.attachGlobalListeners();
  }

  private ensureStyles() {
    if (document.getElementById("vpg-annotator-styles")) {
      return;
    }
    const style = document.createElement("style");
    style.id = "vpg-annotator-styles";
    style.textContent = ANNOTATOR_STYLES + sourceOutlineStyles(this.options.sourceAttribute);
    document.head.appendChild(style);
  }

  private createChrome() {
    this.toolbarEl = document.createElement("div");
    this.toolbarEl.className = "vpg-annotator-toolbar";
    this.toolbarEl.setAttribute(ANNOTATOR_ROOT_ATTR, "");

    this.markerLayerEl = document.createElement("div");
    this.markerLayerEl.className = "vpg-annotator-layer vpg-annotator-layer--markers";
    this.markerLayerEl.setAttribute(ANNOTATOR_ROOT_ATTR, "");

    this.panelLayerEl = document.createElement("div");
    this.panelLayerEl.className = "vpg-annotator-layer vpg-annotator-layer--panels";
    this.panelLayerEl.setAttribute(ANNOTATOR_ROOT_ATTR, "");

    this.highlightEl = document.createElement("div");
    this.highlightEl.className = "vpg-annotator-highlight";
    this.highlightEl.setAttribute(ANNOTATOR_ROOT_ATTR, "");
    this.highlightEl.hidden = true;

    this.highlightLabelEl = document.createElement("div");
    this.highlightLabelEl.className = "vpg-annotator-highlight-label";
    this.highlightLabelEl.setAttribute(ANNOTATOR_ROOT_ATTR, "");
    this.highlightEl.appendChild(this.highlightLabelEl);
    this.panelLayerEl.appendChild(this.highlightEl);

    this.shieldEl = document.createElement("div");
    this.shieldEl.className = "vpg-annotator-shield";
    this.shieldEl.setAttribute(ANNOTATOR_ROOT_ATTR, "");
    this.shieldEl.hidden = true;

    document.body.append(this.markerLayerEl, this.panelLayerEl, this.shieldEl, this.toolbarEl);
  }

  /** Outlines elements with a source location while selecting, unless turned off in settings. */
  private syncSourceOutlines() {
    document.documentElement.classList.toggle(SOURCE_OUTLINES_CLASS, this.inspectMode && this.settings.showSourceOutlines);
  }

  private renderToolbar() {
    // Every inspect-mode change re-renders the toolbar.
    this.syncSourceOutlines();
    this.toolbarEl.replaceChildren();

    const handle = createToolbarHandle();
    this.attachToolbarDrag(handle);

    const count = document.createElement("span");
    count.className = "vpg-annotator-count vpg-annotator-subtle";
    count.setAttribute(ANNOTATOR_ROOT_ATTR, "");
    count.textContent = `${this.annotations.length} annotation${this.annotations.length === 1 ? "" : "s"}`;

    const selectButton = createIconButton(this.inspectMode ? "Stop selecting" : "Select element", "inspect", () => {
      this.setInspectMode(!this.inspectMode);
    }, { primary: this.inspectMode, pressed: this.inspectMode });

    const previewButton = createIconButton("Preview annotations", "preview", () => this.openPreview(), {
      disabled: this.annotations.length === 0,
    });
    this.previewButton = previewButton;

    const copyButton = createIconButton("Copy annotations", "copy", () => this.copyAnnotations(), {
      disabled: this.annotations.length === 0,
    });

    // Only when the app has registered a handler; otherwise Copy is the way out.
    const submitButton = typeof window[SUBMIT_HOOK] === "function"
      ? createIconButton("Submit annotations", "submit", () => void this.submitAnnotations(), {
          disabled: this.submitting || this.annotations.length === 0,
        })
      : null;

    const clearButton = createIconButton("Clear annotations", "clear", () => this.clearAnnotations(), {
      disabled: this.annotations.length === 0,
    });

    const settingsButton = createIconButton("Annotator settings", "settings", () => this.openSettings());
    this.settingsButton = settingsButton;

    this.toolbarEl.append(handle, selectButton, previewButton, copyButton, ...(submitButton ? [submitButton] : []), clearButton, settingsButton, count);
    this.applyToolbarPosition();
  }

  private renderMarkers() {
    this.markerLayerEl.replaceChildren();
    for (const [index, annotation] of this.annotations.entries()) {
      const marker = document.createElement("button");
      marker.type = "button";
      marker.className = "vpg-annotator-marker";
      marker.setAttribute(ANNOTATOR_ROOT_ATTR, "");
      marker.textContent = String(index + 1);
      marker.style.left = toCssPixels(annotation.pageX);
      marker.style.top = toCssPixels(annotation.pageY - window.scrollY);
      marker.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.openInputForExistingAnnotation(annotation, marker);
      });
      this.markerLayerEl.appendChild(marker);
    }
  }

  private attachGlobalListeners() {
    this.shieldEl.addEventListener("mousemove", (event) => this.onShieldMouseMove(event));
    this.shieldEl.addEventListener("click", (event) => this.onShieldClick(event));
    // Coalesce application updates. Ignore our own marker, panel and position changes.
    const schedulePlacement = () => {
      if (!this.canPlaceAutomatically || this.placementTimer !== undefined) return;
      this.placementTimer = window.setTimeout(() => {
        this.placementTimer = undefined;
        if (this.toolbarEl.isConnected && this.canPlaceAutomatically) this.applyToolbarPosition();
      }, 100);
    };
    const mutations = new MutationObserver((records) => {
      if (!this.toolbarEl.isConnected) {
        mutations.disconnect();
        return;
      }
      if (this.canPlaceAutomatically && records.some(record => !isInsideAnnotatorTree(record.target))) schedulePlacement();
    });
    mutations.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    const onLayoutChange = (event: Event) => {
      if (!isInsideAnnotatorTree(event.target)) schedulePlacement();
    };
    for (const event of ["load", "animationend", "transitionend", "input", "change", "focusin", "focusout"]) {
      document.addEventListener(event, onLayoutChange, true);
    }
    window.addEventListener("scroll", () => {
      this.renderMarkers();
      schedulePlacement();
    }, true);
    window.addEventListener("resize", () => {
      this.renderMarkers();
      this.applyToolbarPosition();
    });
  }

  private loadSettings(): AnnotatorSettings {
    try {
      const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) as Partial<AnnotatorSettings> : {};
      return {
        outputDetail: parsed.outputDetail ?? this.options.outputDetail,
        copyToClipboard: parsed.copyToClipboard ?? this.options.copyToClipboard,
        showComponentTree: parsed.showComponentTree ?? this.options.showComponentTree,
        showSourceOutlines: parsed.showSourceOutlines ?? true,
      };
    }
    catch {
      return {
        outputDetail: this.options.outputDetail,
        copyToClipboard: this.options.copyToClipboard,
        showComponentTree: this.options.showComponentTree,
        showSourceOutlines: true,
      };
    }
  }

  private saveSettings() {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(this.settings));
    // Not renderToolbar(): it would replace the Settings button the open panel is anchored to.
    this.syncSourceOutlines();
  }

  private loadAnnotations(): AnnotationRecord[] {
    try {
      const raw = sessionStorage.getItem(ANNOTATIONS_STORAGE_KEY);
      if (!raw) {
        return [];
      }
      const parsed = JSON.parse(raw) as Record<string, AnnotationRecord[]> | AnnotationRecord[];
      if (Array.isArray(parsed)) {
        return parsed;
      }
      return Array.isArray(parsed[window.location.href]) ? parsed[window.location.href]! : [];
    }
    catch {
      return [];
    }
  }

  private saveAnnotations() {
    const store = { [window.location.href]: this.annotations };
    sessionStorage.setItem(ANNOTATIONS_STORAGE_KEY, JSON.stringify(store));
    this.renderToolbar();
    this.renderMarkers();
  }

  private loadToolbarPosition(): ToolbarPosition | null {
    try {
      const raw = localStorage.getItem(TOOLBAR_POSITION_STORAGE_KEY);
      if (!raw) {
        return null;
      }
      const parsed = JSON.parse(raw) as Partial<ToolbarPosition>;
      if (typeof parsed.left !== "number" || typeof parsed.top !== "number") {
        return null;
      }
      return { left: parsed.left, top: parsed.top };
    }
    catch {
      return null;
    }
  }

  private saveToolbarPosition() {
    try {
      if (!this.toolbarPosition) {
        localStorage.removeItem(TOOLBAR_POSITION_STORAGE_KEY);
        return;
      }
      localStorage.setItem(TOOLBAR_POSITION_STORAGE_KEY, JSON.stringify(this.toolbarPosition));
    }
    catch {
      // Ignore storage failures and keep the current in-memory position.
    }
  }

  private clampToolbarPosition(position: ToolbarPosition): ToolbarPosition {
    const margin = 12;
    const width = this.toolbarEl.offsetWidth || 0;
    const height = this.toolbarEl.offsetHeight || 0;
    const maxLeft = Math.max(margin, window.innerWidth - width - margin);
    const maxTop = Math.max(margin, window.innerHeight - height - margin);

    return {
      left: clamp(position.left, margin, maxLeft),
      top: clamp(position.top, margin, maxTop),
    };
  }

  private get canPlaceAutomatically() {
    return !this.toolbarPosition && !this.toolbarEl.classList.contains(TOOLBAR_DRAGGING_CLASS);
  }

  private cancelAutomaticPlacement() {
    window.clearTimeout(this.placementTimer);
    this.placementTimer = undefined;
    this.cancelToolbarMeasurement?.();
    this.cancelToolbarMeasurement = undefined;
  }

  private applyToolbarPosition() {
    this.cancelAutomaticPlacement();
    if (this.toolbarPosition) {
      this.toolbarPosition = this.clampToolbarPosition(this.toolbarPosition);
      this.setToolbarPosition(this.toolbarPosition);
    }
    else if (this.canPlaceAutomatically) {
      this.cancelToolbarMeasurement = measureToolbarPosition(this.toolbarEl, position => this.setToolbarPosition(position));
    }
  }

  private setToolbarPosition(position: ToolbarPosition) {
    this.toolbarEl.style.left = `${position.left}px`;
    this.toolbarEl.style.top = `${position.top}px`;
    this.toolbarEl.style.right = "auto";
    this.toolbarEl.style.bottom = "auto";
  }

  private attachToolbarDrag(handle: HTMLElement) {
    handle.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();

      this.cancelAutomaticPlacement();
      const rect = this.toolbarEl.getBoundingClientRect();
      const startX = event.clientX;
      const startY = event.clientY;
      const startLeft = rect.left;
      const startTop = rect.top;
      this.toolbarEl.classList.add(TOOLBAR_DRAGGING_CLASS);

      const onPointerMove = (moveEvent: PointerEvent) => {
        this.toolbarPosition = {
          left: startLeft + moveEvent.clientX - startX,
          top: startTop + moveEvent.clientY - startY,
        };
        this.applyToolbarPosition();
      };

      const onPointerUp = () => {
        this.toolbarEl.classList.remove(TOOLBAR_DRAGGING_CLASS);
        window.removeEventListener("pointermove", onPointerMove);
        window.removeEventListener("pointerup", onPointerUp);
        window.removeEventListener("pointercancel", onPointerUp);
        if (this.toolbarPosition) this.saveToolbarPosition();
        else this.applyToolbarPosition();
      };

      window.addEventListener("pointermove", onPointerMove);
      window.addEventListener("pointerup", onPointerUp);
      window.addEventListener("pointercancel", onPointerUp);
    });
  }

  private setInspectMode(next: boolean) {
    if (this.pickingReference) {
      this.finishReferencePick();
      return;
    }
    this.inspectMode = next;
    this.shieldEl.hidden = !next;
    this.highlightEl.hidden = !next;
    if (!next) {
      this.hoveredElement = null;
      this.highlightEl.hidden = true;
    }
    this.closePanel();
    this.renderToolbar();
  }

  private stopInspectModePreservingPending() {
    this.inspectMode = false;
    this.shieldEl.hidden = true;
    this.highlightEl.hidden = true;
    this.hoveredElement = null;
    this.renderToolbar();
  }

  private elementFromPoint(clientX: number, clientY: number): Element | null {
    const previousPointerEvents = this.shieldEl.style.pointerEvents;
    this.shieldEl.style.pointerEvents = "none";
    const elements = document.elementsFromPoint(clientX, clientY);
    this.shieldEl.style.pointerEvents = previousPointerEvents;
    const hit = elements.find(element => !isInsideAnnotatorTree(element));
    // Snap to the nearest element with a source location. DOM with none above it (for example
    // content a third-party library appends to <body>) is selected as is, for the Vue instance walk.
    return hit ? hit.closest(`[${this.options.sourceAttribute}]`) ?? hit : null;
  }

  private onShieldMouseMove(event: MouseEvent) {
    if (!this.inspectMode) {
      return;
    }

    const element = this.elementFromPoint(event.clientX, event.clientY);
    if (!element) {
      this.hoveredElement = null;
      this.highlightEl.hidden = true;
      return;
    }

    this.hoveredElement = element;
    const rect = element.getBoundingClientRect();
    const info = resolveVueComponentInfo(element, this.options);
    Object.assign(this.highlightEl.style, {
      left: toCssPixels(rect.left),
      top: toCssPixels(rect.top),
      width: toCssPixels(rect.width),
      height: toCssPixels(rect.height),
    });
    this.highlightLabelEl.textContent = info?.formatted || getElementSummary(element);
    this.highlightEl.hidden = false;
  }

  private onShieldClick(event: MouseEvent) {
    if (!this.inspectMode) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    const element = this.elementFromPoint(event.clientX, event.clientY);
    if (!element) {
      return;
    }

    if (this.pickingReference && this.commentEditor) {
      this.commentEditor.addReference(this.buildTarget(element));
      this.finishReferencePick();
      return;
    }

    this.hoveredElement = element;
    this.pendingAnnotation = this.buildAnnotationDraft(element, "");
    this.editingAnnotationId = null;
    this.stopInspectModePreservingPending();
    this.openInputForDraft(element);
  }

  private buildTarget(element: Element): Omit<AnnotationReference, "id"> {
    const componentInfo = resolveVueComponentInfo(element, this.options);
    return {
      component: this.settings.showComponentTree ? componentInfo?.component : undefined,
      source: componentInfo?.source,
      usageSource: componentInfo?.usageSource,
      targetLabel: componentInfo?.component || getElementSummary(element),
      uiText: getNearbyText(element),
      locator: getNearbyLocator(element),
      domHint: getElementPath(element),
      pageUrl: window.location.href,
    };
  }

  private buildAnnotationDraft(element: Element, comment: string): AnnotationRecord {
    const rect = element.getBoundingClientRect();
    const target = this.buildTarget(element);
    const reference = { ...target, id: "element1" };
    const separator = comment.slice(-1).trim() ? " " : "";
    return {
      ...target,
      id: `draft-${Date.now()}`,
      comment: `${comment}${separator}${referenceText(reference)}`,
      references: [reference],
      pageX: rect.left + rect.width / 2,
      pageY: rect.top + window.scrollY,
    };
  }

  private startReferencePick() {
    if (!this.commentEditor || !this.currentPanelEl) {
      return;
    }
    this.commentEditor.captureSelection();
    this.pickingReference = true;
    this.currentPanelEl.hidden = true;
    this.inspectMode = true;
    this.shieldEl.hidden = false;
    this.renderToolbar();
    this.showToast("Select an element. Stop selecting cancels the pick.");
  }

  private finishReferencePick() {
    this.pickingReference = false;
    this.stopInspectModePreservingPending();
    if (this.currentPanelEl) {
      this.currentPanelEl.hidden = false;
    }
    this.commentEditor?.focus();
  }

  private createPanelBase(className: string) {
    const panel = document.createElement("div");
    panel.className = className;
    panel.setAttribute(ANNOTATOR_ROOT_ATTR, "");
    const arrowEl = createFloatingArrow();
    const body = document.createElement("div");
    body.className = className === "vpg-annotator-settings" ? "vpg-annotator-settings-body" : className === "vpg-annotator-input" ? "vpg-annotator-input-body" : "vpg-annotator-panel-body";
    body.setAttribute(ANNOTATOR_ROOT_ATTR, "");
    panel.append(arrowEl, body);
    document.body.appendChild(panel);
    return { panel, arrowEl, body };
  }

  private attachFloating(reference: Element, panel: HTMLElement, arrowEl: HTMLElement, placement: Placement, allowedPlacements: readonly Placement[]) {
    const cleanup = autoUpdate(reference, panel, async () => {
      const result = await computePosition(reference, panel, {
        strategy: "fixed",
        placement,
        middleware: [
          offset(14),
          autoPlacement({ allowedPlacements: [...allowedPlacements], padding: 12 }),
          shift({ padding: 12 }),
          arrow({ element: arrowEl, padding: 10 }),
        ],
      });

      panel.setAttribute("data-placement", result.placement);
      panel.style.left = toCssPixels(result.x);
      panel.style.top = toCssPixels(result.y);
      panel.style.visibility = "visible";

      const arrowData = result.middlewareData.arrow;
      const side = placementPrimarySide(result.placement);
      const staticSide = side === "top" ? "bottom" : side === "bottom" ? "top" : side === "left" ? "right" : "left";
      arrowEl.style.removeProperty("top");
      arrowEl.style.removeProperty("right");
      arrowEl.style.removeProperty("bottom");
      arrowEl.style.removeProperty("left");
      if (typeof arrowData?.x === "number") {
        arrowEl.style.left = toCssPixels(arrowData.x);
      }
      if (typeof arrowData?.y === "number") {
        arrowEl.style.top = toCssPixels(arrowData.y);
      }
      arrowEl.style.setProperty(staticSide, "-7px");
    });

    return cleanup;
  }

  private openInputForDraft(reference: Element) {
    if (!this.pendingAnnotation) {
      return;
    }

    const { panel, body, arrowEl } = this.createPanelBase("vpg-annotator-input");
    const title = document.createElement("div");
    title.className = "vpg-annotator-heading";
    title.textContent = this.pendingAnnotation.component || this.pendingAnnotation.targetLabel;

    const subtitle = document.createElement("p");
    subtitle.className = "vpg-annotator-subtle";
    subtitle.textContent = [
      `Source: ${this.pendingAnnotation.source || "Unable to find component file path."}`,
      this.pendingAnnotation.usageSource && `Used at: ${this.pendingAnnotation.usageSource}`,
    ].filter(Boolean).join(" · ");

    const metadata = document.createElement("textarea");
    metadata.className = "vpg-annotator-textarea vpg-annotator-input-meta";
    metadata.readOnly = true;
    metadata.value = formatSingleAnnotationPreview(this.pendingAnnotation, this.settings.outputDetail, window.location.href);

    const commentLabel = document.createElement("label");
    commentLabel.className = "vpg-annotator-label";
    commentLabel.textContent = "Comment";

    const editor = new AnnotationCommentEditor(this.pendingAnnotation.comment, this.pendingAnnotation.references ?? [], () => {
      if (this.pendingAnnotation) {
        Object.assign(this.pendingAnnotation, editor.read());
        metadata.value = formatSingleAnnotationPreview(this.pendingAnnotation, this.settings.outputDetail, window.location.href);
      }
    });
    const addReferenceButton = createButton("Add element", () => this.startReferencePick());
    addReferenceButton.addEventListener("mousedown", event => event.preventDefault());

    const actions = document.createElement("div");
    actions.className = "vpg-annotator-actions";
    const cancelButton = createButton("Cancel", () => this.closePanel());
    const saveButton = createButton(this.editingAnnotationId ? "Save" : "Add", () => {
      if (!this.pendingAnnotation) {
        return;
      }
      Object.assign(this.pendingAnnotation, editor.read());
      this.pendingAnnotation.comment = this.pendingAnnotation.comment.trim();
      if (this.editingAnnotationId) {
        const index = this.annotations.findIndex(annotation => annotation.id === this.editingAnnotationId);
        if (index >= 0) {
          this.annotations[index] = { ...this.pendingAnnotation, id: this.editingAnnotationId };
        }
      }
      else {
        this.annotations.push({ ...this.pendingAnnotation, id: `annotation-${Date.now()}` });
      }
      this.saveAnnotations();
      this.closePanel();
    }, { primary: true });

    actions.append(cancelButton);
    if (this.editingAnnotationId) {
      const deleteButton = createButton("Delete", () => {
        this.annotations = this.annotations.filter(annotation => annotation.id !== this.editingAnnotationId);
        this.saveAnnotations();
        this.closePanel();
      });
      actions.append(deleteButton);
    }
    actions.append(saveButton);

    body.append(title, subtitle, metadata, commentLabel, editor.element, addReferenceButton, actions);

    this.showPanel(panel, () => this.attachFloating(reference, panel, arrowEl, "right-start", ["right-start", "left-start", "bottom-start", "top-start"]));
    this.commentEditor = editor;
    editor.focus();
  }

  private openInputForExistingAnnotation(annotation: AnnotationRecord, reference: Element) {
    this.pendingAnnotation = cloneAnnotation(annotation);
    this.editingAnnotationId = annotation.id;
    this.openInputForDraft(reference);
  }

  private createPanelCloseButton(ariaLabel: string) {
    const closeButton = document.createElement("button");
    closeButton.type = "button";
    closeButton.className = "vpg-annotator-panel-close";
    closeButton.setAttribute(ANNOTATOR_ROOT_ATTR, "");
    closeButton.setAttribute("aria-label", ariaLabel);
    closeButton.textContent = "\u00D7";
    closeButton.addEventListener("click", () => this.closePanel());
    return closeButton;
  }

  private openPreview() {
    if (!this.previewButton || this.annotations.length === 0) {
      return;
    }

    const { panel, body, arrowEl } = this.createPanelBase("vpg-annotator-panel vpg-annotator-panel--preview");
    const title = document.createElement("div");
    title.className = "vpg-annotator-heading";
    title.textContent = "Annotation preview";
    const subtitle = document.createElement("p");
    subtitle.className = "vpg-annotator-subtle";
    subtitle.textContent = "Exact text that Copy will copy.";
    const textarea = document.createElement("textarea");
    textarea.className = "vpg-annotator-textarea";
    textarea.readOnly = true;
    textarea.value = formatAnnotations(this.annotations, this.settings.outputDetail, window.location.href);
    const headerRow = document.createElement("div");
    headerRow.className = "vpg-annotator-heading-row";
    headerRow.append(title, this.createPanelCloseButton("Close preview"));
    body.append(headerRow, subtitle, textarea);

    this.showPanel(panel, () => this.attachFloating(this.previewButton!, panel, arrowEl, "top-start", ["top-start", "left-start", "top-end", "left-end"]));
  }

  private openSettings() {
    if (!this.settingsButton) {
      return;
    }

    const { panel, body, arrowEl } = this.createPanelBase("vpg-annotator-settings");
    const title = document.createElement("div");
    title.className = "vpg-annotator-heading";
    title.textContent = "Annotator settings";

    const detailField = document.createElement("div");
    detailField.className = "vpg-annotator-field";
    const detailLabel = document.createElement("label");
    detailLabel.className = "vpg-annotator-label";
    detailLabel.textContent = "Output detail";
    const detailSelect = document.createElement("select");
    detailSelect.className = "vpg-annotator-select";
    detailSelect.innerHTML = '<option value="standard">Standard</option><option value="forensic">Forensic</option>';
    detailSelect.value = this.settings.outputDetail;
    detailSelect.addEventListener("change", () => {
      this.settings.outputDetail = detailSelect.value === "forensic" ? "forensic" : "standard";
      this.saveSettings();
    });
    detailField.append(detailLabel, detailSelect);

    const checkboxField = (label: string, setting: "showComponentTree" | "showSourceOutlines") => {
      const field = document.createElement("label");
      field.className = "vpg-annotator-row";
      const copy = document.createElement("span");
      copy.className = "vpg-annotator-label";
      copy.textContent = label;
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.className = "vpg-annotator-checkbox";
      checkbox.checked = this.settings[setting];
      checkbox.addEventListener("change", () => {
        this.settings[setting] = checkbox.checked;
        this.saveSettings();
      });
      field.append(copy, checkbox);
      return field;
    };

    body.append(
      title,
      detailField,
      checkboxField("Show component labels", "showComponentTree"),
      checkboxField("Outline source elements", "showSourceOutlines"),
    );
    if (this.toolbarPosition) {
      body.append(createButton("Use automatic position", () => {
        this.toolbarPosition = null;
        this.saveToolbarPosition();
        this.closePanel();
        this.applyToolbarPosition();
      }));
    }
    this.showPanel(panel, () => this.attachFloating(this.settingsButton!, panel, arrowEl, "top-start", ["top-start", "left-start", "top-end", "left-end"]));
  }

  private disposeCurrentPanel() {
    if (this.pickingReference) {
      this.pickingReference = false;
      this.stopInspectModePreservingPending();
    }
    this.commentEditor = null;
    this.currentPanelCleanup?.();
    this.currentPanelCleanup = null;
    this.currentPanelEl?.remove();
    this.currentPanelEl = null;
  }

  private showPanel(panel: HTMLElement, attachFloatingFn: () => () => void) {
    this.disposeCurrentPanel();
    this.currentPanelEl = panel;
    this.currentPanelCleanup = attachFloatingFn();

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (isInsideAnnotatorTree(target)) {
        return;
      }
      this.closePanel();
    };

    document.addEventListener("pointerdown", onPointerDown, true);
    const originalCleanup = this.currentPanelCleanup;
    this.currentPanelCleanup = () => {
      originalCleanup?.();
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }

  private closePanel() {
    this.disposeCurrentPanel();
    this.pendingAnnotation = null;
    this.editingAnnotationId = null;
  }

  private clearAnnotations() {
    if (!this.annotations.length) {
      return;
    }
    this.annotations = [];
    this.saveAnnotations();
    this.showToast("Annotations cleared");
    this.closePanel();
  }

  private async copyAnnotations() {
    if (!this.annotations.length) {
      return;
    }

    const text = formatAnnotations(this.annotations, this.settings.outputDetail, window.location.href);

    try {
      await copyTextToClipboard(text);
      this.showToast("Copied");
    }
    catch {
      this.showToast("Copy failed");
    }
  }

  /** Re-renders the toolbar, for example after an app registers or removes a submit handler. */
  refresh() {
    this.renderToolbar();
  }

  private async submitAnnotations() {
    if (this.submitting || !this.annotations.length) {
      return;
    }
    const handler = window[SUBMIT_HOOK];
    if (typeof handler !== "function") {
      return;
    }

    this.submitting = true;
    this.renderToolbar();
    // Snapshot the queue so annotations added while the handler runs are not cleared with it, and
    // keep a copy of the exact submitted content: retry sends the same records, and a record is
    // only cleared if its id AND content still match the snapshot.
    const batch = [...this.annotations];
    const submitted = new Map(batch.map(annotation => [annotation.id, cloneAnnotation(annotation)]));
    try {
      const accepted = await handler(batch, { pageUrl: window.location.href });
      // Strict: only an explicit true is a successful submit. Anything else — false, undefined
      // from an untyped caller, or a throw — retains the queue with visible feedback.
      if (accepted !== true) {
        this.showToast("Submit failed");
        return;
      }
      // Keep new drafts and drafts edited (or mutated) after the snapshot; id + content decide.
      this.annotations = this.annotations.filter((annotation) => {
        const snapshot = submitted.get(annotation.id);
        return snapshot === undefined || !annotationMatchesSubmitted(snapshot, annotation);
      });
      this.saveAnnotations();
      this.closePanel();
    }
    catch (error) {
      console.error("[vue-pom-generator] Annotator submit handler failed", error);
      this.showToast("Submit failed");
    }
    finally {
      this.submitting = false;
      this.renderToolbar();
    }
  }

  private showToast(message: string) {
    this.toastEl?.remove();
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
    }
    const toast = document.createElement("div");
    toast.className = "vpg-annotator-toast";
    toast.setAttribute(ANNOTATOR_ROOT_ATTR, "");
    toast.textContent = message;
    document.body.appendChild(toast);
    this.toastEl = toast;
    this.toastTimer = window.setTimeout(() => {
      toast.remove();
      if (this.toastEl === toast) {
        this.toastEl = null;
      }
      this.toastTimer = null;
    }, 1600);
  }
}

export function mountAnnotatorClient(options: AnnotatorClientOptions) {
  if (window[RUNTIME_GUARD]) {
    return window[RUNTIME_GUARD]!;
  }

  const runtime = new AnnotatorRuntime(options);
  runtime.mount();
  window[RUNTIME_GUARD] = runtime;
  return runtime;
}

// Test-only values and pure helpers (no DOM access).
export const __internal = {
  annotationsStorageKey: ANNOTATIONS_STORAGE_KEY,
  toolbarPositionStorageKey: TOOLBAR_POSITION_STORAGE_KEY,
  placementPrimarySide,
};
