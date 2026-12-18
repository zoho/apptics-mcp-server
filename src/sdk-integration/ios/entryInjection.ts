import * as fs from 'fs/promises';
import { AppticsInitConfig, AppEntryPoint } from './pbxprojUtils';
import { parseSwiftFile, parseObjectiveCFile, maskSource, MaskedSource } from './swiftParser';
import { getOptionalModules } from './appticsOptionalModules';
import { readContainedFile, resolveContainedPath, writeContainedFile } from '../pathContainment';
import { assertValidSpmProductNames } from '../injectionGuards';

// Every search and placement below runs on masked source (comments and string contents blanked,
// offsets kept), so text in a comment or a string literal is never matched or written into.
export { maskCommentsAndStrings, maskSource } from './swiftParser';

export async function addAppticsImport(params: {
  projectPath: string;
  entryFilePath: string;
  language: 'swift' | 'objc';
  packageManager?: 'cocoapods' | 'spm';
  spmProductName?: string;
  /** Optional module ids: add their import lines after the last import. */
  optionalModuleIds?: string[];
}) {
  const { projectPath, entryFilePath, language, packageManager = 'spm', spmProductName, optionalModuleIds } = params;
  // Spliced into Swift source as `import <name>` (CWE-94): refuse before reading or writing.
  assertValidSpmProductNames([spmProductName], 'spmProductName');

  try {
    // Resolve the entry file to a canonical, containment-checked path and use THAT for the
    // read and the write (no re-opening by original name), so a symlink swap between check
    // and write cannot redirect the injection outside the project (CWE-59, TOCTOU).
    const safeEntryPath = await resolveContainedPath(projectPath, entryFilePath);
    let content = await readContainedFile(projectPath, safeEntryPath);
    
    const moduleName = packageManager === 'spm'
      ? (spmProductName || 'Apptics')
      : 'Apptics';
    // The generated initialization uses AppticsConfig members, which are defined in the `Apptics`
    // module. An SPM product module (e.g. AppticsAnalytics) only re-exports it transitively, and
    // Swift's MemberImportVisibility (on in new Xcode templates) requires the defining module to be
    // imported directly, so import `Apptics` alongside the product module.
    const coreImports = language === 'swift'
      ? Array.from(new Set([`import ${moduleName}`, 'import Apptics']))
      : ['#import <Apptics/Apptics.h>'];
    // An import counts only when it is code at the top level: one in a comment, a string or an
    // `#if` block does not make the module available to the unconditional init code.
    const lines = content.split('\n');
    const existing = scanTopLevelImports(lines, language);
    const missingImports = coreImports.filter((statement) => !existing.statements.has(statement));

    let modified = false;
    if (missingImports.length > 0) {
      const lastImportLine = existing.last;
      if (lastImportLine >= 0) {
        lines.splice(lastImportLine + 1, 0, ...missingImports);
        content = lines.join('\n');
      } else {
        content = missingImports.join('\n') + '\n' + content;
      }
      modified = true;
    }

    // Add optional module imports after the last import (run even when core import already exists, so incremental module add works)
    if (optionalModuleIds && optionalModuleIds.length > 0) {
      const modules = getOptionalModules(optionalModuleIds);
      const lines2 = content.split('\n');
      const imports2 = scanTopLevelImports(lines2, language);
      const lastImportIdx = imports2.last;
      if (lastImportIdx >= 0) {
        const toInsert: string[] = [];
        for (const m of modules) {
          const imp = language === 'swift' ? m.importSwift : m.importObjc;
          if (imp && !imports2.statements.has(imp) && !toInsert.includes(imp)) toInsert.push(imp);
        }
        if (toInsert.length > 0) {
          lines2.splice(lastImportIdx + 1, 0, ...toInsert);
          content = lines2.join('\n');
          modified = true;
        }
      }
    }

    if (modified) {
      await writeContainedFile(projectPath, safeEntryPath, content);
    }

    return {
      success: true,
      importAdded: modified,
      message: modified ? 'Import added successfully' : 'Import already exists'
    };
  } catch (error: any) {
    throw new Error(`Failed to add import: ${error.message}`);
  }
}

export async function addAppticsInitialization(params: {
  projectPath: string;
  entryFilePath: string;
  language: 'swift' | 'objc';
  entryPoint?: AppEntryPoint;
  verbose?: boolean;
  includeAdvancedConfig?: boolean;
  config?: AppticsInitConfig;
  useManagerWrapper?: boolean;
  /** Optional module ids: add their config lines before initialize/configure. */
  optionalModuleIds?: string[];
}) {
  const {
    projectPath,
    entryFilePath,
    language,
    entryPoint = 'appDelegate',
    verbose = true,
    includeAdvancedConfig = false,
    config,
    useManagerWrapper = false,
    optionalModuleIds
  } = params;

  if (entryPoint === 'swiftUI' && language !== 'swift') {
    throw new Error('SwiftUI entry point is only supported for Swift projects');
  }
  if (useManagerWrapper && language !== 'swift') {
    throw new Error('Apptics manager wrapper is available only for Swift projects');
  }

  try {
    // Canonical, containment-checked path used for every read and write below, so the
    // injection cannot be redirected outside the project by a symlink swap (CWE-59, TOCTOU).
    const safeEntryPath = await resolveContainedPath(projectPath, entryFilePath);
    let content = await readContainedFile(projectPath, safeEntryPath);

    let hasInitialization = false;
    if (language === 'objc') {
      const parsed = await parseObjectiveCFile(safeEntryPath);
      hasInitialization = parsed.initialization.hasAppticsInitialization;
    } else {
      const parsed = await parseSwiftFile(safeEntryPath);
      hasInitialization = parsed.initialization.hasAppticsInitialization || 
                         parsed.initialization.hasAppticsManagerConfiguration;
    }

    if (hasInitialization && (!optionalModuleIds || optionalModuleIds.length === 0)) {
      return {
        success: true,
        initializationAdded: false,
        message: 'Initialization already exists'
      };
    }

    if (hasInitialization && optionalModuleIds && optionalModuleIds.length > 0) {
      content = injectOptionalConfigLines(content, language, optionalModuleIds);
      await writeContainedFile(projectPath, safeEntryPath, content);
      return {
        success: true,
        initializationAdded: false,
        message: 'Optional module config lines added to existing initialization'
      };
    }

    if (entryPoint === 'swiftUI') {
      content = injectIntoSwiftUIApp(
        content,
        includeAdvancedConfig && !!config,
        config,
        verbose,
        useManagerWrapper,
        optionalModuleIds
      );
    } else if (language === 'swift') {
      const { code } = maskSource(content, 'swift');
      const methodBodyStart = findLaunchMethodBody(code, SWIFT_LAUNCH_METHODS, 'swift');

      if (methodBodyStart === -1) {
        throw new Error('Unable to locate application(_:didFinishLaunchingWithOptions:) in the provided file');
      }

      const methodBodyEnd = matchingBrace(code, methodBodyStart);
      const methodBodyCode = code.slice(methodBodyStart, methodBodyEnd === -1 ? code.length : methodBodyEnd);
      if (methodBodyCode.includes('AppticsManager.shared.configure') ||
          methodBodyCode.includes('Apptics.initialize')) {
        return {
          success: true,
          initializationAdded: false,
          message: 'Initialization already exists in method'
        };
      }

      const initCode = createSwiftInitCode(
        includeAdvancedConfig && !!config,
        config,
        verbose,
        methodBodyIndent(content, methodBodyStart),
        useManagerWrapper,
        optionalModuleIds
      );
      
      // Insert after opening brace
      content = content.slice(0, methodBodyStart + 1) + initCode + content.slice(methodBodyStart + 1);
    } else {
      const { code } = maskSource(content, 'objc');
      const methodBodyStart = findLaunchMethodBody(code, OBJC_LAUNCH_METHODS, 'objc');

      if (methodBodyStart === -1) {
        throw new Error('Unable to locate application:didFinishLaunchingWithOptions: in the provided file');
      }

      const initCode = createObjcInitCode(includeAdvancedConfig && !!config, config, verbose, optionalModuleIds);
      content = content.slice(0, methodBodyStart + 1) + initCode + content.slice(methodBodyStart + 1);
    }

    await writeContainedFile(projectPath, safeEntryPath, content);

    return {
      success: true,
      initializationAdded: true,
      message: 'Initialization added successfully'
    };
  } catch (error: any) {
    throw new Error(`Failed to add initialization: ${error.message}`);
  }
}

function injectIntoSwiftUIApp(
  content: string,
  useAdvancedConfig: boolean,
  config: AppticsInitConfig | undefined,
  verbose: boolean,
  useManagerWrapper: boolean,
  optionalModuleIds?: string[]
): string {
  const { code, inside } = maskSource(content, 'swift');

  // Find the struct declaration with ": App" (in code, not in a comment or string)
  const structMatch = /\bstruct\s+\w+\s*:\s*App\s*\{/.exec(code);
  if (!structMatch) {
    throw new Error('SwiftUI App struct not found in the provided file');
  }

  const structOpenBrace = structMatch.index + structMatch[0].length - 1;
  const structCloseBrace = matchingBrace(code, structOpenBrace);
  const structEnd = structCloseBrace === -1 ? code.length : structCloseBrace;

  // `var body` and `init()` count only as members of the App struct itself (brace depth 1 of it):
  // the same names inside a nested type or a method belong to something else.
  const bodyIndex = memberOfType(code, structOpenBrace, structEnd, /\bvar\s+body\b/g);
  if (bodyIndex === -1) {
    throw new Error('Could not locate SwiftUI App body to insert Apptics initialization');
  }

  const initCode = createSwiftInitCode(
    useAdvancedConfig,
    config,
    verbose,
    8,
    useManagerWrapper,
    optionalModuleIds
  );

  // The App struct's own init(), declared before or after `var body`.
  const initIndex = memberOfType(code, structOpenBrace, structEnd, /(?<![.\w])init\s*\(\s*\)\s*\{/g);

  if (initIndex !== -1) {
    const initBodyStart = code.indexOf('{', initIndex);
    const initBodyEnd = matchingBrace(code, initBodyStart);
    const initBodyCode = code.slice(initBodyStart, initBodyEnd === -1 ? structEnd : initBodyEnd);
    if (initBodyCode.includes('AppticsManager.shared.configure') ||
        initBodyCode.includes('Apptics.initialize')) {
      return content;
    }

    return (
      content.slice(0, initBodyStart + 1) +
      initCode +
      '\n' +
      content.slice(initBodyStart + 1)
    );
  }

  // New init() goes on its own line before `var body`; if that line break is inside a comment, or
  // `var body` shares its line with the struct's opening brace, insert right before `var body`.
  const insertPos = content.lastIndexOf('\n', bodyIndex);
  const safeInsertPos = insertPos <= structOpenBrace || inside[insertPos] ? bodyIndex : insertPos;
  const initBlock = `\n    init() {${initCode}\n    }\n`;
  return content.slice(0, safeInsertPos) + initBlock + content.slice(safeInsertPos);
}

/**
 * Index of the `}` that closes the brace opened at `open` in masked `code`, or -1 if the braces
 * are unbalanced (or `open` is not a `{`).
 */
function matchingBrace(code: string, open: number): number {
  if (open < 0 || code[open] !== '{') return -1;
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === '{') depth++;
    else if (code[i] === '}' && --depth === 0) return i;
  }
  return -1;
}

/**
 * Index of the first match of `pattern` (global) in masked `code` that is a direct member of the
 * type whose body opens at `open` and ends at `end` (brace depth 1 of that type), or -1. One
 * linear pass: matches arrive in order and the depth is carried forward between them.
 */
function memberOfType(code: string, open: number, end: number, pattern: RegExp): number {
  let depth = 0;
  let cursor = open + 1;
  pattern.lastIndex = open + 1;
  for (let match = pattern.exec(code); match && match.index < end; match = pattern.exec(code)) {
    for (; cursor < match.index; cursor++) {
      if (code[cursor] === '{') depth++;
      else if (code[cursor] === '}') depth--;
    }
    if (depth === 0) return match.index;
  }
  return -1;
}

function createSwiftInitCode(
  useAdvancedConfig: boolean,
  config: AppticsInitConfig | undefined,
  verbose: boolean,
  indentSize: number,
  useManagerWrapper: boolean,
  optionalModuleIds?: string[]
): string {
  const indent = ' '.repeat(indentSize);
  const sendData = config?.sendDataOnMobileNetworkByDefault ?? true;
  const trackOn = config?.trackOnByDefault ?? true;
  const anonymousType = config?.anonymousType ?? 'pseudoAnonymous';

  const optionalConfigLines: string[] = [];
  if (optionalModuleIds && optionalModuleIds.length > 0) {
    const modules = getOptionalModules(optionalModuleIds);
    for (const m of modules) {
      if (m.configSwift) optionalConfigLines.push(`${indent}${m.configSwift}`);
    }
  }
  const optionalBlock =
    optionalConfigLines.length > 0
      ? `\n${optionalConfigLines.join('\n')}\n`
      : '';

  if (useManagerWrapper) {
    if (useAdvancedConfig) {
      return `${optionalBlock}
${indent}// Configure Apptics via manager
${indent}AppticsManager.shared.configure(verbose: ${verbose}) { config in
${indent}    config.sendDataOnMobileNetworkByDefault = ${sendData}
${indent}    config.trackOnByDefault = ${trackOn}
${indent}    config.anonymousType = .${anonymousType}
${indent}}`;
    }

    return `${optionalBlock}
${indent}// Initialize Apptics via manager
${indent}AppticsManager.shared.configure(verbose: ${verbose})`;
  }

  if (useAdvancedConfig) {
    return `${optionalBlock}
${indent}// Configure Apptics SDK
${indent}AppticsConfig.default.sendDataOnMobileNetworkByDefault = ${sendData}
${indent}AppticsConfig.default.trackOnByDefault = ${trackOn}
${indent}AppticsConfig.default.anonymousType = .${anonymousType}

${indent}// Initialize Apptics
${indent}Apptics.initialize(withVerbose: ${verbose})`;
  }

  return `${optionalBlock}
${indent}// Initialize Apptics
${indent}Apptics.initialize(withVerbose: ${verbose})`;
}

/**
 * When initialization already exists, inject optional module config lines before the configure/initialize call.
 */
function injectOptionalConfigLines(
  content: string,
  language: 'swift' | 'objc',
  optionalModuleIds: string[]
): string {
  // Presence and the anchor are looked up in code only: a config line or an initialize call
  // mentioned in a comment or string neither counts as present nor anchors the insertion.
  const { code, inside } = maskSource(content, language);
  const modules = getOptionalModules(optionalModuleIds);
  const linesToAdd: string[] = [];
  for (const m of modules) {
    const line = language === 'swift' ? m.configSwift : m.configObjc;
    if (line && !code.includes(line) && !linesToAdd.includes(line)) linesToAdd.push(line);
  }
  if (linesToAdd.length === 0) return content;

  const indent = language === 'swift' ? '    ' : '    ';
  const block = linesToAdd.map((l) => indent + l.trim()).join('\n');

  const searchPatterns =
    language === 'swift'
      ? ['AppticsManager.shared.configure', 'Apptics.initialize(withVerbose:']
      : ['[Apptics initializeWithVerbose:'];
  let insertIndex = -1;
  for (const pattern of searchPatterns) {
    const idx = code.indexOf(pattern);
    if (idx !== -1) {
      insertIndex = idx;
      break;
    }
  }
  if (insertIndex === -1) return content;

  // Insert on the line before the call; if that line break is inside a block comment, right
  // before the call instead.
  const lineStart = content.lastIndexOf('\n', insertIndex);
  if (lineStart !== -1 && inside[lineStart]) {
    return content.slice(0, insertIndex) + '\n' + block + '\n' + content.slice(insertIndex);
  }
  const insertAt = lineStart === -1 ? 0 : lineStart + 1;
  return content.slice(0, insertAt) + '\n' + block + '\n' + content.slice(insertAt);
}

/**
 * The launch method Apptics initialization belongs in, most specific first. "The first method
 * whose name starts with application" would also match applicationDidBecomeActive or
 * application(_:open:options:), where the init would not run at a normal launch.
 * The parameter text before the label is bounded ({0,400}): an unbounded [^)]* rescans to the
 * next `)` from every `func application(`, which is quadratic on a crafted file.
 */
const SWIFT_LAUNCH_METHODS = [
  /func\s+application\s*\([^)]{0,400}?didFinishLaunchingWithOptions/g,
  /func\s+applicationDidFinishLaunching\s*\(/g,
  /func\s+application\s*\([^)]{0,400}?willFinishLaunchingWithOptions/g
];
const OBJC_LAUNCH_METHODS = [
  /-\s*\(\s*BOOL\s*\)\s*application\s*:\s*\([^)]{0,400}\)\s*\w+\s+didFinishLaunchingWithOptions\s*:/g,
  /-\s*\(\s*void\s*\)\s*applicationDidFinishLaunching\s*:/g,
  /-\s*\(\s*BOOL\s*\)\s*application\s*:\s*\([^)]{0,400}\)\s*\w+\s+willFinishLaunchingWithOptions\s*:/g
];

/**
 * Index of the `{` that opens the body of the first launch method definition in masked `code`
 * (patterns in priority order), or -1. Objective-C: the match must sit inside an
 * `@implementation … @end` block and be followed by its body `{` before any `;` (the
 * `- (void)m; {` form clang accepts is allowed), so a redeclaration in a class extension or
 * protocol is skipped. Swift: the first `{` after the signature. Linear in the file size.
 */
function findLaunchMethodBody(code: string, patterns: readonly RegExp[], language: 'swift' | 'objc'): number {
  const implementationStarts = language === 'objc' ? offsetsOf(code, /@implementation\b/g) : [];
  const blockEnds = language === 'objc' ? offsetsOf(code, /@end\b/g) : [];

  for (const source of patterns) {
    const pattern = new RegExp(source.source, 'g');
    const nextStop = forwardSearch(code, language === 'objc' ? /[{;]/g : /\{/g);
    const nextNonSpace = forwardSearch(code, /\S/g);
    let impl = 0; // implementationStarts[0..impl) are before the current match
    let ends = 0;
    for (let match = pattern.exec(code); match; match = pattern.exec(code)) {
      const signatureEnd = match.index + match[0].length;
      if (language === 'objc') {
        while (impl < implementationStarts.length && implementationStarts[impl]! < match.index) impl++;
        while (ends < blockEnds.length && blockEnds[ends]! < match.index) ends++;
        const lastImpl = impl > 0 ? implementationStarts[impl - 1]! : -1;
        const lastEnd = ends > 0 ? blockEnds[ends - 1]! : -1;
        if (lastImpl === -1 || lastEnd > lastImpl) continue; // not inside @implementation
      }
      const stop = nextStop(signatureEnd);
      if (stop === -1) continue;
      if (code[stop] === '{') return stop;
      // `;` first: a declaration, unless the body brace follows right after it.
      const next = nextNonSpace(stop + 1);
      if (next !== -1 && code[next] === '{') return next;
    }
  }
  return -1;
}

/** Start offsets of every match of global `pattern` in `text`. */
function offsetsOf(text: string, pattern: RegExp): number[] {
  const offsets: number[] = [];
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) offsets.push(m.index);
  return offsets;
}

/**
 * Returns a function giving the offset of the first match of global `pattern` at or after `from`
 * (-1 if none). Calls must use non-decreasing `from`; the last answer is reused while still
 * ahead, so a sequence of calls scans the text once.
 */
function forwardSearch(text: string, pattern: RegExp): (from: number) => number {
  let searchedFrom = -1;
  let found = -1;
  return (from: number) => {
    if (searchedFrom !== -1 && from >= searchedFrom && (found === -1 || found >= from)) return found;
    pattern.lastIndex = from;
    const m = pattern.exec(text);
    searchedFrom = from;
    found = m ? m.index : -1;
    return found;
  };
}

/** Indentation (in spaces) of the statements in the method body that opens at `braceIndex`. */
function methodBodyIndent(content: string, braceIndex: number): number {
  const width = (text: string) => text.replace(/\t/g, '    ').length;
  const rest = content.slice(braceIndex + 1).split('\n').slice(1);
  const firstStatement = rest.find((line) => line.trim().length > 0 && line.trim() !== '}');
  if (firstStatement) return width(/^\s*/.exec(firstStatement)![0]);
  const lineStart = content.lastIndexOf('\n', braceIndex) + 1;
  return width(/^\s*/.exec(content.slice(lineStart))![0]) + 4;
}

/**
 * Index of the last import at the top level of the file (-1 if none): an import inside
 * `#if canImport(...)` / `#ifdef` is conditional, and a line inserted after it would be too.
 * Only code counts: an import in a comment or string is not one, and an import line whose line
 * break is inside a block comment or multi-line string is not used as the place to insert after.
 */
export function lastTopLevelImportIndex(lines: readonly string[], language: 'swift' | 'objc'): number {
  return scanTopLevelImports(lines, language).last;
}

/**
 * The top-level (`#if` depth 0) imports in code: the index of the last usable one and each
 * statement in normal form (`import Module` without attributes or `;`, `#import <…>` with single
 * spaces), for "already imported" checks. Linear in the file size.
 */
function scanTopLevelImports(
  lines: readonly string[],
  language: 'swift' | 'objc'
): { last: number; statements: Set<string> } {
  const content = lines.join('\n');
  const { code, inside }: MaskedSource = maskSource(content, language);
  const codeLines = code.split('\n');
  const statements = new Set<string>();
  let last = -1;
  let depth = 0;
  let offset = 0;
  for (let i = 0; i < codeLines.length; i++) {
    const masked = codeLines[i] ?? '';
    const lineBreak = offset + masked.length;
    const line = masked.trim();
    if (/^#\s*if/.test(line)) depth++;
    else if (/^#\s*endif\b/.test(line)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && line.length > 0) {
      const statement = importStatement(lines[i] ?? '', masked, language);
      if (statement !== null) {
        statements.add(statement);
        if (!inside[lineBreak]) last = i;
      }
    }
    offset = lineBreak + 1;
  }
  return { last, statements };
}

// Sticky, applied one attribute at a time from a moving offset: linear. (The former
// /^(@_?\w+(\([^)]*\))?\s+)*import\s+\w/ backtracked exponentially on a run of attributes.)
const SWIFT_IMPORT_ATTRIBUTE = /@\w+(?:\([^)]*\))?\s+/y;
const SWIFT_IMPORT_KEYWORD = /import\s+(?=\w)/y;
const OBJC_IMPORT = /^(#import|@import)\s/;

/**
 * The import statement on a line in normal form, or null if the line's code is not an import.
 * `maskedLine` is the same line with comments and string contents blanked; the statement text is
 * taken from the original line over the masked line's code span (a quoted header name survives).
 */
function importStatement(rawLine: string, maskedLine: string, language: 'swift' | 'objc'): string | null {
  const start = maskedLine.search(/\S/);
  if (start === -1) return null;
  const text = rawLine.slice(start, maskedLine.trimEnd().length);
  if (language === 'objc') {
    return OBJC_IMPORT.test(text) ? text.replace(/\s+/g, ' ') : null;
  }
  let k = 0;
  for (;;) {
    SWIFT_IMPORT_ATTRIBUTE.lastIndex = k;
    if (!SWIFT_IMPORT_ATTRIBUTE.test(text)) break;
    k = SWIFT_IMPORT_ATTRIBUTE.lastIndex;
  }
  SWIFT_IMPORT_KEYWORD.lastIndex = k;
  if (!SWIFT_IMPORT_KEYWORD.test(text)) return null;
  const path = text.slice(SWIFT_IMPORT_KEYWORD.lastIndex).replace(/\s+/g, ' ').replace(/ ?;$/, '');
  return `import ${path}`;
}

function createObjcInitCode(
  useAdvancedConfig: boolean,
  config: AppticsInitConfig | undefined,
  verbose: boolean,
  optionalModuleIds?: string[]
): string {
  const sendData = config?.sendDataOnMobileNetworkByDefault ?? true;
  const trackOn = config?.trackOnByDefault ?? true;
  const anonymousType = config?.anonymousType ?? 'pseudoAnonymous';
  const anonType = anonymousType === 'nonAnonymous'
    ? 'APAnonymousTypeNonAnonymous'
    : 'APAnonymousTypePseudoAnonymous';

  const optionalConfigLines: string[] = [];
  if (optionalModuleIds && optionalModuleIds.length > 0) {
    const modules = getOptionalModules(optionalModuleIds);
    for (const m of modules) {
      if (m.configObjc) optionalConfigLines.push(`    ${m.configObjc}`);
    }
  }
  const optionalBlock =
    optionalConfigLines.length > 0 ? '\n' + optionalConfigLines.join('\n') + '\n\n' : '';

  if (useAdvancedConfig) {
    return `${optionalBlock}
    // Configure Apptics SDK
    AppticsConfig.defaultConfig.sendDataOnMobileNetworkByDefault = ${sendData ? 'YES' : 'NO'};
    AppticsConfig.defaultConfig.trackOnByDefault = ${trackOn ? 'YES' : 'NO'};
    AppticsConfig.defaultConfig.anonymousType = ${anonType};

    // Initialize Apptics
    [Apptics initializeWithVerbose:${verbose ? 'YES' : 'NO'}];`;
  }

  return `${optionalBlock}
    // Initialize Apptics
    [Apptics initializeWithVerbose:${verbose ? 'YES' : 'NO'}];`;
}

