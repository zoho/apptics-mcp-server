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
 * through rubyStringLiteral (see injectionGuards.ts).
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

export interface PodfileEditPlan {
  platform: 'ios' | 'osx';
  /** Used only when the Podfile has no platform line at all. */
  globalPlatformVersion: string;
  targets: PodfileTargetEdit[];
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
  const pinsAppticsVersion = /^\s*\$apptics_version\s*=/m.test(original);
  // A created target block uses the same linkage as the rest of the Podfile (a different linkage would
  // also split the shared Apptics pods into two variants).
  const frameworksLine = lines.map(codeOf).find((code) => /^use_frameworks!/.test(code));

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
      `${indent}pod ${rubyStringLiteral(pod)}${pinsAppticsVersion && pod.startsWith('Apptics') ? ', $apptics_version' : ''}`;
    const scriptLine = (indent: string, phase: { name: string; script: string }) =>
      `${indent}script_phase :name => ${rubyStringLiteral(phase.name)}, :script => ${rubyStringLiteral(phase.script)}, :execution_position => :before_compile`;

    const start = lines.findIndex((line) => targetNameOf(codeOf(line)) === target.name);
    if (start < 0) {
      const block = [`target ${rubyStringLiteral(target.name)} do`,
        ...(frameworksLine ? [`  ${frameworksLine}`] : []),
        ...(target.minimumBlockPlatformVersion ? [`  platform ${platformSymbol}, ${rubyStringLiteral(target.minimumBlockPlatformVersion)}`] : []),
        ...target.pods.map((pod) => podLine('  ', pod)),
        ...(target.scriptPhase ? [scriptLine('  ', target.scriptPhase)] : []), 'end'];
      lines.push('', ...block);
      changes.push(`added target '${target.name}' with ${target.pods.join(', ')}`);
      continue;
    }

    const end = blockEnd(lines, start);
    const body = lines.slice(start + 1, end).map(codeOf);
    const declared = new Set(body.map(podNameOf).filter((n): n is string => !!n).map((n) => n.toLowerCase()));
    const indent = `${leadingWhitespace(lines[start]!)}  `;
    const insert: string[] = [];
    if (target.minimumBlockPlatformVersion && !body.some((code) => /^platform\s+:/.test(code))) {
      insert.push(`${indent}platform ${platformSymbol}, ${rubyStringLiteral(target.minimumBlockPlatformVersion)}`);
    }
    const missingPods = target.pods.filter((pod) => !declared.has(pod.toLowerCase()));
    insert.push(...missingPods.map((pod) => podLine(indent, pod)));
    const hasScript = body.some((code) => /^script_phase\b/.test(code) && /apptics/i.test(code));
    if (target.scriptPhase && !hasScript) insert.push(scriptLine(indent, target.scriptPhase));
    if (insert.length > 0) {
      lines.splice(start + 1, 0, ...insert);
      changes.push(`target '${target.name}': added ${[...missingPods, ...(target.scriptPhase && !hasScript ? ['Apptics script phase'] : [])].join(', ') || 'platform line'}`);
    }
  }

  // Deployment-target fix: define the method once, then call it from the (single) post_install hook.
  const hookIdx = lines.findIndex((line) => /^post_install\b/.test(codeOf(line)));
  if (!lines.some((line) => codeOf(line).startsWith(`def ${APPTICS_HOOK_METHOD_NAME}`))) {
    if (hookIdx >= 0) {
      lines.splice(hookIdx, 0, ...APPTICS_HOOK_METHOD_LINES, '');
    } else {
      lines.push('', ...APPTICS_HOOK_METHOD_LINES);
    }
    changes.push(`added ${APPTICS_HOOK_METHOD_NAME} (raises pod targets to the app's deployment target)`);
  }
  const hookStart = lines.findIndex((line) => /^post_install\b/.test(codeOf(line)));
  if (hookStart < 0) {
    lines.push('', 'post_install do |installer|', `  ${appticsHookCall('installer')}`, 'end');
    changes.push('added a post_install hook calling it');
  } else {
    const variable = /^post_install\s+do\s*\|\s*([A-Za-z_]\w*)\s*\|/.exec(codeOf(lines[hookStart]!))?.[1];
    const hookBody = lines.slice(hookStart + 1, blockEnd(lines, hookStart)).map(codeOf);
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
  lines.forEach((line, i) => { if (test(codeOf(line))) out.push(i); });
  return out;
}

function leadingWhitespace(line: string): string {
  return /^\s*/.exec(line)![0];
}

/** Value of the first string literal in `code` when it starts with `keyword` (e.g. pod 'X' / target "Y" do). */
function firstLiteralAfter(keyword: string, code: string): string | undefined {
  const match = new RegExp(`^${keyword}\\s*\\(?\\s*(['"])((?:\\\\.|(?!\\1).)*)\\1`).exec(code);
  if (!match) return undefined;
  return match[2]!.replace(/\\(.)/g, '$1');
}

function targetNameOf(code: string): string | undefined {
  return /\bdo\b/.test(code) ? firstLiteralAfter('target', code) : undefined;
}

function podNameOf(code: string): string | undefined {
  return firstLiteralAfter('pod', code);
}

/** Index of the `end` that closes the block opened on `start` (lines.length if unbalanced). */
function blockEnd(lines: string[], start: number): number {
  let depth = 1;
  for (let i = start + 1; i < lines.length; i++) {
    const code = codeOf(lines[i]!);
    if (!code) continue;
    const opens = (/^(if|unless|while|until|case|begin|def|class|module)\b/.test(code) ? 1 : 0)
      + (/\bdo\s*(\|[^|]*\|)?\s*$/.test(code) ? 1 : 0);
    const closes = (/^end\b/.test(code) ? 1 : 0) + (/;\s*end\s*$/.test(code) && !/^end\b/.test(code) ? 1 : 0);
    depth += opens - closes;
    if (depth <= 0) return i;
  }
  return lines.length;
}
