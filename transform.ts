import { camelize } from "@vue/shared";
import { annotatorSourcePath } from "./plugin/annotator-source";
import type {
  ElementNode,
  NodeTransform,
  RootNode,
  TemplateChildNode,
  AttributeNode,
  DirectiveNode,
  SimpleExpressionNode,
  CompoundExpressionNode,
  IfNode,
  IfBranchNode,
  ForNode,
} from "@vue/compiler-core";
import type { AttributeValue, DataTestIdEntryOverrides, HierarchyMap, ResolvedKeyInfo } from "./utils";
import { createSimpleExpression, ElementTypes, NodeTypes, processExpression, isCoreComponent } from "@vue/compiler-core";
import { parseExpression } from "@babel/parser"
import { isIdentifierNode, isStringLiteralNode } from "./compiler/babel-guards";
import path from "node:path";
import fs from "node:fs";
import { TESTID_CLICK_EVENT_NAME } from "./click-instrumentation";
import { createPomParameterSpec } from "./pom-params";
import { createPomStringPattern } from "./pom-patterns";
import {
  buildVueSfcPathIndex,
  elementExplicitlyForwardsTestId,
  getElementControlRole,
  normalizeWrapperSearchRoots,
  resetWrapperContractCaches,
  resolveSfcPathForTag,
  resolveWrapperContractForTag,
  toKebabCaseTag,
} from "./wrapper-contract";
import {
  findLoadActionDirective,
  isAsciiDigitCode,
  isAsciiLetterCode,
  isAsciiUppercaseLetterCode,
  nodeHasStaticClickDirective,
  resolveActionPropNames,
  upsertAttribute,
  formatTagName,
  getComposedClickHandlerContent,
  getStaticIdOrNameHint,
  getInnerText,
  getContainedInSlotDataKeyInfo,
  getContainedInVForDirectiveKeyInfo,
  getVueExpressionSource,
  renderTemplateLiteralExpression,
  tryGetContainedInStaticVForSourceLiteralValues,
  getKeyDirectiveInfo,
  getBindingKeyInfo,
  getBindingValueHint,
  getModelBindingValues,
  getNativeWrapperTransformInfo,
  nodeHandlerAttributeValue,
  nodeHandlerAttributeInfo,
  tryGetClickDirective,
  nodeHasToDirective,
  generateToDirectiveDataTestId,
  toDirectiveObjectFieldNameValue,
  staticAttributeValue,
  templateAttributeValue,
  toPascalCase,
  tryResolveToDirectiveTargetComponentName,
  IComponentDependencies,
  NativeWrappersMap,
  NativeRole,
  applyResolvedDataTestId,
  tryGetExistingElementDataTestId,
  buildSlotScopeFallbackKeyExpression,
  toResolvedKeyInfo,
  findTemplateSlotScopeExpression,
  tryExtractSlotScopeVariableNames,
  getContainedInSlotTemplateNode,
  isSlotScopeCallbackClickHandler,
  getDegenerateSlotScopeFallbackKeyVariable,
  getSlotScopeVariablesUsedAsBareCallbackHandlers } from "./utils";


const CLICK_EVENT_NAME = TESTID_CLICK_EVENT_NAME;
const POM_INSTANCE_ATTRIBUTE = "data-pom-instance";

interface SemanticExpressionNode {
  type?: string;
  name?: string;
  value?: string;
  computed?: boolean;
  property?: SemanticExpressionNode;
  object?: SemanticExpressionNode;
  expression?: SemanticExpressionNode;
  callee?: SemanticExpressionNode;
}

function getLastSemanticIdentifier(node: SemanticExpressionNode | null | undefined): string | null {
  if (!node) {
    return null;
  }

  if (node.type === "Identifier") {
    return node.name?.trim() || null;
  }

  if (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") {
    if (!node.computed && node.property?.type === "Identifier") {
      return node.property.name?.trim() || null;
    }
    if (node.computed && node.property?.type === "StringLiteral") {
      return node.property.value?.trim() || null;
    }
    return getLastSemanticIdentifier(node.object);
  }

  if (node.type === "CallExpression" || node.type === "OptionalCallExpression") {
    return getLastSemanticIdentifier(node.callee);
  }

  if (
    node.type === "TSAsExpression"
    || node.type === "TSTypeAssertion"
    || node.type === "TSNonNullExpression"
    || node.type === "ChainExpression"
  ) {
    return getLastSemanticIdentifier(node.expression);
  }

  return null;
}

function getBoundSemanticName(element: ElementNode, attributeName: string): string | null {
  const directive = element.props.find((prop): prop is DirectiveNode => {
    return prop.type === NodeTypes.DIRECTIVE
      && prop.name === "bind"
      && prop.arg?.type === NodeTypes.SIMPLE_EXPRESSION
      && prop.arg.content === attributeName
      && !!prop.exp;
  });
  if (!directive?.exp) {
    return null;
  }

  const source = getVueExpressionSource(
    directive.exp as SimpleExpressionNode | CompoundExpressionNode,
    "loc",
    "content",
    "compiled",
  );
  if (!source) {
    return null;
  }

  try {
    const identifier = getLastSemanticIdentifier(parseExpression(source, { plugins: ["typescript"] }) as SemanticExpressionNode);
    return identifier ? toPascalCase(identifier) : null;
  }
  catch {
    return null;
  }
}

function getComponentInstanceNameCandidates(element: ElementNode): string[] {
  const explicitAccessibleNames = ["aria-label", "label", "title", "name"]
    .map(attributeName => getStaticAttributeContent(element, attributeName))
    .filter((value): value is string => !!value)
    .map(toPascalCase);

  const optionsName = getBoundSemanticName(element, "options");
  const { vModel, modelValue } = getModelBindingValues(element);
  const modelName = modelValue || vModel;
  const candidates = [
    ...explicitAccessibleNames,
    optionsName && optionsName !== "Options" ? optionsName : null,
    modelName && !new Set(["Data", "Item", "ModelValue", "Value"]).has(modelName)
      ? toPascalCase(modelName)
      : null,
    toPascalCase(element.tag),
  ].filter((value): value is string => !!value);

  return Array.from(new Set(candidates));
}

function getElementSourceId(element: ElementNode): string {
  return `${element.tag}:${element.loc.start.offset}:${element.loc.end.offset}`;
}

function getNearestComponentAncestor(
  element: ElementNode,
  hierarchyMap: HierarchyMap,
  isComponentLikeTag: (tag: string) => boolean,
): ElementNode | null {
  let parent = hierarchyMap.get(element) ?? null;
  while (parent) {
    if (isComponentLikeTag(parent.tag)) {
      return parent;
    }
    parent = hierarchyMap.get(parent) ?? null;
  }
  return null;
}

function getSlotNameFromTemplate(element: ElementNode): string | null {
  const directive = element.props.find((prop): prop is DirectiveNode => {
    return prop.type === NodeTypes.DIRECTIVE && prop.name === "slot";
  });
  if (!directive) {
    return null;
  }
  if (!directive.arg) {
    return "default";
  }
  return directive.arg.type === NodeTypes.SIMPLE_EXPRESSION
    ? directive.arg.content.trim() || "default"
    : null;
}

function getStaticAttributeContent(element: ElementNode, name: string): string | null {
  const attr = element.props.find((prop): prop is AttributeNode => {
    return prop.type === NodeTypes.ATTRIBUTE && prop.name === name;
  });

  return attr?.value?.content?.trim() || null;
}

function getNativeHtmlControlRole(element: ElementNode): NativeRole | null {
  return getElementControlRole(element);
}

function getConventionalOptionIdentityAttribute(element: ElementNode): "data-value" | "value" | null {
  const explicitRole = getStaticAttributeContent(element, "role")?.toLowerCase();
  if (explicitRole === "option") {
    return "data-value";
  }
  if (explicitRole === "radio") {
    return "value";
  }

  const tag = element.tag.toLowerCase();
  const type = getStaticAttributeContent(element, "type")?.toLowerCase();
  if ((tag === "input" || tag === "uinput") && type === "radio") {
    return "value";
  }

  return null;
}

function describeConventionalOption(element: ElementNode): string {
  return getConventionalOptionIdentityAttribute(element) === "value"
    ? "radio"
    : `<${element.tag} role="option">`;
}

/**
 * Normalizes label text into the stable string used for generated control names.
 *
 * This operates on plain UI text, not source code, so the regex usage is intentionally scoped
 * to this helper instead of adding broader string-scanning logic.
 */
/* eslint-disable no-restricted-syntax -- allowed: regex is restricted for source parsing, but this helper only normalizes plain UI label text */
function normalizeControlLabelText(value: string | null): string | null {
  const normalized = (value ?? "")
    .replace(/\*/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return normalized || null;
}
/* eslint-enable no-restricted-syntax */

function getLabelNodeText(labelNode: ElementNode): string | null {
  for (const child of labelNode.children || []) {
    if (child.type === NodeTypes.TEXT) {
      const normalized = normalizeControlLabelText(child.content);
      if (normalized) {
        return normalized;
      }
      continue;
    }

    if (child.type !== NodeTypes.ELEMENT) {
      continue;
    }

    if (getNativeHtmlControlRole(child)) {
      continue;
    }

    const normalized = normalizeControlLabelText(getInnerText(child));
    if (normalized) {
      return normalized;
    }
  }

  return normalizeControlLabelText(getInnerText(labelNode));
}

function getAssociatedLabelText(element: ElementNode, hierarchyMap: HierarchyMap): string | null {
  let parent = hierarchyMap.get(element) || null;
  while (parent) {
    if (parent.tag === "label") {
      return getLabelNodeText(parent);
    }

    parent = hierarchyMap.get(parent) || null;
  }

  const id = getStaticAttributeContent(element, "id");
  if (!id) {
    return null;
  }

  const candidates = new Set<ElementNode>();
  for (const child of hierarchyMap.keys()) {
    candidates.add(child);
  }
  for (const maybeParent of hierarchyMap.values()) {
    if (maybeParent) {
      candidates.add(maybeParent);
    }
  }

  for (const candidate of candidates) {
    if (candidate.tag !== "label") {
      continue;
    }

    if (getStaticAttributeContent(candidate, "for") === id) {
      return getLabelNodeText(candidate);
    }
  }

  return null;
}

function trimLeadingSeparators(value: string): string {
  if (!value) {
    return "";
  }
  let i = 0;
  while (i < value.length) {
    const ch = value[i];
    if (ch === "-" || ch === "_" || ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i += 1;
      continue;
    }
    break;
  }
  return value.slice(i);
}

function getConditionalDirectiveInfo(element: ElementNode): { kind: "if" | "else-if" | "else"; source: string } | null {
  const directive = element.props.find((p): p is DirectiveNode => {
    return p.type === NodeTypes.DIRECTIVE && (p.name === "if" || p.name === "else-if" || p.name === "else" || p.name === "elseif");
  });

  if (!directive)
    return null;

  // Some compiler versions/paths represent `v-else-if` as directive.name === "else" with an expression.
  if (directive.name === "else") {
    const exp = directive.exp;
    if (exp && (exp.type === NodeTypes.SIMPLE_EXPRESSION || exp.type === NodeTypes.COMPOUND_EXPRESSION)) {
      const source = getVueExpressionSource(exp as SimpleExpressionNode | CompoundExpressionNode, "content", "compiled");
      return { kind: "else-if", source };
    }
    return { kind: "else", source: "" };
  }

  // Alternate naming for else-if.
  if (directive.name === "elseif") {
    const exp = directive.exp;
    if (!exp || (exp.type !== NodeTypes.SIMPLE_EXPRESSION && exp.type !== NodeTypes.COMPOUND_EXPRESSION))
      return null;
    const source = getVueExpressionSource(exp as SimpleExpressionNode | CompoundExpressionNode, "content", "compiled");
    return { kind: "else-if", source };
  }

  const exp = directive.exp;
  if (!exp || (exp.type !== NodeTypes.SIMPLE_EXPRESSION && exp.type !== NodeTypes.COMPOUND_EXPRESSION))
    return null;

  const source = getVueExpressionSource(exp as SimpleExpressionNode | CompoundExpressionNode, "content", "compiled");
  return { kind: directive.name as "if" | "else-if", source };
}

function tryExtractStableHintFromConditionalExpressionSource(source: string): string | null {
  const src = (source ?? "").trim();
  if (!src)
    return null;

  const isIdentifierish = (value: string): boolean => {
    const v = value.trim();
    if (!v)
      return false;
    const isUnderscore = (ch: number) => ch === 95;

    const first = v.charCodeAt(0);
    if (!isAsciiLetterCode(first))
      return false;

    for (let i = 1; i < v.length; i += 1) {
      const ch = v.charCodeAt(i);
      if (isAsciiLetterCode(ch) || isAsciiDigitCode(ch) || isUnderscore(ch)) {
        continue;
      }
      return false;
    }
    return true;
  };

  try {
    const expr = parseExpression(src, { plugins: ["typescript"] }) as object;

    const results: string[] = [];

    const walk = (n: object | null) => {
      if (!n)
        return;

      if (isStringLiteralNode(n)) {
        const v = (n.value ?? "").trim();
        if (isIdentifierish(v)) {
          results.push(v);
        }
      }

      if (isIdentifierNode(n)) {
        const v = (n.name ?? "").trim();
        if (isIdentifierish(v)) {
          results.push(v);
        }
      }

      const node = n as Record<string, unknown>;
      for (const value of Object.values(node)) {
        if (!value)
          continue;
        if (Array.isArray(value)) {
          for (const item of value) {
            if (item && typeof item === "object") {
              walk(item as object);
            }
          }
          continue;
        }
        if (typeof value === "object") {
          walk(value as object);
        }
      }
    };

    walk(expr);
    return results.length ? results[results.length - 1]! : null;
  }
  catch {
    return null;
  }
}

function tryWrapClickDirectiveForTestEvents(
  element: ElementNode,
  testIdAttribute: string,
  resolvedRuntimeTestId: AttributeValue | null | undefined,
): void {
  const jsStringLiteral = (value: string) => {
    // Use JSON.stringify to safely escape quotes/newlines.
    return JSON.stringify(value);
  };

  const getTestIdExpressionForNode = (): string => {
    if (!resolvedRuntimeTestId) {
      return "undefined";
    }

    if (resolvedRuntimeTestId.kind === "static") {
      return jsStringLiteral(resolvedRuntimeTestId.value);
    }

    // Template AttributeValues keep only the fragment body (`line-${item.id}`), because most call sites
    // splice that fragment into a larger generated template. Click instrumentation needs a standalone
    // JavaScript template-literal expression again, so we rebuild it here from the parsed quasis/spans.
    return `(${renderTemplateLiteralExpression(resolvedRuntimeTestId)})`;
  };

  const testIdExpression = getTestIdExpressionForNode();

  // Find @click / v-on:click directive.
  const clickDirective = tryGetClickDirective(element);

  if (!clickDirective)
    return;

  // Mark nodes whose click handlers we instrument so the Playwright runtime can
  // deterministically decide whether it should wait for the event.
  // (Avoids env-var gating and avoids waiting on clicks that aren't instrumented.)
  const hasInstrumentedAttr = element.props.some(p => p.type === NodeTypes.ATTRIBUTE && p.name === "data-click-instrumented");
  if (!hasInstrumentedAttr) {
    upsertAttribute(element, "data-click-instrumented", staticAttributeValue("1"));
  }

  const exp = clickDirective.exp;
  if (!exp)
    return;

  // Avoid double-wrapping if transform runs multiple times (SSR + client passes).
  const existingSource = getVueExpressionSource(exp as SimpleExpressionNode | CompoundExpressionNode, "loc", "content");
  if (existingSource.includes(CLICK_EVENT_NAME))
    return;

  // Best-effort extract of the original handler expression.
  // For SIMPLE_EXPRESSION, prefer content; otherwise fall back to loc.source.
  const originalExpression = getVueExpressionSource(exp as SimpleExpressionNode | CompoundExpressionNode, "content", "loc");
  if (!originalExpression)
    return;

  // Vue treats v-on expressions as raw statements in many cases (e.g. multiline @click with `if (...) ...`).
  // Our wrapper must preserve that capability; otherwise the Vue compiler will try to parse statements as
  // an expression and fail.
  const isStatementBody = (() => {
    const v = originalExpression.trim();
    if (!v)
      return false;

    // Prefer AST parsing over string heuristics.
    // - If the handler parses as an expression, we can treat it as an expression body.
    // - If it fails to parse as an expression (e.g. `if (...) ...`, `foo(); bar();`, `{ ... }` block),
    //   Vue expects statement semantics.
    try {
      parseExpression(v, { plugins: ["typescript"] });
      return false;
    }
    catch {
      return true;
    }
  })();

  // Wrap in an arrow to preserve $event semantics.
  // We intentionally read the test id at runtime from the event target rather than trying to
  // statically embed it. NOTE: wrapper components often don't forward data-testid to the actual DOM.
  // We therefore prefer the template node's data-testid expression, with an event-target fallback.
  const statementWrappedHandler = `($event) => {
  const __win = ($event && $event.view) ? $event.view : undefined;
  const __target = ($event && $event.currentTarget) ? $event.currentTarget : undefined;
  const __testIdFromNode = ${testIdExpression};
  const __testIdFromTarget = (__target && typeof __target.getAttribute === 'function') ? __target.getAttribute(${jsStringLiteral(testIdAttribute)}) : undefined;
  const __testId = (__testIdFromNode ?? __testIdFromTarget);
  const __emit = (phase, err) => {
    try {
      const __w = __win || (__target && __target.ownerDocument && __target.ownerDocument.defaultView);
      const __CustomEvent = __w && __w.CustomEvent;
      if (__w && typeof __w.dispatchEvent === 'function' && __CustomEvent) {
        __w.dispatchEvent(new __CustomEvent('${CLICK_EVENT_NAME}', { detail: { testId: __testId, phase, err: err ? String(err) : undefined } }));
      }
    } catch (e) {
      // Instrumentation failures should never be silent. Log the root cause and fail fast.
      const __w = __win || (__target && __target.ownerDocument && __target.ownerDocument.defaultView);
      if (__w && __w.console && typeof __w.console.error === 'function') {
        __w.console.error('[testid-click-event] failed to emit ${CLICK_EVENT_NAME}', e);
      }
      throw e;
    }
  };
    const __w2 = __win || (__target && __target.ownerDocument && __target.ownerDocument.defaultView);
    const __P = __w2 && __w2.Promise;
  __emit('before');
  let __ret;
  try {
    __ret = (async () => {
      ${originalExpression}
    })();
  } catch (e) {
    __emit('error', e);
    throw e;
  }
    // Avoid referencing globals like Promise/globalThis directly in the template expression;
    // Vue may rewrite them to _ctx.* and break at runtime. Use window properties instead.
    if (__P && typeof __P.resolve === 'function') {
      return __P.resolve(__ret)
        .then(() => { __emit('after'); }, (e) => { __emit('error', e); throw e; });
    }
    // Fallback: if the return is thenable, attach handlers.
    if (__ret && typeof __ret.then === 'function') {
      return __ret.then(() => { __emit('after'); }, (e) => { __emit('error', e); throw e; });
    }
    __emit('after');
    return __ret;
}`;

  const expressionWrappedHandler = `($event) => {
  const __win = ($event && $event.view) ? $event.view : undefined;
  const __target = ($event && $event.currentTarget) ? $event.currentTarget : undefined;
  const __testIdFromNode = ${testIdExpression};
  const __testIdFromTarget = (__target && typeof __target.getAttribute === 'function') ? __target.getAttribute(${jsStringLiteral(testIdAttribute)}) : undefined;
  const __testId = (__testIdFromNode ?? __testIdFromTarget);
  const __emit = (phase, err) => {
    try {
      const __w = __win || (__target && __target.ownerDocument && __target.ownerDocument.defaultView);
      const __CustomEvent = __w && __w.CustomEvent;
      if (__w && typeof __w.dispatchEvent === 'function' && __CustomEvent) {
        __w.dispatchEvent(new __CustomEvent('${CLICK_EVENT_NAME}', { detail: { testId: __testId, phase, err: err ? String(err) : undefined } }));
      }
    } catch (e) {
      // Instrumentation failures should never be silent. Log the root cause and fail fast.
      const __w = __win || (__target && __target.ownerDocument && __target.ownerDocument.defaultView);
      if (__w && __w.console && typeof __w.console.error === 'function') {
        __w.console.error('[testid-click-event] failed to emit ${CLICK_EVENT_NAME}', e);
      }
      throw e;
    }
  };
    const __w2 = __win || (__target && __target.ownerDocument && __target.ownerDocument.defaultView);
    const __P = __w2 && __w2.Promise;
  __emit('before');
  let __ret;
  try {
    const __maybeFn = (${originalExpression});
    __ret = (typeof __maybeFn === 'function') ? __maybeFn($event) : __maybeFn;
  } catch (e) {
    __emit('error', e);
    throw e;
  }
    // Avoid referencing globals like Promise/globalThis directly in the template expression;
    // Vue may rewrite them to _ctx.* and break at runtime. Use window properties instead.
    if (__P && typeof __P.resolve === 'function') {
      return __P.resolve(__ret)
        .then((v) => { __emit('after'); return v; }, (e) => { __emit('error', e); throw e; });
    }
    if (__ret && typeof __ret.then === 'function') {
      return __ret.then((v) => { __emit('after'); return v; }, (e) => { __emit('error', e); throw e; });
    }
    __emit('after');
    return __ret;
}`;

  clickDirective.exp = {
    type: NodeTypes.SIMPLE_EXPRESSION,
    content: isStatementBody ? statementWrappedHandler : expressionWrappedHandler,
    isStatic: false,
    constType: 0,
    // Preserve location metadata so downstream Vue compiler transforms don't crash.
    loc: exp.loc,
  } as SimpleExpressionNode;
}


let previousFileName = "";
const hierarchyMap: HierarchyMap = new Map(); // key is child, value is parent
const normalizedViewsDirAbsCache = new Map<string, string>();
const normalizedFilePathCache = new Map<string, string>();

function safeRealpath(p: string): string {
  try {
    return fs.existsSync(p) ? fs.realpathSync(p) : p;
  } catch {
    return p;
  }
}

function getNormalizedViewsDirAbs(viewsDirAbs: string): string {
  const resolved = path.resolve(viewsDirAbs);
  const cached = normalizedViewsDirAbsCache.get(resolved);
  if (cached !== undefined) {
    return cached;
  }
  const normalized = path.normalize(safeRealpath(resolved));
  normalizedViewsDirAbsCache.set(resolved, normalized);
  return normalized;
}

function getNormalizedFilePath(filePath: string): string {
  const resolved = path.resolve(filePath);
  const cached = normalizedFilePathCache.get(resolved);
  if (cached !== undefined) {
    return cached;
  }
  const normalized = path.normalize(safeRealpath(resolved));
  normalizedFilePathCache.set(resolved, normalized);
  return normalized;
}

/**
 * Cross-file key context: when a child component is rendered inside a keyed slot scope,
 * the parent records which prop receives the slot data. The child then uses that prop
 * to key its internal testids.
 *
 * Key: child component name (PascalCase, as seen in the parent's template)
 * Value: the prop name on the child that receives the slot-scope data object
 */
export type CrossFileKeyRegistry = Map<string, string>;

/**
 * Creates a NodeTransform that adds data-testid attributes to elements
 */
export function createTestIdTransform(
  componentName: string,
  componentHierarchyMap: Map<string, IComponentDependencies>,
  nativeWrappers: NativeWrappersMap = {},
  skipTestIdGenerationInsideComponents: string[] = [],
  viewsDirAbs: string,
  options: {
    existingIdBehavior?: "preserve" | "overwrite" | "error";
    testIdAttribute?: string;
    nameCollisionBehavior?: "error" | "warn" | "suffix";
    missingSemanticNameBehavior?: "error" | "ignore";
    warn?: (message: string) => void;
    vueFilesPathMap?: Map<string, string>;
    wrapperSearchRoots?: string[];
    /** Re-stat cached wrapper contracts on every lookup; builds may skip after resetting the cache. */
    validateWrapperContractStat?: boolean;
    annotatorMetadata?: {
      sourceAttribute: string;
      getSourceRoot: () => string;
      metadataAttributePrefix: string;
    } | null;
    /** Shared registry for cross-file keyed slot context. */
    crossFileKeyRegistry?: CrossFileKeyRegistry;
    /**
     * Per-component map of SFC component name -> attribute/binding name that overrides
     * the conventional identity for repeated option controls.
     */
    optionKeyAttribute?: Record<string, string>;
  } = {},
): NodeTransform {
  const existingIdBehavior = options.existingIdBehavior ?? "error";
  const testIdAttribute = (options.testIdAttribute || "data-testid").trim() || "data-testid";
  const nameCollisionBehavior = options.nameCollisionBehavior ?? "error";
  const missingSemanticNameBehavior = options.missingSemanticNameBehavior ?? "error";
  const warn = options.warn;
  const vueFilesPathMap = options.vueFilesPathMap;
  const wrapperSearchRoots = options.wrapperSearchRoots ?? [];
  const annotatorMetadata = options.annotatorMetadata ?? null;
  const crossFileKeyRegistry = options.crossFileKeyRegistry;
  const optionKeyAttribute = options.optionKeyAttribute ?? {};
  const resolvedNativeWrappers: NativeWrappersMap = Object.fromEntries(
    Object.entries(nativeWrappers).map(([tag, config]) => [tag, { ...config }]),
  );
  const wrapperContractByTag = new Map<string, ReturnType<typeof resolveWrapperContractForTag>>();
  const instanceWrapperContractByTag = new Map<string, ReturnType<typeof resolveWrapperContractForTag>>();
  const getWrapperContract = (tag: string) => {
    if (!wrapperContractByTag.has(tag)) {
      wrapperContractByTag.set(tag, resolveWrapperContractForTag({
        tag,
        vueFilesPathMap,
        wrapperSearchRoots,
        testIdAttribute,
        validateCachedStat: options.validateWrapperContractStat,
      }));
    }
    return wrapperContractByTag.get(tag) ?? null;
  };
  const getInstanceWrapperContract = (tag: string) => {
    if (!instanceWrapperContractByTag.has(tag)) {
      instanceWrapperContractByTag.set(tag, resolveWrapperContractForTag({
        tag,
        vueFilesPathMap,
        wrapperSearchRoots,
        testIdAttribute: POM_INSTANCE_ATTRIBUTE,
        validateCachedStat: options.validateWrapperContractStat,
      }));
    }
    return instanceWrapperContractByTag.get(tag) ?? null;
  };

  const normalizedViewsDirAbs = getNormalizedViewsDirAbs(viewsDirAbs);

  // When `prefixIdentifiers` is enabled (e.g. the runtime Vue plugin pass), the Vue
  // compiler transforms directive expressions (e.g. :data-testid="`foo-${bar}`") into
  // compiled/compound forms BEFORE our exit function runs. This makes
  // `tryGetExistingElementDataTestId` unable to detect the raw template literal.
  //
  // We save the raw directive `exp` node in the entry function (before Vue's transforms)
  // and restore it in the exit function so the preservation logic can still see it.
  // When generating methods incrementally, it's possible for the same logical test id to be
  // encountered multiple times (e.g. due to wrapper behaviors, template shape, or repeated nodes).
  // Deduplicate by method *content* to avoid duplicate declarations in generated POM classes.
  const generatedMethodContentByComponent = new Map<string, Set<string>>();

  // Track the most recent conditional (v-if / v-else-if) hint for a given parent element so
  // adjacent v-else branches can derive a stable semantic hint (e.g. `else personId`).
  const lastConditionalHintByParent = new WeakMap<object, string>();
  const lastConditionalMergeGroupByParent = new WeakMap<object, string>();

  // Track conditional hints per element so descendants can inherit context when they have
  // an existing data-testid but no other naming signals.
  const conditionalHintByElement = new WeakMap<ElementNode, string>();

  // Track conditional hints per IF_BRANCH. This is required because Vue's structural transforms
  // may remove v-if/v-else directives from element.props and instead wrap elements in IF/IF_BRANCH.
  const conditionalHintByIfBranch = new WeakMap<IfBranchNode, string>();
  const conditionalMergeGroupByElement = new WeakMap<ElementNode, string>();
  const conditionalMergeGroupByElementLoc = new Map<string, string>();
  const conditionalMergeGroupByIfBranch = new WeakMap<IfBranchNode, string>();
  const componentInstanceNameOwnerByName = new Map<string, {
    componentName: string;
    keyed: boolean;
    sourceId: string;
  }>();
  let conditionalMergeGroupCounter = 0;

  // Slot-scope variables used as bare callback click handlers, captured per slot
  // template element the first time the compiler visits it. The transform
  // instruments @click handlers in document order, so by the time a later sibling
  // is processed, earlier siblings' original handler expressions are already
  // rewritten away — the snapshot must be taken at the template node itself,
  // before any descendant is mutated.
  const slotScopeCallbackVariablesByTemplate = new WeakMap<ElementNode, Set<string>>();

  const getElementLocationKey = (element: ElementNode): string | null => {
    const startOffset = element.loc?.start.offset;
    const endOffset = element.loc?.end.offset;
    if (typeof startOffset !== "number" || typeof endOffset !== "number") {
      return null;
    }
    return `${element.tag}:${startOffset}:${endOffset}`;
  };

  const markConditionalMergeGroup = (nodes: TemplateChildNode[], mergeGroupKey: string) => {
    for (const child of nodes) {
      if (child.type === NodeTypes.ELEMENT) {
        const element = child as ElementNode;
        conditionalMergeGroupByElement.set(element, mergeGroupKey);
        const elementLocationKey = getElementLocationKey(element);
        if (elementLocationKey) {
          conditionalMergeGroupByElementLoc.set(elementLocationKey, mergeGroupKey);
        }
        markConditionalMergeGroup(element.children as TemplateChildNode[], mergeGroupKey);
        continue;
      }

      if (child.type === NodeTypes.IF) {
        const ifNode = child as IfNode;
        for (const branch of ifNode.branches ?? []) {
          markConditionalMergeGroup(branch.children as TemplateChildNode[], mergeGroupKey);
        }
        continue;
      }

      if (child.type === NodeTypes.IF_BRANCH || child.type === NodeTypes.FOR) {
        const branchLike = child as IfBranchNode | ForNode;
        markConditionalMergeGroup((branchLike.children ?? []) as TemplateChildNode[], mergeGroupKey);
      }
    }
  };

  return (node: RootNode | TemplateChildNode, context) => {
    // Keep the native element's source separate from the component's incoming usage.
    // Each compiled component consumes its usage prop, preventing outer fallthrough
    // from replacing the nearest usage when several component roots share one element.
    if (annotatorMetadata && node.type === NodeTypes.ELEMENT
      && (node.tagType === ElementTypes.ELEMENT || node.tagType === ElementTypes.COMPONENT)
      && node.tag !== "template"
      && !isCoreComponent(node.tag) && !context.isBuiltInComponent?.(node.tag)) {
      const filename = context.filename?.trim();
      if (!filename) {
        throw new Error(`[vue-pom-generator] runtime.annotator.enabled requires contextFilename for ${componentName}.`);
      }
      const sourceLocation = node.loc?.start;
      if (!sourceLocation) {
        throw new Error(`[vue-pom-generator] runtime.annotator.enabled requires element source locations for ${componentName}.`);
      }
      const source = `${annotatorSourcePath(filename, annotatorMetadata.getSourceRoot())}:${sourceLocation.line}:${sourceLocation.column}`;
      const usageAttribute = `${annotatorMetadata.metadataAttributePrefix}-usage`;
      if (node.tagType === ElementTypes.COMPONENT) {
        upsertAttribute(node, usageAttribute, staticAttributeValue(source), context);
      }
      else {
        upsertAttribute(node, annotatorMetadata.sourceAttribute, staticAttributeValue(source), context);
        const expression = createSimpleExpression(`$props[${JSON.stringify(camelize(usageAttribute))}]`, false, node.loc);
        node.props.push({
          type: NodeTypes.DIRECTIVE,
          name: "bind",
          arg: createSimpleExpression(usageAttribute, true, node.loc),
          exp: context.prefixIdentifiers ? processExpression(expression, context) : expression,
          modifiers: [],
          loc: node.loc,
        });
      }
    }

    if (skipTestIdGenerationInsideComponents.includes(componentName)) {
      return;
    }

    // Capture conditional information early (before we reach elements nested under IF_BRANCH).
    if (node.type === NodeTypes.IF) {
      const ifNode = node as IfNode;
      const branches = ifNode.branches ?? [];
      const mergeGroupKey = `if-group:${++conditionalMergeGroupCounter}`;
      const ifParentKey = context?.parent ? (context.parent as object) : null;
      if (ifParentKey) {
        lastConditionalMergeGroupByParent.set(ifParentKey, mergeGroupKey);
      }

      let lastHint: string | null = null;
      for (const branch of branches) {
        conditionalMergeGroupByIfBranch.set(branch, mergeGroupKey);
        markConditionalMergeGroup((branch.children ?? []) as TemplateChildNode[], mergeGroupKey);
        const cond = (branch.condition ?? null) as (SimpleExpressionNode | CompoundExpressionNode | null);

        if (!cond) {
          // else branch
          const hint = lastHint ? `else ${lastHint}` : "else";
          conditionalHintByIfBranch.set(branch, hint);
          continue;
        }

        const condSource = getVueExpressionSource(cond, "content", "compiled");
        const stable = tryExtractStableHintFromConditionalExpressionSource(condSource);

        if (stable) {
          conditionalHintByIfBranch.set(branch, stable);
          lastHint = stable;
        } else {
          // Still set something so downstream code can distinguish the branch shape.
          conditionalHintByIfBranch.set(branch, "if");
        }
      }

      return;
    }

    // Only process element nodes
    if (node.type !== NodeTypes.ELEMENT) {
      return;
    }

    const actualFileName = `${componentName}.vue`;
    if (previousFileName !== actualFileName) {
      previousFileName = actualFileName;
      hierarchyMap.clear();
    }

    const element = node as ElementNode;
    const parentIsRoot = context?.parent?.type === NodeTypes.ROOT;

    // Snapshot slot-scope callback usage before descendants are processed (and
    // their @click handlers instrumented). Template nodes are entered before any
    // of their children, so this runs at the right time.
    if (element.tag === "template" && !slotScopeCallbackVariablesByTemplate.has(element)) {
      const callbackVariables = getSlotScopeVariablesUsedAsBareCallbackHandlers(element);
      if (callbackVariables.length > 0) {
        slotScopeCallbackVariablesByTemplate.set(element, new Set(callbackVariables));
      }
    }

    // When the immediate parent is a non-element wrapper (IF_BRANCH, FOR, IF),
    // fall back to context.grandParent to maintain the element-to-element chain
    // in the hierarchy map. This ensures slot-scope and v-for key detection can
    // walk past v-if/v-for wrappers to find the enclosing <template> or v-for element.
    const grandParent = (context as { grandParent?: { type?: number } }).grandParent;
    const parentElement = (!parentIsRoot && context?.parent?.type === NodeTypes.ELEMENT)
      ? (context.parent as ElementNode)
      : (!parentIsRoot && grandParent?.type === NodeTypes.ELEMENT)
        ? (grandParent as ElementNode)
        : null;
    hierarchyMap.set(element, parentElement);

    // Convert any path (including Windows "C:\\..." and Vite /@fs/ paths) into a
    // normalized POSIX-ish form so `path.posix.*` helpers behave predictably.
    //
    // NOTE: `path.resolve()` on Windows returns backslashes, and `path.posix.basename()`
    // only treats '/' as a separator. If we don't normalize separators first, we can end
    // up treating the entire absolute path as the "basename" and generating invalid
    // identifiers like `export class C:\\Users\\...`.
    const normalizedFilePath = getNormalizedFilePath(context.filename);
    const parentComponentName = componentName;

    const dependencies = (() => {
      let deps = componentHierarchyMap.get(componentName);
      if (!deps) {
        // Treat a component as a "view" when its .vue file is contained under viewsDir.
        // This uses a real path containment check instead of substring matching.
        const relToViewsDir = path.relative(normalizedViewsDirAbs, normalizedFilePath);
        const isView = !relToViewsDir.startsWith("..") && !path.isAbsolute(relToViewsDir);

        deps = {
          filePath: context.filename,
          childrenComponentSet: new Set<string>(),
          usedComponentSet: new Set<string>(),
          dataTestIdSet: new Set(),
          componentInstances: [],
          slotOutlets: [],
          isView,
          methodsContent: "",
        };
        componentHierarchyMap.set(componentName, deps);
      }
      return deps;
    })();

    const isComponentLikeTag = (tag: string) => {
      // Vue component tags are typically PascalCase or kebab-case.
      // - PascalCase: DxDataGrid
      // - kebab-case: dx-data-grid
      // HTML tags are lowercase and do not contain '-'.
      if (!tag) return false;
      const first = tag.charCodeAt(0);
      const isUpper = isAsciiUppercaseLetterCode(first);
      return isUpper || tag.includes("-");
    };

    if (element.tag === "slot") {
      const slotName = getStaticAttributeContent(element, "name") ?? "default";
      const target = getNearestComponentAncestor(element, hierarchyMap, isComponentLikeTag);
      if (target) {
        dependencies.slotOutlets ??= [];
        const outlet = { name: slotName, targetSourceId: getElementSourceId(target) };
        if (!dependencies.slotOutlets.some(existing => existing.name === outlet.name && existing.targetSourceId === outlet.targetSourceId)) {
          dependencies.slotOutlets.push(outlet);
        }
      }
    }

    // Track all component-like tags used in the template, even when we do not emit a data-testid.
    // This supports per-view helper attachment (e.g. Grid) based on component usage.
    if (isComponentLikeTag(element.tag)) {
      dependencies.usedComponentSet.add(element.tag);

      // Cross-file key registry: if this component is inside a keyed slot scope,
      // record which prop receives the slot data so the child can key its testids.
      if (crossFileKeyRegistry && context.scopes.vSlot > 0) {
        const findSlotTemplate = (): ElementNode | null => {
          const gp = (context as { grandParent?: { type?: number; tag?: string } }).grandParent;
          if (gp?.type === NodeTypes.ELEMENT && gp.tag === "template") {
            return gp as ElementNode;
          }
          return getContainedInSlotTemplateNode(element, hierarchyMap);
        };

        const slotTemplate = findSlotTemplate();
        if (slotTemplate) {
          const slotScopeExpression = findTemplateSlotScopeExpression(slotTemplate);
          if (slotScopeExpression) {
            // Parse the slot scope to extract variable names (e.g. { data, key } → ["data", "key"])
            const slotVarNames = tryExtractSlotScopeVariableNames(slotScopeExpression);
            if (slotVarNames.length > 0) {
              // Find a :prop="slotVar" binding where slotVar is one of the slot scope variables.
              for (const prop of element.props) {
                if (
                  prop.type === NodeTypes.DIRECTIVE
                  && prop.name === "bind"
                  && prop.arg?.type === NodeTypes.SIMPLE_EXPRESSION
                  && prop.exp?.type === NodeTypes.SIMPLE_EXPRESSION
                  && slotVarNames.includes(prop.exp.content)
                ) {
                  const propName = (prop.arg as SimpleExpressionNode).content;
                  crossFileKeyRegistry.set(element.tag, propName);
                  break;
                }
              }
            }
          }
        }
      }
    }

    // A reusable component's public test id belongs on the exact element that receives
    // Vue fallthrough attributes. Do not generate a competing component-internal id on
    // that target; continue traversing so unrelated internal controls still get POM APIs.
    const ownWrapperContract = getWrapperContract(componentName);
    const isExplicitFallthroughTarget = !!ownWrapperContract
      && elementExplicitlyForwardsTestId(element, testIdAttribute, ownWrapperContract);
    if (!dependencies.isView && isExplicitFallthroughTarget) {
      return;
    }

    // Resolve wrapper behavior from the element that actually receives Vue fallthrough
    // attributes. Explicit overrides remain available for genuinely polymorphic or
    // third-party components, but source-derived contracts are the default.
    const existingWrapperConfig = resolvedNativeWrappers[element.tag];
    if (!existingWrapperConfig) {
      const contract = getWrapperContract(element.tag);
      if (contract?.role) {
        resolvedNativeWrappers[element.tag] = { role: contract.role, inferred: true };
      } else if (
        element.tag.endsWith("Button")
        && !resolveSfcPathForTag(element.tag, vueFilesPathMap, wrapperSearchRoots)
      ) {
        // Recognition of conventional naming for button components.
        // Only use this for components whose source is unavailable. When the
        // source is available but cannot be safely inferred (for example, a
        // fragment root), naming alone must not override that evidence.
        resolvedNativeWrappers[element.tag] = { role: "button" };
      } else if (element.tag === "DxDataGrid") {
        resolvedNativeWrappers[element.tag] = { role: "grid" };
      }
    } else if (!existingWrapperConfig.role) {
      // The wrapper is configured (e.g. with a `valueAttribute`) but `role` was omitted.
      // Infer the role from the component's rendered template so consumers don't have to
      // declare a role the rendered element already implies (and can't get wrong).
      //
      // Only the `role` is filled in — the existing config is preserved as-is, including
      // its `inferred` flag (which stays falsy for a user-declared wrapper). Flipping
      // `inferred` to true here would suppress `:modelValue`-based id generation in
      // getNativeWrapperTransformInfo, changing behavior beyond just inferring the role.
      //
      // Fail fast: if no native role can be inferred, throw rather than silently defaulting
      // to a generic role. A declared wrapper whose role can't be determined is a
      // misconfiguration the author must fix by declaring `role` explicitly.
      const contract = getWrapperContract(element.tag);
      if (!contract?.role) {
        const loc = element.loc?.start;
        const locationHint = loc ? `${loc.line}:${loc.column}` : "unknown";
        const targetRoles = contract?.targetRoles.length
          ? contract.targetRoles.map(role => role ?? "non-interactive").join(", ")
          : "no forwarded test-id target";
        throw new Error(
          `[vue-pom-generator] Could not infer a native role for declared wrapper <${element.tag}> in ${componentName} (${context.filename ?? "unknown"}:${locationHint}).\n`
          + `Resolved fallthrough targets: ${targetRoles}. The generator requires one stable role across every target.\n\n`
          + `Fix: set \`role\` explicitly in nativeWrappers (e.g. { "${element.tag}": { role: "button", ... } }).`,
        );
      }
      resolvedNativeWrappers[element.tag] = {
        ...existingWrapperConfig,
        role: contract.role,
      };
    }

      let selectorParameterName = "key";
      const getBestAvailableKeyInfo = (): ResolvedKeyInfo | null => {
        const parentNode = (context.parent && typeof context.parent === "object") ? context.parent as { type?: number } : null;
        const isDirectVForChild = parentNode?.type === NodeTypes.FOR;
        const isInVForScope = isDirectVForChild || context.scopes.vFor > 0;
        const vForKeyInfo = (isDirectVForChild ? getKeyDirectiveInfo(element) : null)
          || getContainedInVForDirectiveKeyInfo(context, element, hierarchyMap);
        const conventionalIdentityAttribute = getConventionalOptionIdentityAttribute(element);

        // Explicit component configuration wins over semantic inference. `key` opts a
        // component back into its authored Vue reconciliation key; any other override
        // must exist on a repeated option control or generation fails immediately.
        const configuredAttrName = optionKeyAttribute[componentName]?.trim();
        if (configuredAttrName === "key") {
          if (vForKeyInfo) {
            return vForKeyInfo;
          }
          if (isInVForScope && conventionalIdentityAttribute) {
            const loc = element.loc.start;
            throw new Error(
              `[vue-pom-generator] optionKeyAttribute maps ${componentName} to "key", but repeated ${describeConventionalOption(element)} has no resolvable v-for :key.\n`
              + `File: ${context.filename ?? "unknown"}:${loc.line}:${loc.column}\n\n`
              + `Fix: bind :key on the repeated option or remove the override to use the conventional :${conventionalIdentityAttribute} identity.`,
            );
          }
        }
        if (configuredAttrName && configuredAttrName !== "key") {
          const bindingKeyInfo = getBindingKeyInfo(element, configuredAttrName);
          if (bindingKeyInfo) {
            // `value` is the author-facing identity for option controls and produces
            // APIs such as selectByValue(value). Attribute names such as `data-value`
            // are selector implementation details rather than valid TS identifiers,
            // so they retain the generic `key` parameter.
            selectorParameterName = configuredAttrName === "value" ? "value" : "key";
            return bindingKeyInfo;
          }
          if (isInVForScope && conventionalIdentityAttribute) {
            const loc = element.loc.start;
            throw new Error(
              `[vue-pom-generator] optionKeyAttribute maps ${componentName} to "${configuredAttrName}", but repeated ${describeConventionalOption(element)} does not bind :${configuredAttrName}.\n`
              + `File: ${context.filename ?? "unknown"}:${loc.line}:${loc.column}\n\n`
              + `Fix: bind :${configuredAttrName} on the option element or remove the override to use the conventional :${conventionalIdentityAttribute} identity.`,
            );
          }
        }

        // Standard selection controls own a domain identity distinct from Vue's
        // reconciliation key. Require that identity so generated option accessors are
        // predictable: radios bind :value and ARIA options bind :data-value.
        if (conventionalIdentityAttribute) {
          const bindingKeyInfo = getBindingKeyInfo(element, conventionalIdentityAttribute);
          if (bindingKeyInfo) {
            selectorParameterName = conventionalIdentityAttribute === "value" ? "value" : "key";
            return bindingKeyInfo;
          }
          if (isInVForScope) {
            const loc = element.loc.start;
            throw new Error(
              `[vue-pom-generator] Repeated ${describeConventionalOption(element)} must bind :${conventionalIdentityAttribute} for generated option selection.\n`
              + `Component: ${componentName}\n`
              + `File: ${context.filename ?? "unknown"}:${loc.line}:${loc.column}`,
            );
          }
        }

        if (vForKeyInfo) {
          return vForKeyInfo;
        }

        const slotKeyInfo = getContainedInSlotDataKeyInfo(element, hierarchyMap);
        if (slotKeyInfo) {
          // A click handler that is a bare slot-scope variable (e.g. @click="toggle"
          // inside <template #trigger="{ toggle }">) is an event callback, not
          // per-iteration row data. The enclosing scoped slot renders a single
          // trigger control, so it must not inherit the slot's keyed selector —
          // otherwise the generator emits an unusable keyed accessor for what is
          // always one element. Method-call handlers (`remove(item)`) and member
          // access (`data.action()`) pass row data and stay keyed.
          if (isSlotScopeCallbackClickHandler(element, hierarchyMap)) {
            return null;
          }
          // The fallback key chain ends in the bare slot-scope variable
          // (`v.key ?? v.data?.id ?? ... ?? v`). When the prop is a callback
          // function (e.g. ImmyPopup's `cancelAction` handed to
          // `#popup-footer="{ cancel }"`), none of the probed members exist, so
          // the terminal fallback stringifies the entire function source into
          // the emitted data-testid. Sibling elements in the same slot can prove
          // the variable is a callback: a bare-identifier click handler naming it
          // (e.g. @click="cancel" beside @click="save") means the slot props are
          // callback-shaped rather than row data, so the chain must not be
          // interpolated into the selector. The callback set was snapshotted when
          // the compiler entered the slot template, before sibling handlers were
          // instrumented.
          const slotTemplateNode = getContainedInSlotTemplateNode(element, hierarchyMap);
          const degenerateKeyVariable = getDegenerateSlotScopeFallbackKeyVariable(slotKeyInfo.rawExpression);
          if (
            degenerateKeyVariable
            && slotTemplateNode
            && slotScopeCallbackVariablesByTemplate.get(slotTemplateNode)?.has(degenerateKeyVariable)
          ) {
            return null;
          }
          return slotKeyInfo;
        }

        // Cross-file key registry: if this component was recorded by a parent as being
        // rendered inside a keyed slot, use the registered prop to build a keyed expression.
        if (crossFileKeyRegistry) {
          const propName = crossFileKeyRegistry.get(componentName);
          if (propName) {
            const fallbackExpr = buildSlotScopeFallbackKeyExpression(propName);
            const runtimeExpression = createSimpleExpression(fallbackExpr, false, element.loc);
            const selectorExpression = context.prefixIdentifiers
              ? processExpression(runtimeExpression, context)
              : runtimeExpression;
            const selectorSource = getVueExpressionSource(selectorExpression, "compiled", "content");
            return toResolvedKeyInfo(selectorSource, fallbackExpr);
          }
        }

        return null;
      };

      // `bestKeyInfo` carries the keyed selector shape end-to-end:
      // - selectorFragment: the fragment used in generated selector-side templates
      // - runtimeFragment: the fragment used when preserving/matching runtime-facing ids
      // - rawExpression: the author-visible raw expression when the fragment came from wrapping
      //   a plain expression like `item.id` instead of reusing an existing template literal
      //
      // Expected fragments:
      // - direct v-for key `item.id`        -> selector `${_ctx.item.id}` / runtime `${item.id}`
      // - template-literal key `line-${id}` -> `line-${_ctx.id}` / `line-${id}`
      const bestKeyInfo = getBestAvailableKeyInfo();
      const bestKeyPlaceholder = bestKeyInfo?.selectorFragment ?? null;

      // Runtime click wrappers use the same normalization, but only need the runtime fragment itself.
      const bestRuntimeKeyPlaceholder = bestKeyInfo?.runtimeFragment ?? null;

    // Component composition needs invocation identity, not merely the child type. A
    // generator-owned marker falls through to the child's DOM root and becomes the
    // scope for its generated POM. Slot-scope keys are deliberately excluded here:
    // supplied slot content is already scoped by the keyed component receiving the
    // slot, and requiring the same key again would produce `Field(key).Option(key)`.
    if (isComponentLikeTag(element.tag)) {
      const componentInstanceKeyInfo = getKeyDirectiveInfo(element)
        || getContainedInVForDirectiveKeyInfo(context, element, hierarchyMap);
      const instanceContract = getInstanceWrapperContract(element.tag);

      if ((instanceContract?.forwardedTestIdTargetOffsets.size ?? 0) > 0) {
        if (tryGetExistingElementDataTestId(element, POM_INSTANCE_ATTRIBUTE)) {
          const loc = element.loc.start;
          throw new Error(
            `[vue-pom-generator] ${POM_INSTANCE_ATTRIBUTE} is generator-owned and cannot be authored manually.\n`
            + `Component: ${componentName}\n`
            + `File: ${context.filename ?? "unknown"}:${loc.line}:${loc.column}`,
          );
        }

        const sourceId = getElementSourceId(element);
        const semanticNameCandidates = getComponentInstanceNameCandidates(element);
        const componentTypeName = toPascalCase(element.tag);
        const instanceNameCandidates = componentInstanceKeyInfo
          ? [componentTypeName, ...semanticNameCandidates.filter(candidate => candidate !== componentTypeName)]
          : semanticNameCandidates;
        const instanceName = instanceNameCandidates
          .find((candidate) => {
            const owner = componentInstanceNameOwnerByName.get(candidate);
            return !owner || (
              !!componentInstanceKeyInfo
              && owner.keyed
              && owner.componentName === element.tag
            );
          });
        // Repeated structural wrappers often have no semantic signal beyond their tag.
        // Once every candidate is already claimed, omit only this composition edge;
        // normal control/test-id generation for the invocation still runs below.
        if (instanceName) {
          componentInstanceNameOwnerByName.set(instanceName, {
            componentName: element.tag,
            keyed: !!componentInstanceKeyInfo,
            sourceId,
          });
          const runtimeMarker = componentInstanceKeyInfo
            ? templateAttributeValue(`${componentName}-${componentInstanceKeyInfo.runtimeFragment}-${instanceName}-component`)
            : staticAttributeValue(`${componentName}-${instanceName}-component`);
          const selector = componentInstanceKeyInfo
            ? createPomStringPattern(`${componentName}-\${key}-${instanceName}-component`, "parameterized", ["key"])
            : createPomStringPattern(`${componentName}-${instanceName}-component`, "static", []);

          upsertAttribute(element, POM_INSTANCE_ATTRIBUTE, runtimeMarker, context);

          const slotTemplate = getContainedInSlotTemplateNode(element, hierarchyMap);
          const slotName = slotTemplate ? getSlotNameFromTemplate(slotTemplate) : null;
          const slotOwner = slotTemplate
            ? getNearestComponentAncestor(slotTemplate, hierarchyMap, isComponentLikeTag)
            : null;

          dependencies.componentInstances ??= [];
          dependencies.componentInstances.push({
            sourceId,
            componentName: element.tag,
            instanceName,
            selector,
            parameters: componentInstanceKeyInfo ? [createPomParameterSpec("key", "string")] : [],
            suppliedSlot: slotName && slotOwner
              ? { ownerSourceId: getElementSourceId(slotOwner), name: slotName }
              : undefined,
          });
        }
      }
    }

    // If we can prove the v-for iterable is a static literal list, capture the concrete
    // values (e.g. ['One', 'Two']). Downstream codegen can use this to:
    // - emit per-key methods (clickOneButton/clickTwoButton)
    // - narrow `key: string` parameters to a literal union where we still emit keyed methods
    const keyValuesOverride = tryGetContainedInStaticVForSourceLiteralValues(context, element, hierarchyMap);

    // Derive a stable semantic hint from conditional directives (v-if/v-else-if/v-else) when available.
    // This helps avoid generic Button/clickButton collisions for elements that provide a data-testid
    // but otherwise have no naming signals (and we intentionally avoid innerText-based naming).
    const parentKey = context?.parent ? (context.parent as object) : null;
    const conditional = getConditionalDirectiveInfo(element);

    let conditionalHint: string | null = null;
    const elementLocationKey = getElementLocationKey(element);
    let conditionalMergeGroupKey: string | null = (elementLocationKey
      ? conditionalMergeGroupByElementLoc.get(elementLocationKey) ?? null
      : null)
      ?? conditionalMergeGroupByElement.get(element)
      ?? null;

    if (!conditionalMergeGroupKey && context?.parent?.type === NodeTypes.IF_BRANCH) {
      const branch = context.parent as IfBranchNode;
      conditionalMergeGroupKey = conditionalMergeGroupByIfBranch.get(branch) ?? null;
    }

    // 1) If the v-if/v-else directive is still present on the element, use that.
    if (conditional && (conditional.kind === "if" || conditional.kind === "else-if")) {
      if (parentKey) {
        if (!conditionalMergeGroupKey) {
          if (conditional.kind === "if") {
            conditionalMergeGroupKey = `if-group:${++conditionalMergeGroupCounter}`;
          }
          else {
            conditionalMergeGroupKey = lastConditionalMergeGroupByParent.get(parentKey) ?? null;
          }
        }
        if (conditionalMergeGroupKey) {
          lastConditionalMergeGroupByParent.set(parentKey, conditionalMergeGroupKey);
        }
      }
      conditionalHint = tryExtractStableHintFromConditionalExpressionSource(conditional.source);
      if (conditionalHint && parentKey) {
        lastConditionalHintByParent.set(parentKey, conditionalHint);
      }
    }
    else if (conditional && conditional.kind === "else") {
      if (parentKey) {
        const previousHint = lastConditionalHintByParent.get(parentKey) ?? null;
        conditionalHint = previousHint ? `else ${previousHint}` : null;
        conditionalMergeGroupKey = lastConditionalMergeGroupByParent.get(parentKey) ?? null;
      }
    }

    // 2) If structural transforms already ran, infer from IF_BRANCH wrapper.
    if (!conditionalHint && context?.parent?.type === NodeTypes.IF_BRANCH) {
      const branch = context.parent as IfBranchNode;
      conditionalHint = conditionalHintByIfBranch.get(branch) ?? null;

      // Fallback: if we somehow missed the IF node pass (or the branch instance wasn't cached),
      // derive a stable hint directly from the branch condition.
      if (!conditionalHint) {
        const cond = (branch.condition ?? null) as (SimpleExpressionNode | CompoundExpressionNode | null);
        if (!cond) {
          conditionalHint = "else";
        } else {
          const condSource = getVueExpressionSource(cond, "content", "compiled");
          conditionalHint = tryExtractStableHintFromConditionalExpressionSource(condSource) ?? "if";
        }
      }
    }

    // 2b) Also consider v-show as contextual disambiguation (common for tab bodies).
    // This is intentionally NOT innerText-based and does not parse data-testid values.
    const showDirective = element.props.find((p): p is DirectiveNode => {
      return p.type === NodeTypes.DIRECTIVE && p.name === "show";
    });
    if (showDirective?.exp && (showDirective.exp.type === NodeTypes.SIMPLE_EXPRESSION || showDirective.exp.type === NodeTypes.COMPOUND_EXPRESSION)) {
      const exp = showDirective.exp as SimpleExpressionNode | CompoundExpressionNode;
      const source = getVueExpressionSource(exp, "content", "compiled");
      const showHint = tryExtractStableHintFromConditionalExpressionSource(source);
      if (showHint) {
        conditionalHint = conditionalHint ? `${conditionalHint} ${showHint}` : showHint;
      }
    }

    // 3) Inherit conditional context from ancestor elements.
    if (!conditionalHint) {
      let cur = hierarchyMap.get(element) || null;
      while (cur) {
        const inherited = conditionalHintByElement.get(cur) ?? null;
        if (inherited) {
          conditionalHint = inherited;
          break;
        }
        cur = hierarchyMap.get(cur) || null;
      }
    }

    if (conditionalHint) {
      conditionalHintByElement.set(element, conditionalHint);
    }

    // Some branches need a formatted tag suffix / native role. Compute lazily and cache.
    let cachedTagSuffix: string | null = null;
    const getTagSuffix = () => {
      cachedTagSuffix ??= formatTagName(element, resolvedNativeWrappers);
      return cachedTagSuffix;
    };
    const getNativeRoleFromTagSuffix = () => getTagSuffix().slice(1);

    const getHandlerAttributeValueDataTestId = (handlerAttributeValue: string): AttributeValue => {
      const tagSuffix = getTagSuffix();
      return bestKeyPlaceholder
        ? templateAttributeValue(`${componentName}_${handlerAttributeValue}-${bestKeyPlaceholder}${tagSuffix}`)
        : staticAttributeValue(`${componentName}_${handlerAttributeValue}${tagSuffix}`);
    };

    const getClickDataTestId = (clickSuffix: string): AttributeValue => {
      const tagSuffix = getTagSuffix();
      return bestKeyPlaceholder
        ? templateAttributeValue(`${componentName}-${bestKeyPlaceholder}${clickSuffix}${tagSuffix}`)
        : staticAttributeValue(`${componentName}${clickSuffix}${tagSuffix}`);
    };

    const getClickRuntimeDataTestId = (clickSuffix: string): AttributeValue => {
      const tagSuffix = getTagSuffix();
      return bestRuntimeKeyPlaceholder
        ? templateAttributeValue(`${componentName}-${bestRuntimeKeyPlaceholder}${clickSuffix}${tagSuffix}`)
        : staticAttributeValue(`${componentName}${clickSuffix}${tagSuffix}`);
    };

    const getSubmitDataTestId = (identifier: string): string => {
      const tagSuffix = getTagSuffix();
      return `${componentName}-${identifier}${tagSuffix}`;
    };


    const applyResolvedDataTestIdForElement = (args: {
      preferredGeneratedValue: AttributeValue;
      preferredRuntimeValue?: AttributeValue;
      nativeRoleOverride?: string;
      entryOverrides?: DataTestIdEntryOverrides;
      addHtmlAttribute?: boolean;
      semanticNameHint?: string;
      semanticNameHintAlternates?: string[];
      pomMergeKey?: string;
    }) => {
      const nativeRole = args.nativeRoleOverride ?? getNativeRoleFromTagSuffix();
      return applyResolvedDataTestId({
        element,
        componentName,
        parentComponentName,
        context,
        contextFilename: context.filename,
        dependencies,
        generatedMethodContentByComponent,
        nativeRole,
        preferredGeneratedValue: args.preferredGeneratedValue,
        preferredRuntimeValue: args.preferredRuntimeValue,
        keyInfo: bestKeyInfo,
        selectorParameterName,
        keyValuesOverride,
        entryOverrides: args.entryOverrides,
        semanticNameHint: args.semanticNameHint,
        semanticNameHintAlternates: args.semanticNameHintAlternates,
        pomMergeKey: args.pomMergeKey,
        addHtmlAttribute: args.addHtmlAttribute ?? true,
        testIdAttribute,
        existingIdBehavior,
        nameCollisionBehavior,
        warn,
        annotatorMetadata,
      });
    };

    // Inline the old nodeShouldBeIgnored gating logic, but compute signals incrementally.
    // Native wrapper detection + option-prefix needs are computed in one place to avoid duplicate checks.
    const { nativeWrappersValue, optionDataTestIdPrefixValue, semanticNameHint } = getNativeWrapperTransformInfo(element, componentName, resolvedNativeWrappers);
    const wrapperConfig = resolvedNativeWrappers[element.tag];
    const actionPropNames = resolveActionPropNames(wrapperConfig);
    const handlerDirective = findLoadActionDirective(element, actionPropNames);
    const handlerInfo = handlerDirective ? nodeHandlerAttributeInfo(element, actionPropNames) : null;

    if (wrapperConfig?.role === "button" && handlerDirective && !handlerInfo) {
      const loc = element.loc?.start;
      const locationHint = loc ? `${loc.line}:${loc.column}` : "unknown";
      const handlerSource = (handlerDirective.exp?.loc?.source ?? "").trim() || "<unknown>";
      const actionArgName = (handlerDirective.arg as SimpleExpressionNode).content;

      throw new Error(
        `[vue-pom-generator] Could not derive a semantic POM action name for button-like wrapper in ${componentName} (${context.filename ?? "unknown"}:${locationHint}).\n`
        + `Element: <${element.tag}>\n`
        + `Handler: ${handlerSource}\n\n`
        + `Fix: move complex inline logic into a named function (for example, const onAction = () => ...; then bind :${actionArgName}="onAction"), `
        + `or simplify the handler to a direct identifier/call the generator can name.`,
      );
    }

    if (wrapperConfig?.actionProp && !handlerDirective && !nodeHasStaticClickDirective(element)) {
      const loc = element.loc?.start;
      const locationHint = loc ? `${loc.line}:${loc.column}` : "unknown";

      throw new Error(
        `[vue-pom-generator] Wrapper <${element.tag}> declares actionProp "${wrapperConfig.actionProp}" but this usage in ${componentName} (${context.filename ?? "unknown"}:${locationHint}) binds neither :${wrapperConfig.actionProp} nor @click.\n`
        + `Fix: bind :${wrapperConfig.actionProp}="onAction" (or @click="...") so the usage exposes an actionable POM member, `
        + `or remove actionProp from the wrapper config if this component is not action-driven.`,
      );
    }

    if (nativeWrappersValue) {
      // Some wrappers (e.g. option-driven selects) require the option prefix even when we have a
      // native wrapper data-testid. Apply the prefix before we return.
      if (optionDataTestIdPrefixValue) {
        const existing = existingIdBehavior === "preserve"
          ? tryGetExistingElementDataTestId(element, testIdAttribute)
          : null;

        if (existing) {
          const loc = element.loc?.start;
          const locationHint = loc ? `${loc.line}:${loc.column}` : "unknown";
          const attrLabel = testIdAttribute || "data-testid";

          throw new Error(
            `[vue-pom-generator] existingIdBehavior="preserve" cannot safely preserve nested option ids for wrappers that require option-data-testid-prefix.\n`
            + `Component: ${componentName}\n`
            + `File: ${context.filename ?? "unknown"}:${locationHint}\n`
            + `Element: <${element.tag}>\n`
            + `Existing ${attrLabel}: ${JSON.stringify(existing.value)}\n\n`
            + `Fix: remove the explicit ${attrLabel}, or change existingIdBehavior to "overwrite" or "error".`,
          );
        }

        upsertAttribute(element, "option-data-testid-prefix", optionDataTestIdPrefixValue, context);
      }

      const nativeRole = resolvedNativeWrappers[element.tag]?.role ?? element.tag;

      const wrapperHintCandidates = [
        semanticNameHint,
        getStaticAttributeContent(element, "title"),
        getStaticAttributeContent(element, "label"),
        getStaticAttributeContent(element, "okTitle"),
        getStaticAttributeContent(element, "cancelTitle"),
        getStaticAttributeContent(element, "id") || getStaticAttributeContent(element, "name"),
        getInnerText(element) || null,
        (nameCollisionBehavior === "error" && semanticNameHint && conditionalHint)
          ? `${semanticNameHint} ${conditionalHint}`
          : conditionalHint,
      ]
        .map(value => (value ?? "").trim())
        .filter(Boolean)
        .filter((value, index, values) => values.indexOf(value) === index);

      // Wrapper-derived hints are often shared (e.g. many branches bind the same v-model path).
      // Keep the wrapper binding as the preferred name, but make stable author-facing props
      // available as fallbacks when strict collision mode needs to disambiguate.
      const [primarySemanticHint, ...alternates] = wrapperHintCandidates;
      const pomMergeKey = semanticNameHint && conditionalMergeGroupKey
        ? `wrapper:ifgroup:${conditionalMergeGroupKey}:model:${semanticNameHint}`
        : undefined;

      applyResolvedDataTestIdForElement({
        preferredGeneratedValue: nativeWrappersValue,
        nativeRoleOverride: nativeRole,
        semanticNameHint: primarySemanticHint,
        semanticNameHintAlternates: alternates.length ? alternates : undefined,
        pomMergeKey,
      });
      return;
    }

    const nativeHtmlRole = getNativeHtmlControlRole(element);
    if (nativeHtmlRole) {
      const rawIdentifier = getStaticAttributeContent(element, "id")
        || getStaticAttributeContent(element, "name");
      const labelText = getAssociatedLabelText(element, hierarchyMap);
      const { vModel, modelValue } = getModelBindingValues(element);
      // For radios/checkboxes using the standard component-library binding pattern
      // (`:value` + `:checked` + `@change`, no `v-model` — the de-facto convention to
      // preserve typed, non-string values that native-radio `v-model` would coerce),
      // there is no v-model/`:model-value` to derive an identifier from. Fall back to
      // the `:value` binding so the role path still emits a role-based keyed accessor
      // (`…-${key}-${valueToken}-radio`) instead of falling through to the @click
      // handler-name path (`…-${key}-SetModelValueValue-input`).
      const valueBindingHint = (nativeHtmlRole === "radio" || nativeHtmlRole === "checkbox")
        ? getBindingValueHint(element)
        : null;
      const bindingHint = modelValue || vModel || valueBindingHint || null;
      const labelToken = labelText ? toPascalCase(labelText) : "";
      const bindingToken = bindingHint ? toPascalCase(bindingHint) : "";

      let identifierToken: string | null = null;
      let semanticNameHint: string | undefined;

      if (nativeHtmlRole === "radio" || nativeHtmlRole === "checkbox") {
        if (rawIdentifier) {
          identifierToken = rawIdentifier;
          semanticNameHint = rawIdentifier;
        }
        else if (bindingToken && labelToken) {
          identifierToken = `${bindingToken}${labelToken}`;
          semanticNameHint = `${bindingHint || bindingToken} ${labelText || labelToken}`;
        }
        else if (labelToken) {
          identifierToken = labelToken;
          semanticNameHint = labelText || labelToken;
        }
        else if (bindingToken) {
          identifierToken = bindingToken;
          semanticNameHint = bindingHint || bindingToken;
        }
      }
      else if (rawIdentifier) {
        identifierToken = rawIdentifier;
        semanticNameHint = rawIdentifier;
      }
      else if (labelToken) {
        identifierToken = labelToken;
        semanticNameHint = labelText || labelToken;
      }
      else if (bindingToken) {
        identifierToken = bindingToken;
        semanticNameHint = bindingHint || bindingToken;
      }

      if (identifierToken) {
        const preferredGeneratedValue = bestKeyPlaceholder
          ? templateAttributeValue(`${componentName}-${bestKeyPlaceholder}-${identifierToken}-${nativeHtmlRole}`)
          : staticAttributeValue(`${componentName}-${identifierToken}-${nativeHtmlRole}`);

        applyResolvedDataTestIdForElement({
          preferredGeneratedValue,
          nativeRoleOverride: nativeHtmlRole,
          semanticNameHint: semanticNameHint || conditionalHint || undefined,
        });
        return;
      }
    }

    const innerText = getInnerText(element) || null;

    // RouterLink / :to is a special case; handle it early.
    const toDirective = nodeHasToDirective(element);
    if (toDirective) {
      const dataTestId = generateToDirectiveDataTestId(componentName, element, toDirective, context, hierarchyMap, resolvedNativeWrappers);
      const target = tryResolveToDirectiveTargetComponentName(toDirective);
      const routeNameHint = toDirectiveObjectFieldNameValue(toDirective);

      const existing = tryGetExistingElementDataTestId(element, testIdAttribute);

      // IMPORTANT: Do not use innerText as a naming disambiguator here; route target identity
      // should drive merging when multiple elements navigate to the same target.
      const semanticNameHint = routeNameHint || target || undefined;

      // HOWEVER, if we have no stable target identity (routeNameHint/target are missing), 
      // we must use other signals (innerText, existing data-testid) to avoid generic collisions.
      const alternates = (target ? [] : [innerText, existing?.value, conditionalHint]).filter(Boolean) as string[];

      const rawTo = (toDirective.exp?.loc?.source ?? "").trim();
      const pomMergeKey = routeNameHint
        ? `to:name:${routeNameHint}`
        : (rawTo ? `to:expr:${rawTo}` : undefined);

      const preferredGeneratedValue = dataTestId
        ?? (existing
          ? (existing.isDynamic ? templateAttributeValue(existing.template!) : staticAttributeValue(existing.value!))
          : null);

      if (!preferredGeneratedValue) {
        return;
      }

      applyResolvedDataTestIdForElement({
        preferredGeneratedValue,
        entryOverrides: target ? { targetPageObjectModelClass: target } : {},
        semanticNameHint,
        semanticNameHintAlternates: alternates,
        pomMergeKey,
      });
      return;
    }

    // `handler` is only actionable when this invocation is a proven native
    // wrapper. Arbitrary Vue components may expose a prop with that name, and
    // fragment components cannot receive an injected fallthrough attribute.
    // Emitting a method in either case creates a selector that cannot exist.
    if (handlerInfo && resolvedNativeWrappers[element.tag]) {
      const testId = getHandlerAttributeValueDataTestId(handlerInfo.semanticNameHint);

      applyResolvedDataTestIdForElement({
        preferredGeneratedValue: testId,
        semanticNameHint: handlerInfo.semanticNameHint || conditionalHint || undefined,
        pomMergeKey: handlerInfo.mergeKey,
      });
      return;
    }

    const inferredWrapperRole = resolvedNativeWrappers[element.tag]?.inferred
      ? resolvedNativeWrappers[element.tag]?.role
      : null;
    if (inferredWrapperRole && innerText) {
      applyResolvedDataTestIdForElement({
        preferredGeneratedValue: staticAttributeValue(`${componentName}-${innerText}-${inferredWrapperRole}`),
        nativeRoleOverride: inferredWrapperRole,
        semanticNameHint: innerText,
      });
      return;
    }

    // From here on out, we only care about:
    // - @click nodes
    // - submit buttons with an id/name
    // - nodes that require option-data-testid-prefix (even if they don't have click/submit)
    // Check for an existing data-testid BEFORE the @click path so that
    // existingIdBehavior="preserve" is honored for clickable elements too.
    // Without this, a <button @click="selectAll" :data-testid="`select-all-${id}`">
    // would be silently overwritten with a generated testid.
    // When existingIdBehavior is "overwrite", we still want the @click path to run
    // so the generated testid reflects the click handler semantics.
    const existingElementDataTestId = tryGetExistingElementDataTestId(element, testIdAttribute);
    const shouldPreserveExisting = existingElementDataTestId && existingIdBehavior === "preserve";
    const clickDirective = tryGetClickDirective(element);
    if (clickDirective && !shouldPreserveExisting) {
      const clickSuffix = getComposedClickHandlerContent(element, context, innerText, clickDirective, {
        componentName,
        contextFilename: context.filename,
      });

      // Derive a semantic hint from the click suffix (which is already derived from AST and/or innerText).
      // This is NOT derived by parsing the final data-testid.
      const clickHint = trimLeadingSeparators(clickSuffix) || undefined;
      const idOrName = getStaticIdOrNameHint(element) || undefined;

      const semanticHintCandidates = [clickHint, idOrName, innerText, conditionalHint]
        .map(value => (value ?? "").trim())
        .filter(Boolean)
        .filter((value, index, values) => values.indexOf(value) === index);

      // Prefer semantic signal from the handler or explicit id/name, but keep the lower-priority
      // hints available so strict name-collision mode can fall back to a stable human-facing label.
      const [semanticNameHint, ...semanticNameHintAlternates] = semanticHintCandidates;

      // Use the same AST-derived click hint as the merge key so wrapper expressions like
      // `() => doThing()` and `doThing()` can still merge.
      const pomMergeKey = clickHint ? `click:hint:${clickHint}` : undefined;

      const testId = getClickDataTestId(clickSuffix);
      const runtimeTestId = getClickRuntimeDataTestId(clickSuffix);

      const resolvedDataTestId = applyResolvedDataTestIdForElement({
        preferredGeneratedValue: testId,
        preferredRuntimeValue: runtimeTestId,
        semanticNameHint,
        semanticNameHintAlternates,
        pomMergeKey,
      });

      // Instrument @click handlers so Playwright can wait on deterministic UI-side events
      // without relying on network inspection.
      tryWrapClickDirectiveForTestEvents(element, testIdAttribute, resolvedDataTestId.runtimeValue);
      return;
    }

    if (existingElementDataTestId) {
      // Only generate POM members for existing test ids when the element is something we
      // consider interactive (based on role inferred from tag suffix).
      //
      // This avoids polluting POMs with static content nodes like <label>/<p> that often
      // have data-testid for assertions but should not get click* APIs.
      const inferredRole = getNativeRoleFromTagSuffix().toLowerCase();
      const isRecognizedInteractiveRole = inferredRole === "button"
        || inferredRole === "input"
        || inferredRole === "select"
        || inferredRole === "vselect"
        || inferredRole === "checkbox"
        || inferredRole === "toggle"
        || inferredRole === "radio"
        || inferredRole === "grid"
        || inferredRole === "link"
        || inferredRole === "tab"
        || isComponentLikeTag(element.tag);

      if (!isRecognizedInteractiveRole) {
        return;
      }

      // More aggressive hints for existing test-ids:
      // 1) id/name
      // 2) handler attribute
      // 3) inner text (labels)
      // 4) the data-testid value itself (last resort hint)
      const identifierHint = getStaticIdOrNameHint(element)
        || nodeHandlerAttributeValue(element, actionPropNames)
        || innerText
        || existingElementDataTestId.value
        || conditionalHint
        || undefined;

      const preferredGeneratedValue = existingElementDataTestId.isDynamic
        ? templateAttributeValue(existingElementDataTestId.template!)
        : staticAttributeValue(existingElementDataTestId.value!);

      applyResolvedDataTestIdForElement({
        preferredGeneratedValue,
        semanticNameHint: identifierHint,
      });
      return;
    }
    const isSubmit = (element.props.find((p): p is AttributeNode => p.type === NodeTypes.ATTRIBUTE && p.name === "type")?.value?.content === "submit");
    if (isSubmit) {
      // Prefer explicit identity (id/name), otherwise fall back to literal inner text.
      // When neither is present (e.g. button text is a ternary expression like
      // `{{ isNew ? 'Create' : 'Save' }}`), the behavior depends on
      // `missingSemanticNameBehavior`:
      //   - "error" (default): throw so authors fix the template
      //   - "ignore": fall back to the generic "submit" identifier, producing
      //     a `SubmitButton` / `clickSubmit()` surface on the generated POM
      let identifier = getStaticIdOrNameHint(element) || innerText;
      if (!identifier) {
        if (missingSemanticNameBehavior === "error") {
          const loc = element.loc?.start;
          const locationHint = loc ? `${loc.line}:${loc.column}` : "unknown";
          throw new Error(
            `[vue-pom-generator] submit button appears identifiable but no usable identity could be derived in ${componentName} (${context.filename ?? "unknown"}:${locationHint}) — `
            + `id/name were missing/empty and innerText was also missing/invalid. `
            + `Fix: give the button a static id/name, a static inner text, or set missingSemanticNameBehavior = "ignore" to fall back to the generic "submit" identifier.`,
          );
        }
        identifier = "submit";
      }

      const testId = getSubmitDataTestId(identifier);

      applyResolvedDataTestIdForElement({
        preferredGeneratedValue: staticAttributeValue(testId),
        semanticNameHint: identifier,
      });
    }
  };
}

// Internal exports for unit testing (not part of the public plugin API).
export const __internal = {
  normalizeControlLabelText,
  toKebabCaseTag,
  trimLeadingSeparators,
  tryExtractStableHintFromConditionalExpressionSource,
  normalizeSearchRoots: normalizeWrapperSearchRoots,
  buildVueSfcPathIndex,
  tryResolveSfcPathForTag: resolveSfcPathForTag,
  tryInferNativeWrapperRoleFromSfc: (
    tag: string,
    vueFilesPathMap?: Map<string, string>,
    wrapperSearchRoots: string[] = [],
  ) => resolveWrapperContractForTag({
    tag,
    vueFilesPathMap,
    wrapperSearchRoots,
    testIdAttribute: "data-testid",
  }),
  getConditionalDirectiveInfo,
  getNativeHtmlControlRole,
  getLabelNodeText,
  getAssociatedLabelText,
  tryWrapClickDirectiveForTestEvents,
  resetCaches: resetWrapperContractCaches,
};
