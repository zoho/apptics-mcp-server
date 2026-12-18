/**
 * In-place editing of a Podfile the project already has.
 *
 * A Podfile is Ruby the user owns: version pins, sources, hooks, abstract targets, defs, variables,
 * comments. Regenerating it from `pod ipc podfile-json` (which exports only target definitions)
 * silently drops all of that, so an existing Podfile is only ever edited by INSERTING lines:
 *   - missing Apptics pods (and the Apptics script phase) at the top of each target's block,
 *   - a new target block for a target the Podfile does not mention yet,
 *   - a global platform line or the trunk source, only when the Podfile has none,
 *   - the deployment-target method, and one call to it from the user's own post_install hook.
 * Nothing that is already there is removed, reordered or rewritten. Every inserted value goes
 * through rubyStringLiteral (see injectionGuards.ts), and nothing is ever copied out of the
 * existing file: a line inside a =begin/=end comment or a heredoc is not code, and even a live
 * line is rebuilt from known tokens instead of being duplicated (CWE-94).
 *
 * Every pattern here runs on attacker-controllable lines, so none may backtrack more than
 * linearly (CWE-1333): string literals are read by a scanner, not a regex.
 */

import { rubyStringLiteral } from '../injectionGuards';
import { APPTICS_HOOK_METHOD_LINES, APPTICS_HOOK_METHOD_NAME, appticsHookCall } from './podfilePostInstall';

/** Same trunk source the integration writes into a Podfile it generates. */
export const TRUNK_SOURCE_URL = 'https://github.com/CocoaPods/Specs.git';

export interface PodfileTargetEdit {
  name: string;
  /** Pods this target must declare. */
  pods: string[];
  /** Added when the target's block has no Apptics script phase. */
  scriptPhase?: { name: string; script: string };
  /**
   * When set, a platform line with this version is added to the block if it has none (e.g. NSE needs 15.0).
   * Otherwise a created block declares no platform and inherits the Podfile's: a target with its own
   * version makes CocoaPods build every shared pod twice (e.g. AppticsAnalytics-iOS16.0 and -iOS26.0),
   * and both copies write the same XCFramework ("Multiple commands produce").
   */
  minimumBlockPlatformVersion?: string;
}

/** A target as CocoaPods evaluated the Podfile (`pod ipc podfile-json`), not as its text reads. */
export interface DeclaredPodfileTarget {
  /** Pods the target links: its own and those it inherits from enclosing (abstract) targets. */
  pods: string[];
  /** The target's own script phases. */
  scriptPhases: Array<{ name: string; script: string }>;
  /** True when the target's own definition sets a platform. */
  hasOwnPlatform: boolean;
}

export interface PodfileEditPlan {
  platform: 'ios' | 'osx';
  /** Used only when the Podfile has no platform line at all. */
  globalPlatformVersion: string;
  targets: PodfileTargetEdit[];
  /**
   * Targets the Podfile declares as CocoaPods evaluates it. When given, it alone decides which
   * targets exist and what they already have: a target declared by code the line scanner cannot
   * read (`%w[App Staging].each { |n| target n do ... end }`, `target :App do`) is never declared
   * a second time; the edit is refused instead (a second block makes CocoaPods reject the Podfile).
   */
  declaredTargets?: ReadonlyMap<string, DeclaredPodfileTarget>;
}

export interface PodfileEditResult {
  content: string;
  /** Human-readable list of what was inserted (empty when the Podfile already had everything). */
  changes: string[];
  /** Things that could not be done safely and were left for the user. */
  warnings: string[];
}

const TRUNK_MARKERS = ['cdn.cocoapods.org', 'github.com/CocoaPods/Specs', "'trunk'", '"trunk"'];

export function editExistingPodfile(original: string, plan: PodfileEditPlan): PodfileEditResult {
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const hadTrailingNewline = original.endsWith('\n');
  const lines = original.split(/\r?\n/);
  if (hadTrailingNewline) lines.pop();
  const changes: string[] = [];
  const warnings: string[] = [];
  const platformSymbol = plan.platform === 'osx' ? ':osx' : ':ios';
  const pinsAppticsVersion = /^[ \t]*\$apptics_version[ \t]*=/m.test(original);
  // A Podfile that pulls the Apptics pods from its own `source_url` mirror keeps doing so.
  const appticsSourceSuffix = original.includes('source_url =') && original.includes('Apptics-SDK/Scripts') &&
    original.includes(':source => source_url') ? ', :source => source_url' : '';
  // A created target block uses the same linkage as the rest of the Podfile (a different linkage would
  // also split the shared Apptics pods into two variants).
  const frameworks = frameworksDeclaration(codeLines(lines));
  if (frameworks.warning) warnings.push(frameworks.warning);
  const frameworksLine = frameworks.line;

  // Sources: an explicit source list replaces the default trunk, and the Apptics pods live on trunk.
  const sourceIdx = indexesWhere(lines, (code) => /^source\b/.test(code));
  if (sourceIdx.length > 0 && !sourceIdx.some((i) => TRUNK_MARKERS.some((m) => lines[i]!.includes(m)))) {
    lines.splice(sourceIdx[sourceIdx.length - 1]! + 1, 0, `source ${rubyStringLiteral(TRUNK_SOURCE_URL)}`);
    changes.push('added the CocoaPods trunk source (the Apptics pods are published there)');
  }

  if (indexesWhere(lines, (code) => /^platform\s+:(ios|osx)\b/.test(code)).length === 0) {
    const sources = indexesWhere(lines, (code) => /^source\b/.test(code));
    const at = sources.length > 0 ? sources[sources.length - 1]! + 1 : 0;
    lines.splice(at, 0, `platform ${platformSymbol}, ${rubyStringLiteral(plan.globalPlatformVersion)}`, '');
    changes.push(`added platform ${platformSymbol}, '${plan.globalPlatformVersion}'`);
  }

  for (const target of plan.targets) {
    const podLine = (indent: string, pod: string) =>
      `${indent}pod ${rubyStringLiteral(pod)}${pinsAppticsVersion && pod.startsWith('Apptics') ? ', $apptics_version' : ''}${pod.startsWith('Apptics') ? appticsSourceSuffix : ''}`;
    const scriptLine = (indent: string, phase: { name: string; script: string }) =>
      `${indent}script_phase :name => ${rubyStringLiteral(phase.name)}, :script => ${rubyStringLiteral(phase.script)}, :execution_position => :before_compile`;
    /** The lines a refused edit asks the user to add themselves (built from known tokens, like the edit). */
    const manualLines = (pods: readonly string[], phase: { name: string; script: string } | undefined) =>
      [...pods.map((pod) => podLine('  ', pod)), ...(phase ? [scriptLine('  ', phase)] : [])].join('\n');

    const codes = codeLines(lines);
    const start = codes.findIndex((code) => targetNameOf(code) === target.name);
    const evaluated = plan.declaredTargets?.get(target.name);
    if (plan.declaredTargets && !evaluated && start >= 0) {
      // The literal block is there but CocoaPods does not evaluate it (inside a condition or a
      // method that is not called): pods added to it would do nothing, a second block would clash.
      throw new Error(
        `The Podfile has a target ${rubyStringLiteral(target.name)} block that CocoaPods does not evaluate ` +
        '(it is inside a condition or a method that is not called), so Apptics cannot be added to it safely. ' +
        `Add these lines to the block that applies, then run again; the Podfile was not changed:\n${manualLines(target.pods, target.scriptPhase)}`
      );
    }
    if (start < 0 && !evaluated) {
      const block = [`target ${rubyStringLiteral(target.name)} do`,
        ...(frameworksLine ? [`  ${frameworksLine}`] : []),
        ...(target.minimumBlockPlatformVersion ? [`  platform ${platformSymbol}, ${rubyStringLiteral(target.minimumBlockPlatformVersion)}`] : []),
        ...target.pods.map((pod) => podLine('  ', pod)),
        ...(target.scriptPhase ? [scriptLine('  ', target.scriptPhase)] : []), 'end'];
      lines.push('', ...block);
      changes.push(`added target '${target.name}' with ${target.pods.join(', ')}`);
      continue;
    }

    const end = start < 0 ? start : blockEnd(codes, start);
    const body = codes.slice(start + 1, end);
    // What the target already has: CocoaPods' own evaluation when available (pods inherited from
    // an abstract target or declared in a loop count), otherwise the block's own lines.
    const declared = new Set((evaluated ? evaluated.pods : body.map(podNameOf).filter((n): n is string => !!n))
      .map((n) => n.toLowerCase()));
    const hasPlatform = evaluated ? evaluated.hasOwnPlatform : body.some((code) => /^platform\s+:/.test(code));
    const hasScript = evaluated
      ? evaluated.scriptPhases.some((phase) => /apptics/i.test(phase.name) || /apptics/i.test(phase.script))
      : body.some((code) => /^script_phase\b/.test(code) && /apptics/i.test(code));
    const missingPods = target.pods.filter((pod) => !declared.has(pod.toLowerCase()));
    const wantsPlatform = !!target.minimumBlockPlatformVersion && !hasPlatform;
    const wantsScript = !!target.scriptPhase && !hasScript;
    if (missingPods.length === 0 && !wantsPlatform && !wantsScript) continue;
    if (start < 0 || end === start) {
      // Declared by code the line scanner cannot edit: a loop (`%w[App Staging].each { |n| target n do`),
      // a symbol (`target :App do`), a one-line block. Appending a block would declare it twice.
      throw new Error(
        `The Podfile declares target ${rubyStringLiteral(target.name)} in a form this tool cannot edit safely ` +
        `(for example inside a loop, as a symbol or on one line), so nothing was changed. Add these lines to that ` +
        `target yourself, then run again:\n${manualLines(missingPods, wantsScript ? target.scriptPhase : undefined)}`
      );
    }
    const indent = `${leadingWhitespace(lines[start]!)}  `;
    const insert: string[] = [];
    if (wantsPlatform) {
      insert.push(`${indent}platform ${platformSymbol}, ${rubyStringLiteral(target.minimumBlockPlatformVersion!)}`);
    }
    insert.push(...missingPods.map((pod) => podLine(indent, pod)));
    if (wantsScript) insert.push(scriptLine(indent, target.scriptPhase!));
    if (insert.length > 0) {
      lines.splice(start + 1, 0, ...insert);
      changes.push(`target '${target.name}': added ${[...missingPods, ...(wantsScript ? ['Apptics script phase'] : [])].join(', ') || 'platform line'}`);
    }
  }

  // Deployment-target fix: define the method once, then call it from the (single) post_install hook.
  const hookIdx = codeLines(lines).findIndex((code) => /^post_install\b/.test(code));
  if (!codeLines(lines).some((code) => code.startsWith(`def ${APPTICS_HOOK_METHOD_NAME}`))) {
    if (hookIdx >= 0) {
      lines.splice(hookIdx, 0, ...APPTICS_HOOK_METHOD_LINES, '');
    } else {
      lines.push('', ...APPTICS_HOOK_METHOD_LINES);
    }
    changes.push(`added ${APPTICS_HOOK_METHOD_NAME} (raises pod targets to the app's deployment target)`);
  }
  const hookCodes = codeLines(lines);
  const hookStart = hookCodes.findIndex((code) => /^post_install\b/.test(code));
  if (hookStart < 0) {
    lines.push('', 'post_install do |installer|', `  ${appticsHookCall('installer')}`, 'end');
    changes.push('added a post_install hook calling it');
  } else {
    const hookEnd = blockEnd(hookCodes, hookStart);
    // A hook written on one line has no line inside it to insert the call into.
    const variable = hookEnd === hookStart ? undefined : /^post_install\s+do\s*\|\s*([A-Za-z_]\w*)\s*\|/.exec(hookCodes[hookStart]!)?.[1];
    const hookBody = hookCodes.slice(hookStart + 1, hookEnd);
    if (hookBody.some((code) => code.includes(`${APPTICS_HOOK_METHOD_NAME}(`))) {
      // Already wired (re-integration).
    } else if (variable) {
      lines.splice(hookStart + 1, 0, `${leadingWhitespace(lines[hookStart]!)}  ${appticsHookCall(variable)}`);
      changes.push(`existing post_install: added ${appticsHookCall(variable)} as its first line`);
    } else {
      warnings.push(
        `The Podfile's post_install hook is not in "post_install do |installer|" form, so ${APPTICS_HOOK_METHOD_NAME}(installer) ` +
        'was not added to it. Call it from that hook if pod targets fail with an unsupported deployment target.'
      );
    }
  }

  return { content: lines.join(eol) + (hadTrailingNewline ? eol : ''), changes, warnings };
}

/** Line without its comment and surrounding whitespace (quotes are respected). */
function codeOf(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i).trim();
    }
  }
  return line.trim();
}

function indexesWhere(lines: string[], test: (code: string) => boolean): number[] {
  const out: number[] = [];
  codeLines(lines).forEach((code, i) => { if (test(code)) out.push(i); });
  return out;
}

/**
 * Code of every line: '' for a comment-only line, a line inside a `=begin`/`=end` block comment,
 * and a heredoc body line. Scans must treat those as text, never as declarations, and the editor
 * must never re-emit them in a live position.
 */
function codeLines(lines: readonly string[]): string[] {
  const out: string[] = [];
  let inBlockComment = false;
  const pendingHeredocs: Array<{ id: string; indented: boolean }> = [];
  for (const line of lines) {
    if (inBlockComment) {
      out.push('');
      if (/^=end(\s|$)/.test(line)) inBlockComment = false;
      continue;
    }
    const heredoc = pendingHeredocs[0];
    if (heredoc) {
      out.push('');
      if ((heredoc.indented ? line.trim() : line) === heredoc.id) pendingHeredocs.shift();
      continue;
    }
    if (/^=begin(\s|$)/.test(line)) {
      inBlockComment = true;
      out.push('');
      continue;
    }
    const code = codeOf(line);
    out.push(code);
    for (const match of code.matchAll(/<<([~-]?)(['"`]?)([A-Za-z_]\w*)\2/g)) {
      pendingHeredocs.push({ id: match[3]!, indented: match[1] !== '' });
    }
  }
  return out;
}

/**
 * The use_frameworks! a created target block declares, rebuilt from known tokens: the existing
 * line is never copied, so nothing else written on it (`use_frameworks!; anything`) is duplicated.
 */
function frameworksDeclaration(codes: readonly string[]): { line?: string; warning?: string } {
  const code = codes.find((c) => /^use_frameworks!/.test(c));
  if (code === undefined) return {};
  const compact = code.replace(/\s+/g, '');
  if (compact === 'use_frameworks!') return { line: 'use_frameworks!' };
  const linkage = /^use_frameworks!\(?(?::linkage=>|linkage:):(static|dynamic)\)?$/.exec(compact)?.[1];
  if (linkage) return { line: `use_frameworks! :linkage => :${linkage}` };
  return {
    line: 'use_frameworks!',
    warning: 'The Podfile\'s use_frameworks! line has more on it than a :linkage option, so new target blocks ' +
      'declare plain use_frameworks!. Give them the same linkage as your other targets if they need it.'
  };
}

function leadingWhitespace(line: string): string {
  return /^\s*/.exec(line)![0];
}

/** Value of the first string literal in `code` when it starts with `keyword` (e.g. pod 'X' / target "Y" do). */
function firstLiteralAfter(keyword: string, code: string): string | undefined {
  if (!code.startsWith(keyword)) return undefined;
  let i = keyword.length;
  const skipSpaces = () => { while (i < code.length && /\s/.test(code[i]!)) i++; };
  skipSpaces();
  if (code[i] === '(') { i++; skipSpaces(); }
  else if (i === keyword.length && code[i] !== "'" && code[i] !== '"') return undefined; // `pods_x`, `podspec`: another word
  const quote = code[i];
  if (quote !== "'" && quote !== '"') return undefined;
  let value = '';
  for (i++; i < code.length; i++) {
    const ch = code[i]!;
    if (ch === '\\') {
      if (i + 1 >= code.length) return undefined;
      value += code[++i]!;
    } else if (ch === quote) {
      return value;
    } else {
      value += ch;
    }
  }
  return undefined; // unterminated literal
}

function targetNameOf(code: string): string | undefined {
  return /\bdo\b/.test(code) ? firstLiteralAfter('target', code) : undefined;
}

function podNameOf(code: string): string | undefined {
  return firstLiteralAfter('pod', code);
}

/** Name of the pod a line of code declares (`pod 'Name', ...`). */
export function podfilePodNameOf(code: string): string | undefined {
  return podNameOf(code);
}

/** Name of the target a line of code opens (`target 'Name' do`). */
export function podfileTargetNameOf(code: string): string | undefined {
  return targetNameOf(code);
}

/** Code of every Podfile line, block comments and heredoc bodies blanked (see codeLines). */
export function podfileCodeLines(lines: readonly string[]): string[] {
  return codeLines(lines);
}

/** Index of the `end` closing the block opened on `start`, given podfileCodeLines output. */
export function podfileBlockEnd(codes: readonly string[], start: number): number {
  return blockEnd(codes, start);
}

/**
 * True when a declaration continues on the next line: a trailing `,`, `\`, `=>` or opening bracket
 * (`pod 'X',` followed by `:git => ...`). Removing such a declaration removes its continuation too.
 */
export function podfileLineContinues(code: string): boolean {
  return /(?:[,\\([{]|=>)$/.test(code);
}

/**
 * Index of the line holding the `end` that closes the block opened on `start` (codes.length if
 * unbalanced). `start` itself when the block opens and closes on that one line
 * (`target 'App' do; pod 'X'; end`): such a block has no line to insert into.
 */
function blockEnd(codes: readonly string[], start: number): number {
  let depth = 0;
  let opened = false;
  for (const step of blockKeywordSteps(codes[start] ?? '')) {
    depth += step;
    if (step > 0) opened = true;
    if (opened && depth <= 0) return start;
  }
  if (depth <= 0) depth = 1;
  for (let i = start + 1; i < codes.length; i++) {
    const code = codes[i]!;
    if (!code) continue;
    for (const step of blockKeywordSteps(code)) {
      depth += step;
      if (depth <= 0) return i;
    }
  }
  return codes.length;
}

/** Keywords that always open a block that `end` closes. */
const ALWAYS_OPENS = new Set(['def', 'class', 'module', 'case', 'begin', 'for']);
/** Open a block at the start of a statement or expression; after a value they are modifiers (`pod 'X' if c`). */
const OPENS_UNLESS_MODIFIER = new Set(['if', 'unless', 'while', 'until']);
/** Loops whose optional `do` belongs to the loop itself (`while c do`), not to a new block. */
const LOOPS_WITH_OPTIONAL_DO = new Set(['while', 'until', 'for']);
/** Keywords after which a new expression starts, so a following `if` opens a block (`else if c`). */
const EXPRESSION_START_KEYWORDS = new Set([
  'then', 'else', 'elsif', 'do', 'begin', 'and', 'or', 'not', 'when', 'in', 'ensure', 'rescue',
  'if', 'unless', 'while', 'until', 'case'
]);
const PAIRED_DELIMITERS: Record<string, string> = { '(': ')', '[': ']', '{': '}', '<': '>' };

/**
 * +1 for every keyword in one line of code that opens a block closed by `end`, -1 for every `end`,
 * in order. Block openers count in expression position too (`stack = if c`, `x = case y`,
 * `v = begin`), modifiers do not (`pod 'X' if c`, `end while c`), and words inside string,
 * symbol, %-literal and regexp literals, method names (`.end`) and hash labels (`if:`) are not
 * keywords. One left-to-right pass: linear in the line's length (CWE-1333).
 */
function blockKeywordSteps(code: string): number[] {
  const steps: number[] = [];
  const n = code.length;
  /** What came before: nothing / an operator (an expression may start), a value, a `.` (method name follows). */
  let prev: 'start' | 'value' | 'dot' = 'start';
  let loopsAwaitingDo = 0;
  const isWordStart = (ch: string | undefined) => ch !== undefined && /[A-Za-z_]/.test(ch);
  const isWordChar = (ch: string | undefined) => ch !== undefined && /[A-Za-z0-9_]/.test(ch);
  let i = 0;
  while (i < n) {
    const ch = code[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++;
    } else if (ch === '#') {
      break;
    } else if (ch === "'" || ch === '"' || ch === '`' || (ch === '/' && prev === 'start')) {
      i = skipDelimited(code, i + 1, ch, ch);
      prev = 'value';
    } else if (ch === '%' && prev === 'start' && percentLiteralEnd(code, i) > i) {
      i = percentLiteralEnd(code, i);
      prev = 'value';
    } else if (ch === ':' && code[i + 1] === ':') {
      i += 2;
      prev = 'dot'; // Gem::Version: a constant name follows
    } else if (ch === ':' && (code[i + 1] === '"' || code[i + 1] === "'")) {
      i = skipDelimited(code, i + 2, code[i + 1]!, code[i + 1]!);
      prev = 'value';
    } else if (ch === ':' && isWordStart(code[i + 1])) {
      i++;
      while (isWordChar(code[i])) i++;
      if (code[i] === '?' || code[i] === '!' || code[i] === '=') i++;
      prev = 'value'; // :symbol
    } else if (ch === '@' || ch === '$') {
      i++;
      while (code[i] === '@') i++;
      if (isWordChar(code[i])) { while (isWordChar(code[i])) i++; } else i++; // $1, $!
      prev = 'value';
    } else if (ch === '?' && prev === 'start' && code[i + 1] !== undefined && code[i + 1] !== ' ') {
      i += code[i + 1] === '\\' ? 3 : 2; // character literal ?a
      prev = 'value';
    } else if (/[0-9]/.test(ch)) {
      while (isWordChar(code[i]) || (code[i] === '.' && /[0-9]/.test(code[i + 1] ?? ''))) i++;
      prev = 'value';
    } else if (isWordStart(ch)) {
      let j = i;
      while (isWordChar(code[j])) j++;
      const word = code.slice(i, j);
      const methodSuffix = (code[j] === '?' || code[j] === '!') && code[j + 1] !== '=';
      if (methodSuffix) j++;
      i = j;
      if (code[j] === ':' && code[j + 1] !== ':') {
        i++; // `if: value` is a hash key, and an expression follows it
        prev = 'start';
        continue;
      }
      if (prev === 'dot' || methodSuffix) {
        prev = 'value'; // `.end`, `Gem::Version`, `nil?`: a method or constant name, never a keyword
        continue;
      }
      if (word === 'end') {
        steps.push(-1);
        prev = 'value';
      } else if (word === 'do') {
        if (loopsAwaitingDo > 0) loopsAwaitingDo--;
        else steps.push(1);
        prev = 'start';
      } else if (ALWAYS_OPENS.has(word)) {
        steps.push(1);
        if (LOOPS_WITH_OPTIONAL_DO.has(word)) loopsAwaitingDo++;
        prev = 'start';
      } else if (OPENS_UNLESS_MODIFIER.has(word)) {
        if (prev === 'start') {
          steps.push(1);
          if (LOOPS_WITH_OPTIONAL_DO.has(word)) loopsAwaitingDo++;
        }
        prev = 'start';
      } else {
        prev = EXPRESSION_START_KEYWORDS.has(word) ? 'start' : 'value';
      }
    } else if (ch === ')' || ch === ']' || ch === '}') {
      i++;
      prev = 'value';
    } else if (ch === '.' && code[i + 1] !== '.') {
      i++;
      prev = 'dot';
    } else {
      i++;
      prev = 'start'; // an operator or opening bracket: an expression may start here
    }
  }
  return steps;
}

/** Index just past the literal whose body starts at `from` and ends at an unescaped `close` (nesting `open`). */
function skipDelimited(code: string, from: number, open: string, close: string): number {
  let depth = 1;
  for (let i = from; i < code.length; i++) {
    const ch = code[i]!;
    if (ch === '\\') i++;
    else if (ch === close && --depth === 0) return i + 1;
    else if (open !== close && ch === open) depth++;
  }
  return code.length;
}

/** Index just past a %-literal starting at `at` (`%w[...]`, `%i(...)`, `%q{...}`, `%(...)`), or `at` if it is not one. */
function percentLiteralEnd(code: string, at: number): number {
  let i = at + 1;
  if (/[qQwWiIrsx]/.test(code[i] ?? '')) i++;
  const delimiter = code[i];
  if (delimiter === undefined || /[A-Za-z0-9\s]/.test(delimiter)) return at;
  return skipDelimited(code, i + 1, delimiter, PAIRED_DELIMITERS[delimiter] ?? delimiter);
}
