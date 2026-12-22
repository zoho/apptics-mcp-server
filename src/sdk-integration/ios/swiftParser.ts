import * as fs from 'fs/promises';
import { readWholeRegularFileText } from '../safeRead';

/**
 * Swift/Objective-C code parser using efficient text-based parsing.
 */

export interface SwiftUIAppInfo {
  found: boolean;
  structName?: string;
  hasInit: boolean;
  initLocation?: { line: number; column: number };
  bodyLocation?: { line: number; column: number };
}

export interface AppDelegateInfo {
  found: boolean;
  className?: string;
  hasDidFinishLaunching: boolean;
  methodLocation?: { line: number; column: number };
}

export interface ImportInfo {
  hasAppticsImport: boolean;
  hasAppticsManagerImport: boolean;
  lastImportLine: number;
}

export interface InitializationInfo {
  hasAppticsInitialization: boolean;
  hasAppticsManagerConfiguration: boolean;
}

export type SourceLanguage = 'swift' | 'objc';

export interface MaskedSource {
  /** The source with comment text and string-literal contents replaced by spaces (line breaks kept). */
  code: string;
  /** 1 at every offset inside a comment or a string literal (delimiters included), else 0. */
  inside: Uint8Array;
}

/** Raw-string delimiters longer than this are not treated as one (keeps the terminator search cheap). */
const MAX_RAW_STRING_HASHES = 16;

/**
 * Lexical scan of Swift / Objective-C source in one linear pass. Offsets are preserved, so a search
 * on `code` finds only code and its positions apply to the original text. Handles // and block
 * comments (nested in Swift only, as in C they do not nest), "..." strings with escapes, Swift
 * multi-line """...""" and raw #"..."# / #"""..."""# strings, and Objective-C '...' character
 * literals. Quotes inside a string interpolation are not tracked, so the text of a string nested
 * in `\( )` may read as code (the outer literal still closes where it should); an unterminated
 * single-line literal ends at its line.
 */
export function maskSource(content: string, language: SourceLanguage = 'swift'): MaskedSource {
  const swift = language === 'swift';
  const n = content.length;
  const out = content.split('');
  const inside = new Uint8Array(n);
  // Mark [from, to) as inside; blank [blankFrom, blankTo) in `out`, keeping line breaks.
  const hide = (from: number, to: number, blankFrom: number, blankTo: number) => {
    inside.fill(1, from, Math.min(to, n));
    for (let k = blankFrom; k < blankTo && k < n; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  // Single-line literal whose text starts at `from`, closed by `quote` followed by `closer`
  // (a raw string's #s). Returns the index of the closing quote, or of the line break / end.
  const lineLiteralEnd = (from: number, quote: string, closer: string, escapes: boolean) => {
    let j = from;
    while (j < n && content[j] !== '\n') {
      if (escapes && content[j] === '\\') { j += 2; continue; }
      if (content[j] === quote && content.startsWith(closer, j + 1)) return j;
      j++;
    }
    return Math.min(j, n);
  };

  let i = 0;
  while (i < n) {
    const c = content[i];
    if (c === '/' && content[i + 1] === '/') {
      const end = content.indexOf('\n', i);
      const stop = end === -1 ? n : end;
      hide(i, stop, i, stop);
      i = stop;
    } else if (c === '/' && content[i + 1] === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < n) {
        if (content[j] === '*' && content[j + 1] === '/') {
          j += 2;
          if (--depth === 0) break;
        } else if (swift && content[j] === '/' && content[j + 1] === '*') {
          depth++;
          j += 2;
        } else j++;
      }
      hide(i, j, i, j);
      i = j;
    } else if (c === '"' || (swift && c === '#')) {
      let q = i;
      while (swift && content[q] === '#') q++;
      const hashes = q - i;
      if (content[q] !== '"' || hashes > MAX_RAW_STRING_HASHES) {
        i = Math.max(q, i + 1); // a #directive, or a run of #s: skip it whole (linear)
        continue;
      }
      const closer = '#'.repeat(hashes);
      if (swift && content.startsWith('"""', q)) {
        const terminator = '"""' + closer;
        const end = content.indexOf(terminator, q + 3);
        const stop = end === -1 ? n : end + terminator.length;
        hide(i, stop, q + 3, end === -1 ? n : end);
        i = stop;
      } else {
        const j = lineLiteralEnd(q + 1, '"', closer, hashes === 0);
        const closed = j < n && content[j] === '"';
        const stop = closed ? j + 1 + hashes : j;
        hide(i, stop, q + 1, j);
        i = stop;
      }
    } else if (!swift && c === "'") {
      const j = lineLiteralEnd(i + 1, "'", '', true);
      const closed = j < n && content[j] === "'";
      hide(i, closed ? j + 1 : j, i + 1, j);
      i = closed ? j + 1 : j;
    } else {
      i++;
    }
  }
  return { code: out.join(''), inside };
}

/**
 * `content` with the text of comments and string literals replaced by spaces (line breaks kept),
 * so offsets stay the same and a search finds only code. See maskSource.
 */
export function maskCommentsAndStrings(content: string, language: SourceLanguage = 'swift'): string {
  return maskSource(content, language).code;
}

/**
 * Parse Swift file structure using efficient text-based parsing.
 */
export async function parseSwiftFile(filePath: string): Promise<{
  swiftUIApp?: SwiftUIAppInfo;
  appDelegate?: AppDelegateInfo;
  imports: ImportInfo;
  initialization: InitializationInfo;
}> {
  const content = await readWholeRegularFileText(filePath, 'Source file');
  // Detection runs on code only: an `Apptics.initialize` in a comment or string is not an init.
  const code = maskCommentsAndStrings(content, 'swift');
  return parseSwiftFileTokenBased(code, code.split('\n'));
}

/**
 * Text-based parser for Swift files.
 */
function parseSwiftFileTokenBased(content: string, lines: string[]): {
  swiftUIApp?: SwiftUIAppInfo;
  appDelegate?: AppDelegateInfo;
  imports: ImportInfo;
  initialization: InitializationInfo;
} {
  let lastImportLine = 0;
  let hasAppticsImport = false;
  let hasAppticsManagerImport = false;
  let hasSwiftUIApp = false;
  let hasAppDelegate = false;
  let hasDidFinishLaunching = false;
  let hasAppticsInit = false;
  let hasAppticsManagerConfig = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) continue;

    if (line.startsWith('import ')) {
      lastImportLine = i + 1;
      const importName = line.substring('import '.length).trim();
      if (importName === 'Apptics' || importName === 'AppticsAnalytics' || importName.startsWith('Apptics')) {
        hasAppticsImport = true;
      }
      if (importName.includes('AppticsManager')) {
        hasAppticsManagerImport = true;
      }
    }

    // SwiftUI App detection
    if (line.includes('@main')) {
      hasSwiftUIApp = true;
    }

    // AppDelegate detection
    if (line.includes('class ') && (line.includes('AppDelegate') || line.includes(': UIApplicationDelegate'))) {
      hasAppDelegate = true;
    }
    if (line.includes('func application') && line.includes('didFinishLaunchingWithOptions')) {
      hasDidFinishLaunching = true;
    }

    if (line.includes('Apptics.initialize')) {
      hasAppticsInit = true;
    }
    if (line.includes('AppticsManager.shared.configure') || line.includes('AppticsManager.shared.initialize')) {
      hasAppticsManagerConfig = true;
    }
  }

  return {
    swiftUIApp: hasSwiftUIApp ? { found: true, hasInit: false } : { found: false, hasInit: false },
    appDelegate: hasAppDelegate ? { found: true, hasDidFinishLaunching } : { found: false, hasDidFinishLaunching: false },
    imports: {
      hasAppticsImport,
      hasAppticsManagerImport,
      lastImportLine
    },
    initialization: {
      hasAppticsInitialization: hasAppticsInit,
      hasAppticsManagerConfiguration: hasAppticsManagerConfig
    }
  };
}

/**
 * Parse Objective-C file structure.
 */
export async function parseObjectiveCFile(filePath: string): Promise<{
  appDelegate?: AppDelegateInfo;
  imports: ImportInfo;
  initialization: InitializationInfo;
}> {
  const content = await readWholeRegularFileText(filePath, 'Source file');
  const rawLines = content.split('\n');
  // Detection runs on code only (comments and string contents masked, offsets kept); the header
  // name of an #import is read from the original line once the masked line shows it is code.
  const lines = maskCommentsAndStrings(content, 'objc').split('\n');

  let lastImportLine = 0;
  let hasAppticsImport = false;
  let hasAppDelegate = false;
  let hasDidFinishLaunching = false;
  let hasAppticsInit = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) continue;

    if (line.startsWith('#import ')) {
      lastImportLine = i + 1;
      const rawLine = (rawLines[i] ?? '').slice(0, (lines[i] ?? '').trimEnd().length);
      if (line.includes('<Apptics/Apptics.h>') || rawLine.includes('"Apptics.h"')) {
        hasAppticsImport = true;
      }
    }

    // AppDelegate detection
    if (line.includes('@interface ') && line.includes('AppDelegate')) {
      hasAppDelegate = true;
    }
    if (line.includes('- (BOOL)application:') && line.includes('didFinishLaunchingWithOptions:')) {
      hasDidFinishLaunching = true;
    }

    // Initialization detection
    if (line.includes('[Apptics initialize') || line.includes('[Apptics initializeWithVerbose:')) {
      hasAppticsInit = true;
    }
  }

  return {
    appDelegate: hasAppDelegate ? { found: true, hasDidFinishLaunching } : { found: false, hasDidFinishLaunching: false },
    imports: {
      hasAppticsImport,
      hasAppticsManagerImport: false,
      lastImportLine
    },
    initialization: {
      hasAppticsInitialization: hasAppticsInit,
      hasAppticsManagerConfiguration: false
    }
  };
}

/**
 * Find the insertion point for code in a Swift method or init block.
 */
export function findMethodInsertionPoint(
  content: string,
  methodSignature: string
): { index: number; indent: string } | null {
  const lines = content.split('\n');
  let foundMethod = false;
  let braceDepth = 0;
  let methodStartLine = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;

    if (!foundMethod && line.includes(methodSignature)) {
      foundMethod = true;
      methodStartLine = i;
    }

    if (foundMethod) {
      // Count braces to find method body start
      for (const char of line) {
        if (char === '{') {
          braceDepth++;
          if (braceDepth === 1) {
            // Found opening brace of method
            const indent = line.substring(0, line.indexOf('{'));
            const insertLine = i + 1;
            const insertIndex = content.split('\n').slice(0, insertLine).join('\n').length + 1;
            return {
              index: insertIndex,
              indent: indent + '    ' // Add 4 spaces for method body indent
            };
          }
        }
        if (char === '}') {
          braceDepth--;
        }
      }
    }
  }

  return null;
}
