import {
  CodeBlockWriter,
  IndentationText,
  NewLineKind,
  Project,
  QuoteKind,
  StructureKind,
  type ClassDeclaration,
  type ClassDeclarationStructure,
  type ConstructorDeclarationStructure,
  type ExportDeclarationStructure,
  type GetAccessorDeclarationStructure,
  type ImportDeclarationStructure,
  type MethodDeclarationStructure,
  type OptionalKind,
  type ParameterDeclarationStructure,
  type PropertyDeclarationStructure,
  type SourceFile,
  type SourceFileStructure,
  type WriterFunction,
} from "ts-morph";

export { VariableDeclarationKind } from "ts-morph";
export {
  StructureKind,
  type ClassDeclarationStructure,
  type ConstructorDeclarationStructure,
  type ExportDeclarationStructure,
  type GetAccessorDeclarationStructure,
  type ImportDeclarationStructure,
  type MethodDeclarationStructure,
  type OptionalKind,
  type ParameterDeclarationStructure,
  type PropertyDeclarationStructure,
  type WriterFunction,
};

export type TypeScriptWriter = CodeBlockWriter;
export type TypeScriptSourceFile = SourceFile;
export type TypeScriptSourceStructure = OptionalKind<SourceFileStructure>;
export type TypeScriptClassMember =
  | OptionalKind<ConstructorDeclarationStructure>
  | OptionalKind<GetAccessorDeclarationStructure>
  | OptionalKind<MethodDeclarationStructure>
  | OptionalKind<PropertyDeclarationStructure>;

export interface PersistedTypeScriptRenderCacheEntry {
  inputHash: string;
  content: string;
}

export interface TypeScriptRenderCacheOptions {
  hashCode?: (input: string) => string;
  snapshot?: Array<[string, PersistedTypeScriptRenderCacheEntry]>;
}

type TypeScriptRenderCacheEntry =
  | { input: string; content: string }
  | { inputHash: string; content: string };

/** One latest rendered value per output. Never retains ASTs. */
export class TypeScriptRenderCache {
  private readonly entries = new Map<string, TypeScriptRenderCacheEntry>();
  private readonly hashCode?: (input: string) => string;

  constructor(options: TypeScriptRenderCacheOptions = {}) {
    this.hashCode = options.hashCode;
    for (const [filePath, entry] of options.snapshot ?? []) {
      if (this.hashCode) this.entries.set(filePath, { inputHash: entry.inputHash, content: entry.content });
    }
  }

  render(filePath: string, input: string, build: () => string): string {
    const previous = this.entries.get(filePath);
    const inputHash = this.hashCode?.(input);
    if (previous) {
      if (this.hashCode) {
        if ("inputHash" in previous && previous.inputHash === inputHash) return previous.content;
      }
      else if ("input" in previous && previous.input === input) {
        return previous.content;
      }
    }
    const content = build();
    this.entries.set(
      filePath,
      this.hashCode ? { inputHash: inputHash!, content } : { input, content },
    );
    return content;
  }

  retain(filePaths: ReadonlySet<string>): void {
    for (const filePath of this.entries.keys()) {
      if (!filePaths.has(filePath)) this.entries.delete(filePath);
    }
  }

  /** Only entries from a cache constructed with `hashCode` can be persisted. */
  snapshot(): Array<[string, PersistedTypeScriptRenderCacheEntry]> {
    const entries: Array<[string, PersistedTypeScriptRenderCacheEntry]> = [];
    for (const [filePath, entry] of this.entries) {
      if ("inputHash" in entry) entries.push([filePath, { inputHash: entry.inputHash, content: entry.content }]);
    }
    return entries;
  }
}

export function createClassDeclaration(
  declaration: OptionalKind<ClassDeclarationStructure>,
  members: TypeScriptClassMember[],
): ClassDeclarationStructure {
  const result: ClassDeclarationStructure = { ...declaration, kind: StructureKind.Class };
  for (const member of members) {
    switch (member.kind) {
      case StructureKind.Constructor: (result.ctors ??= []).push(member); break;
      case StructureKind.GetAccessor: (result.getAccessors ??= []).push(member); break;
      case StructureKind.Method: (result.methods ??= []).push(member); break;
      case StructureKind.Property: (result.properties ??= []).push(member); break;
      default: throw new Error(`Unsupported class member kind: ${String(member.kind)}`);
    }
  }
  return result;
}

/** Resolve writer closures before comparing input, including their captured values. */
export function renderStructuredSourceFile(
  filePath: string,
  structure: TypeScriptSourceStructure,
  options: { prefixText?: string; cache?: TypeScriptRenderCache } = {},
): string {
  const build = () => {
    const project = createTypeScriptProject();
    const sourceFile = project.createSourceFile(filePath, structure);
    return ensureTrailingNewline(`${options.prefixText ?? ""}${sourceFile.getFullText()}`);
  };
  if (!options.cache) return build();

  // Writer callbacks in generated structures are pure emitters. Their text, rather
  // than Function.toString(), captures changed selectors, routes and child methods.
  const input = JSON.stringify([options.prefixText, structure], (_key, value: object | WriterFunction) => {
    if (typeof value !== "function") return value;
    const writer = createTypeScriptWriter();
    value(writer);
    return writer.toString();
  });
  return options.cache.render(filePath, input, build);
}

function createTypeScriptProject(): Project {
  return new Project({
    useInMemoryFileSystem: true,
    manipulationSettings: {
      indentationText: IndentationText.FourSpaces,
      newLineKind: NewLineKind.LineFeed,
      quoteKind: QuoteKind.Double,
      useTrailingCommas: false,
    },
  });
}

function ensureTrailingNewline(text: string): string {
  return text.endsWith("\n") ? text : `${text}\n`;
}

export function createTypeScriptWriter(): TypeScriptWriter {
  return new CodeBlockWriter({
    newLine: "\n",
    useTabs: false,
    indentNumberOfSpaces: 4,
  });
}

export function renderTypeScript(write: (writer: TypeScriptWriter) => void): string {
  const writer = createTypeScriptWriter();
  write(writer);
  return ensureTrailingNewline(writer.toString());
}

export function renderTypeScriptLines(lines: string[]): string {
  return renderTypeScript((writer) => {
    for (const line of lines) {
      writer.writeLine(line);
    }
  });
}

export function buildCommentBlock(lines: string[]): string {
  return renderTypeScript((writer) => {
    writer.writeLine("/**");
    for (const line of lines) {
      writer.writeLine(` * ${line}`);
    }
    writer.writeLine(" */");
  });
}

export function buildFilePrefix(options: {
  referenceLib?: string;
  eslintDisableSortImports?: boolean;
  commentLines?: string[];
} = {}): string {
  let prefix = "";
  if (options.referenceLib) {
    prefix += `/// <reference lib="${options.referenceLib}" />\n`;
  }
  if (options.eslintDisableSortImports) {
    prefix += "/* eslint-disable perfectionist/sort-imports */\n";
  }
  if (options.commentLines?.length) {
    prefix += buildCommentBlock(options.commentLines);
  }
  return prefix;
}

export function renderSourceFile(
  filePath: string,
  build: (sourceFile: TypeScriptSourceFile) => void,
  options: {
    prefixText?: string;
  } = {},
): string {
  const project = createTypeScriptProject();
  const sourceFile = project.createSourceFile(filePath, "", { overwrite: true });
  build(sourceFile);
  const content = ensureTrailingNewline(sourceFile.getFullText());
  return options.prefixText
    ? ensureTrailingNewline(`${options.prefixText}${content}`)
    : content;
}

function renderClassDeclarationMembers(classDeclaration: ClassDeclaration): string {
  const memberTexts = classDeclaration.getMembers().map(member => member.getText());
  return memberTexts.length > 0
    ? ensureTrailingNewline(memberTexts.join("\n\n"))
    : "";
}

export function renderClassMembers(members: TypeScriptClassMember[]): string {
  const project = createTypeScriptProject();
  const sourceFile = project.createSourceFile("__members.ts", "", { overwrite: true });
  const classDeclaration = sourceFile.addClass({ name: "__Temp" });
  for (const member of members) {
    switch (member.kind) {
      case StructureKind.Constructor:
        classDeclaration.addConstructor(member);
        break;
      case StructureKind.GetAccessor:
        classDeclaration.addGetAccessor(member);
        break;
      case StructureKind.Method:
        classDeclaration.addMethod(member);
        break;
      case StructureKind.Property:
        classDeclaration.addProperty(member);
        break;
      default:
        throw new Error(`Unsupported class member kind: ${String(member.kind)}`);
    }
  }
  return renderClassDeclarationMembers(classDeclaration);
}

export function writeCommentBlock(writer: TypeScriptWriter, lines: string[]): void {
  writer.write(buildCommentBlock(lines));
}

export function addNamedImport(
  sourceFile: TypeScriptSourceFile,
  options: {
    moduleSpecifier: string;
    namedImports: Array<string | { name: string; alias?: string }>;
    isTypeOnly?: boolean;
  },
) {
  return sourceFile.addImportDeclaration({
    moduleSpecifier: options.moduleSpecifier,
    isTypeOnly: options.isTypeOnly,
    namedImports: options.namedImports,
  });
}

export function addExportAll(sourceFile: TypeScriptSourceFile, moduleSpecifier: string) {
  return sourceFile.addExportDeclaration({ moduleSpecifier });
}

export function createClassMethod(
  method: Omit<OptionalKind<MethodDeclarationStructure>, "kind">,
): TypeScriptClassMember {
  return {
    kind: StructureKind.Method,
    ...method,
  };
}

export function createClassProperty(
  property: Omit<OptionalKind<PropertyDeclarationStructure>, "kind">,
): TypeScriptClassMember {
  return {
    kind: StructureKind.Property,
    ...property,
  };
}

export function createClassGetter(
  getter: Omit<OptionalKind<GetAccessorDeclarationStructure>, "kind">,
): TypeScriptClassMember {
  return {
    kind: StructureKind.GetAccessor,
    ...getter,
  };
}

export function createClassConstructor(
  constructorDeclaration: OptionalKind<ConstructorDeclarationStructure>,
): TypeScriptClassMember {
  return {
    kind: StructureKind.Constructor,
    ...constructorDeclaration,
  };
}
