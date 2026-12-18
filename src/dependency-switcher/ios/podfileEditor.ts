/**
 * Podfile editor for adding/removing Apptics pods.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { toolEnvironment } from '../../sdk-integration/toolEnvironment';
import { fileExists } from '../../sdk-integration/ios/utils';
import { getBuildSettings } from '../../sdk-integration/ios/xcodeProjectParser';
import { getMinDeploymentTarget } from '../../sdk-integration/ios/pbxprojUtils';
import { assertValidPodNames, rubyStringLiteral } from '../../sdk-integration/injectionGuards';
import { isAppticsPodName } from '../../sdk-integration/ios/appticsOptionalModules';
import { APPTICS_POST_INSTALL_HOOK_LINES } from '../../sdk-integration/ios/podfilePostInstall';
import {
  editExistingPodfile,
  podfileBlockEnd,
  podfileCodeLines,
  podfileLineContinues,
  podfilePodNameOf,
  podfileTargetNameOf,
  type DeclaredPodfileTarget,
  type PodfileEditPlan,
  type PodfileEditResult
} from '../../sdk-integration/ios/podfileTextEditor';
import type { ApplePlatform } from '../../sdk-integration/ios/xcodeProjectParser';
import type { IOSLanguage } from './types';
import { readContainedFile, resolveContainedPath, writeContainedFile } from '../../sdk-integration/pathContainment';

const execFileAsync = promisify(execFile);

/*
 * The Podfile lives at the project root, so every Podfile read/write here is contained to the
 * Podfile's own folder (CWE-59): a Podfile that is a symlink escaping the project is refused by
 * these functions themselves, whichever caller passed the path.
 */
const podfileRoot = (podfilePath: string) => path.dirname(path.resolve(podfilePath));
const readPodfile = (podfilePath: string) => readContainedFile(podfileRoot(podfilePath), podfilePath);
const writePodfile = (podfilePath: string, content: string) =>
  writeContainedFile(podfileRoot(podfilePath), podfilePath, content);

type PodDependency = string | [string, ...string[]] | { name?: string };

interface PodScriptPhase {
  name?: string;
  script?: string;
  [key: string]: unknown;
}

export interface PodTargetDefinition {
  name: string;
  dependencies?: PodDependency[];
  children?: PodTargetDefinition[];
  platform?: Record<string, string>;
  uses_frameworks?: unknown;
  script_phases?: PodScriptPhase[];
  abstract?: boolean;
  [key: string]: unknown;
}

export interface PodfileJSON {
  target_definitions: PodTargetDefinition[];
  [key: string]: unknown;
}

/** Pod names that extension targets need (lightweight SDK for extensions). */
const EXTENSION_PODS = new Set(['appticsextension', 'appticsnotificationserviceextension']);

/** Target names that are not the app itself: they never get the full SDK or the script phase. */
const NON_APP_TARGET_HINTS = ['intent', 'widget', 'extension', 'uitest', 'unittest', 'tests'];
const EXTENSION_TARGET_HINTS = ['intent', 'widget', 'extension'];

/** Script phase the switcher declares for app targets (same command the SPM→CocoaPods switch always used). */
const SWITCHER_SCRIPT_PHASE = {
  name: 'Apptics pre build',
  script:
    'sh "./Pods/Apptics-SDK/scripts/run" --upload-symbols-for-configurations="Release, Appstore" ' +
    '--config-file-path="${ZA_APPTICS_PATH}" --app-group-identifier="${ZA_WIDGET_APP_GROUP_ID}"'
};

/** Split content into lines without regex (handles \\r\\n). */
function splitLines(s: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\n') {
      let end = i;
      if (end > start && s[end - 1] === '\r') end--;
      lines.push(s.slice(start, end));
      start = i + 1;
    }
  }
  if (start < s.length) {
    let end = s.length;
    if (s[end - 1] === '\r') end--;
    lines.push(s.slice(start, end));
  }
  return lines;
}

/** Names Apptics has given its CocoaPods script phase. A phase is Apptics' only by its name. */
const APPTICS_SCRIPT_PHASE_NAMES = ['Apptics pre build'];

/**
 * The statements of one line of code, split at `;` outside quotes and brackets
 * (`pod 'A'; pod 'B'` is two statements).
 */
function statementsOf(code: string): string[] {
  const out: string[] = [];
  let quote: string | null = null;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]!;
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if ('([{'.includes(ch)) {
      depth++;
    } else if (')]}'.includes(ch)) {
      depth = Math.max(0, depth - 1);
    } else if (ch === ';' && depth === 0) {
      out.push(code.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(code.slice(start).trim());
  return out.filter((statement) => statement.length > 0);
}

/** Open brackets minus closed ones in a line of code, outside quotes. */
function bracketDelta(code: string): number {
  let quote: string | null = null;
  let delta = 0;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]!;
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if ('([{'.includes(ch)) {
      delta++;
    } else if (')]}'.includes(ch)) {
      delta--;
    }
  }
  return delta;
}

/** True for the code of a script_phase statement named as Apptics names its phase. */
function isAppticsScriptPhaseCode(code: string): boolean {
  if (!/^script_phase\b/.test(code)) return false;
  // Each character of the literal has exactly one way to match (an escape, or any other non-quote,
  // non-backslash character), so a run of backslashes cannot backtrack exponentially (CWE-1333).
  const name = /:name\s*=>\s*(['"])((?:\\.|(?!\1)[^\\])*)\1|\bname:\s*(['"])((?:\\.|(?!\3)[^\\])*)\3/.exec(code);
  const value = name ? (name[2] ?? name[4] ?? '') : '';
  return APPTICS_SCRIPT_PHASE_NAMES.includes(value);
}

/** True for a statement that declares an Apptics pod or the Apptics script phase. */
function isAppticsStatement(statement: string): boolean {
  const podName = podfilePodNameOf(statement);
  return (podName !== undefined && isAppticsPodName(podName)) || isAppticsScriptPhaseCode(statement);
}

/**
 * Index after the last line of the declaration starting at `i`: continuation lines (a trailing
 * `,` `(` `[` `{` or `=>`) and every line until the brackets it opened are closed again, so a
 * multi-line `:configurations => [ ... ]` is taken whole and no lone `]` is left behind. A
 * comment-only or blank line inside the declaration (`pod 'X',` / `# pinned` / `:git => ...`)
 * does not end it: whether it continues is decided by the last line that has code.
 */
function declarationEnd(codes: readonly string[], i: number): number {
  let last = i;
  let depth = bracketDelta(codes[i] ?? '');
  for (let next = i + 1; next < codes.length && (depth > 0 || podfileLineContinues(codes[last]!)); next++) {
    const code = codes[next]!;
    if (code === '') continue; // comment-only, blank, =begin/=end or heredoc line
    last = next;
    depth += bracketDelta(code);
  }
  return last + 1;
}

/**
 * Remove duplicate Apptics script phases (keep the first) among the direct statements of every
 * target block. Nested target blocks are their own scope and are handled separately.
 */
function dedupeAppticsScriptPhasesInAllTargets(lines: string[]): void {
  let codes = podfileCodeLines(lines);
  for (let t = 0; t < codes.length; t++) {
    if (podfileTargetNameOf(codes[t]!) === undefined) continue;
    const end = podfileBlockEnd(codes, t);
    const duplicates: Array<[number, number]> = [];
    let seen = false;
    for (let i = t + 1; i < end; i++) {
      const code = codes[i]!;
      if (podfileTargetNameOf(code) !== undefined) {
        i = podfileBlockEnd(codes, i);
        continue;
      }
      if (!isAppticsScriptPhaseCode(code)) continue;
      const stop = declarationEnd(codes, i);
      if (seen) duplicates.push([i, stop]);
      seen = true;
      i = stop - 1;
    }
    for (const [from, to] of duplicates.reverse()) lines.splice(from, to - from);
    if (duplicates.length > 0) codes = podfileCodeLines(lines);
  }
}

/**
 * Remove duplicate Apptics script phases in a Podfile (keep first per target).
 * Useful for recovering from invalid Podfile errors before pod install.
 */
export async function dedupeAppticsScriptPhasesInPodfile(podfilePath: string): Promise<void> {
  const resolved = path.resolve(podfilePath);
  if (!(await fileExists(resolved))) {
    return;
  }
  const content = await readPodfile(resolved);
  const lines = splitLines(content);
  dedupeAppticsScriptPhasesInAllTargets(lines);
  const cleaned = lines.join('\n');
  if (cleaned !== content) {
    await writePodfile(resolved, cleaned);
  }
}

/**
 * Add Apptics pods to the Podfile. If podNamesToAdd is provided (e.g. from SPM→CocoaPods switch),
 * adds all of those pods (main + optional); otherwise adds only the main SDK pod.
 *
 * An existing Podfile is edited in place by the same insert-only editor the integration uses
 * (editExistingPodfile): sources, version pins, `:git`/`:path` pods, hooks and comments survive.
 * It is never regenerated from `pod ipc podfile-json`, which keeps only target definitions and
 * would drop a private spec source and pins, letting a same-named public pod be installed in
 * place of a private one (dependency confusion). Only a missing Podfile is generated.
 */
export async function addAppticsPodToPodfile(
  podfilePath: string,
  targetNames: string[],
  language: IOSLanguage,
  podNamesToAdd?: string[]
): Promise<void> {
  const sdkPod = language === 'swift' ? 'Apptics-Swift' : 'Apptics-SDK';
  const podsToAdd = (podNamesToAdd?.length ?? 0) > 0 ? podNamesToAdd! : [sdkPod];
  // Injection guard (CWE-94): pod names are spliced into Podfile Ruby source.
  assertValidPodNames(podsToAdd, 'pod names');
  const resolved = path.resolve(podfilePath);
  const projectDir = path.dirname(resolved);
  const exists = await fileExists(resolved);
  // Read first: the containment check on the Podfile runs before anything else touches the project.
  const original = exists ? await readPodfile(resolved) : undefined;

  const buildSettings = await getBuildSettings(projectDir);
  const platform = buildSettings.platform;
  const deploymentVersion = buildSettings.deploymentTarget ?? getMinDeploymentTarget(platform);

  if (original !== undefined) {
    const appTargets = targetNames.filter((t) => !NON_APP_TARGET_HINTS.some((hint) => t.toLowerCase().includes(hint)));
    const extensionTargets = targetNames.filter(
      (t) => !appTargets.includes(t) && EXTENSION_TARGET_HINTS.some((hint) => t.toLowerCase().includes(hint))
    );
    const appPods = podsToAdd.filter((p) => p.toLowerCase() !== 'appticsextension');
    const extensionPods = podsToAdd.filter((p) => EXTENSION_PODS.has(p.toLowerCase()));
    const plan: PodfileEditPlan = {
      platform: platform === 'macos' ? 'osx' : 'ios',
      globalPlatformVersion: deploymentVersion,
      targets: [
        ...(appTargets.length > 0 ? appTargets : targetNames.slice(0, 1)).map((name) => ({
          name,
          pods: appPods.length > 0 ? appPods : [sdkPod],
          scriptPhase: SWITCHER_SCRIPT_PHASE
        })),
        ...(extensionPods.length > 0 ? extensionTargets.map((name) => ({ name, pods: extensionPods })) : [])
      ]
    };
    // Duplicate Apptics script phases keep CocoaPods from evaluating the Podfile, so they are
    // dropped first; the edit is then checked by CocoaPods and undone if the result is wrong.
    const edit = await editExistingPodfileVerified(resolved, plan, (text) => {
      const lines = splitLines(text);
      dedupeAppticsScriptPhasesInAllTargets(lines);
      const deduped = lines.join('\n') + (text.endsWith('\n') ? '\n' : '');
      return deduped === text.split('\r\n').join('\n') && text.includes('\r\n') ? text : deduped;
    });
    for (const warning of edit.warnings) console.error(`Warning: ${warning}`);
    return;
  }

  const podfileJson = createBasePodfile(targetNames, podsToAdd[0] ?? sdkPod, platform, deploymentVersion);
  const targetsToUpdate = new Set(targetNames);
  applyToTargets(podfileJson.target_definitions, (target) => {
    if (!targetsToUpdate.has(target.name)) {
      return;
    }
    for (const podName of podsToAdd) {
      ensureDependency(target, podName);
    }
  });

  await writePodfileJSON(resolved, projectDir, podfileJson, platform, deploymentVersion);
}

/**
 * Returns Apptics-related pod names per target from the Podfile.
 * Used when switching to SPM to add the correct SPM products per target
 * (e.g. extension targets get AppticsExtension, main app gets full suite).
 */
export async function getAppticsPodNamesByTargetFromPodfile(podfilePath: string): Promise<Record<string, string[]>> {
  const resolved = path.resolve(podfilePath);
  if (!(await fileExists(resolved))) {
    return {};
  }
  const evaluation = await evaluatePodfile(resolved);
  return evaluation.ok ? appticsPodNamesByTarget(evaluation.json) : {};
}

/**
 * Returns Apptics-related pod names currently in the Podfile (main + optional), declared in any
 * target, abstract target or at the top level. Used when switching to SPM to add the same modules
 * via SPM products. Throws when CocoaPods cannot evaluate the Podfile.
 */
export async function getAppticsPodNamesFromPodfile(podfilePath: string): Promise<string[]> {
  const resolved = path.resolve(podfilePath);
  const projectDir = path.dirname(resolved);
  if (!(await fileExists(resolved))) {
    return [];
  }
  return appticsPodNamesIn(await readPodfileJSON(resolved, projectDir));
}

/**
 * Remove Apptics pods and script phases from the Podfile by deleting their declarations in place,
 * which keeps everything else (sources, post_install, def blocks, abstract targets, variables).
 * A pod is Apptics' only by its exact published name (isAppticsPodName), never because "Apptics"
 * appears on the line or starts the name, so `pod 'AppticsBridgeKit'` or a :git URL mentioning
 * Apptics is kept. A declaration continued over several lines is removed whole (a leftover
 * `:git => ...` line would break the Podfile), and text inside a =begin/=end comment or heredoc
 * is never treated as a declaration.
 */
export async function removeAppticsPodFromPodfile(podfilePath: string): Promise<string[]> {
  const resolved = path.resolve(podfilePath);
  if (!(await fileExists(resolved))) {
    return [];
  }

  const content = await readPodfile(resolved);
  const lines = splitLines(content);
  const codes = podfileCodeLines(lines);
  const result: string[] = [];
  const warnings: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const code = codes[i]!;
    const statements = statementsOf(code);
    const apptics = statements.map(isAppticsStatement);
    if (!apptics.includes(true)) {
      if (/^script_phase\b/.test(code) && code.includes('Apptics-SDK/scripts/run')) {
        // The developer's own phase (another name) that also calls Apptics' script: kept, since it
        // may do other work too, but it will fail once the pod is gone.
        warnings.push(`A script phase not named by Apptics calls Pods/Apptics-SDK/scripts/run (line ${i + 1}); it was kept. Remove that call, since the Apptics pod is no longer installed.`);
      }
      result.push(lines[i]!);
      continue;
    }
    const end = declarationEnd(codes, i);
    if (apptics.every(Boolean)) {
      i = end - 1;
      continue;
    }
    // Other statements share the line (`pod 'Apptics-Swift'; pod 'Alamofire'`): keep them and drop
    // only the Apptics ones. Continuation lines belong to the last statement on the line.
    const line = lines[i]!;
    const codeStart = line.indexOf(code);
    const kept = statements.filter((_, index) => !apptics[index]);
    result.push(line.slice(0, codeStart) + kept.join('; ') + line.slice(codeStart + code.length));
    if (apptics[apptics.length - 1]) {
      i = end - 1;
    }
  }

  for (const warning of warnings) console.error(`Warning: ${warning}`);
  await writePodfile(resolved, result.join('\n') + (content.endsWith('\n') ? '\n' : ''));
  return warnings;
}

/**
 * Names of every pod the Podfile declares in any target, as CocoaPods itself evaluates it (so
 * `pod('X')`, `%w[A B].each { |p| pod p }` and pods from `def` blocks all count). Undefined when
 * the Podfile cannot be evaluated.
 */
export async function getAllPodNamesFromPodfile(podfilePath: string): Promise<string[] | undefined> {
  const evaluation = await evaluatePodfile(podfilePath);
  return evaluation.ok ? podNamesIn(evaluation.json) : undefined;
}

export async function readPodfileJSON(podfilePath: string, cwd: string): Promise<PodfileJSON> {
  // CocoaPods evaluates the Podfile as Ruby: never point it at a file outside the project.
  const safePodfile = await resolveContainedPath(podfileRoot(podfilePath), podfilePath);
  const { stdout } = await execFileAsync('pod', ['ipc', 'podfile-json', safePodfile], {
    cwd,
    env: toolEnvironment(),
    maxBuffer: 5 * 1024 * 1024
  });
  return JSON.parse(stdout) as PodfileJSON;
}

export type PodfileEvaluation = { ok: true; json: PodfileJSON } | { ok: false; error: string };

/**
 * The Podfile as CocoaPods evaluates it (`pod ipc podfile-json`, the same evaluation `pod install`
 * starts with), or CocoaPods' own error when it cannot be evaluated.
 */
export async function evaluatePodfile(podfilePath: string): Promise<PodfileEvaluation> {
  const resolved = path.resolve(podfilePath);
  try {
    return { ok: true, json: await readPodfileJSON(resolved, path.dirname(resolved)) };
  } catch (error) {
    return { ok: false, error: podErrorSummary(error) };
  }
}

/** The `[!] ...` line CocoaPods prints for a failure (and the Podfile line it points at), without colour codes. */
export function podErrorSummary(error: unknown): string {
  const err = error as { stderr?: unknown; stdout?: unknown; message?: unknown } | undefined;
  const text = [err?.stderr, err?.stdout, err?.message].map((part) => (typeof part === 'string' ? part : '')).join('\n')
    .replace(/\u001b\[[0-9;]*m/g, '');
  const lines = text.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
  const headline = lines.find((line) => line.startsWith('[!]')) ?? lines.find((line) => !line.startsWith('Command failed')) ?? lines[0] ?? 'unknown error';
  const location = lines.find((line) => line.startsWith('#  from ') && line.includes('Podfile'));
  return (location ? `${headline} (${location.slice(3)})` : headline).slice(0, 400);
}

/** Every target definition in the evaluated Podfile, depth first, with the pods it links. */
function visitTargetDefinitions(
  json: PodfileJSON,
  fn: (def: PodTargetDefinition, linkedPods: string[]) => void
): void {
  const visit = (def: PodTargetDefinition, inherited: string[]) => {
    const own = (def.dependencies ?? []).map(dependencyName).filter((name): name is string => !!name);
    // `inherit! :search_paths` / `inherit! :none`: the parent's pods are not linked into this target.
    const linked = [...(def.inheritance === 'search_paths' || def.inheritance === 'none' ? [] : inherited), ...own];
    fn(def, linked);
    for (const child of def.children ?? []) visit(child, linked);
  };
  for (const def of json.target_definitions ?? []) visit(def, []);
}

/** True for the implicit root (`Pods`) and `abstract_target` definitions: they are not Xcode targets. */
function isAbstractDefinition(def: PodTargetDefinition, depth0: boolean): boolean {
  return def.abstract === true || (depth0 && def.name === 'Pods');
}

/**
 * Apptics pods per Xcode target as CocoaPods evaluates the Podfile: pods the target declares or
 * inherits from an enclosing (abstract) target or the top level. Abstract targets are not listed,
 * and a target with `inherit! :search_paths` does not inherit its parent's pods.
 */
export function appticsPodNamesByTarget(json: PodfileJSON): Record<string, string[]> {
  const roots = new Set(json.target_definitions ?? []);
  const result: Record<string, string[]> = {};
  visitTargetDefinitions(json, (def, linked) => {
    if (isAbstractDefinition(def, roots.has(def))) return;
    const apptics = [...new Set(linked.filter((name) => isAppticsPodName(name)))];
    if (apptics.length > 0) result[def.name] = [...new Set([...(result[def.name] ?? []), ...apptics])];
  });
  return result;
}

/** Every Apptics pod the evaluated Podfile declares anywhere (any target, abstract target or the top level). */
export function appticsPodNamesIn(json: PodfileJSON): string[] {
  return podNamesIn(json).filter((name) => isAppticsPodName(name));
}

/** Every pod the evaluated Podfile declares anywhere. */
export function podNamesIn(json: PodfileJSON): string[] {
  const names = new Set<string>();
  visitTargetDefinitions(json, (def) => {
    for (const dep of def.dependencies ?? []) {
      const name = dependencyName(dep);
      if (name) names.add(name);
    }
  });
  return Array.from(names);
}

/** Scripts of the Apptics script phases (named for Apptics, or running Apptics' script) in any target. */
export function appticsScriptPhaseScripts(json: PodfileJSON): string[] {
  const scripts: string[] = [];
  visitTargetDefinitions(json, (def) => {
    for (const phase of def.script_phases ?? []) {
      const name = String(phase.name ?? '');
      const script = String(phase.script ?? '');
      if (APPTICS_SCRIPT_PHASE_NAMES.includes(name) || script.includes('Apptics-SDK/scripts/run')) scripts.push(script);
    }
  });
  return scripts;
}

/** The Xcode targets an evaluated Podfile declares (name -> pods, script phases), and how often each is declared. */
export function declaredPodfileTargets(json: PodfileJSON): {
  targets: Map<string, DeclaredPodfileTarget>;
  counts: Map<string, number>;
} {
  const roots = new Set(json.target_definitions ?? []);
  const targets = new Map<string, DeclaredPodfileTarget>();
  const counts = new Map<string, number>();
  visitTargetDefinitions(json, (def, linked) => {
    if (isAbstractDefinition(def, roots.has(def))) return;
    counts.set(def.name, (counts.get(def.name) ?? 0) + 1);
    const previous = targets.get(def.name);
    targets.set(def.name, {
      pods: [...new Set([...(previous?.pods ?? []), ...linked])],
      scriptPhases: [
        ...(previous?.scriptPhases ?? []),
        ...(def.script_phases ?? []).map((phase) => ({ name: String(phase.name ?? ''), script: String(phase.script ?? '') }))
      ],
      hasOwnPlatform: (previous?.hasOwnPlatform ?? false) || Object.keys(def.platform ?? {}).length > 0
    });
  });
  return { targets, counts };
}

/**
 * Edit an existing Podfile in place (editExistingPodfile, insert-only) and prove the result with
 * CocoaPods' own evaluation:
 *   - before: the Podfile must evaluate; the evaluation, not the line scanner, says which targets
 *     exist and what they already declare (a target declared in a loop is never declared twice);
 *   - after: the Podfile must still evaluate, no planned target may be declared more often than
 *     before, every planned target must link its pods, and each must have exactly one Apptics
 *     script phase when one was planned.
 * On any failure the Podfile is put back exactly as it was and the error says why. `prepare` may
 * repair the text first (e.g. drop duplicate Apptics script phases that keep it from evaluating).
 */
export async function editExistingPodfileVerified(
  podfilePath: string,
  plan: PodfileEditPlan,
  prepare?: (text: string) => string
): Promise<PodfileEditResult> {
  const resolved = path.resolve(podfilePath);
  const original = await readPodfile(resolved);
  const base = prepare ? prepare(original) : original;
  let written = false;
  const restore = async () => {
    if (written) await writePodfile(resolved, original);
  };
  try {
    if (base !== original) {
      await writePodfile(resolved, base);
      written = true;
    }
    const before = await evaluatePodfile(resolved);
    if (!before.ok) {
      throw new Error(
        `CocoaPods cannot evaluate the existing Podfile, so Apptics was not added to it: ${before.error}. ` +
        'Fix the Podfile (`pod install` shows the same error), then run again. The Podfile was not changed.'
      );
    }
    const declaredBefore = declaredPodfileTargets(before.json);
    const edit = editExistingPodfile(base, { ...plan, declaredTargets: declaredBefore.targets });
    if (edit.content === original) return edit;
    await writePodfile(resolved, edit.content);
    written = true;

    const after = await evaluatePodfile(resolved);
    const problem = after.ok ? podfileEditProblem(plan, declaredBefore.counts, declaredPodfileTargets(after.json)) : after.error;
    if (problem) {
      throw new Error(
        `Adding Apptics to the Podfile was undone because the result failed CocoaPods' check: ${problem}. ` +
        'The Podfile is back as it was. Add the Apptics pods and script phase to it yourself, then run again.'
      );
    }
    return edit;
  } catch (error) {
    await restore();
    throw error;
  }
}

/** Why an edited Podfile is not what the plan asked for (undefined when it is). */
function podfileEditProblem(
  plan: PodfileEditPlan,
  countsBefore: ReadonlyMap<string, number>,
  after: { targets: Map<string, DeclaredPodfileTarget>; counts: Map<string, number> }
): string | undefined {
  for (const target of plan.targets) {
    const count = after.counts.get(target.name) ?? 0;
    if (count > Math.max(1, countsBefore.get(target.name) ?? 0)) {
      return `target '${target.name}' is declared ${count} times`;
    }
    const declared = after.targets.get(target.name);
    if (!declared) return `target '${target.name}' is not declared`;
    const linked = new Set(declared.pods.map((pod) => pod.toLowerCase()));
    const missing = target.pods.filter((pod) => !linked.has(pod.toLowerCase()));
    if (missing.length > 0) return `target '${target.name}' does not get ${missing.join(', ')}`;
    if (target.scriptPhase) {
      const named = declared.scriptPhases.filter((phase) => APPTICS_SCRIPT_PHASE_NAMES.includes(phase.name)).length;
      const any = declared.scriptPhases.some((phase) => /apptics/i.test(phase.name) || /apptics/i.test(phase.script));
      if (named > 1) return `target '${target.name}' has ${named} Apptics script phases`;
      if (!any) return `target '${target.name}' has no Apptics script phase`;
    }
  }
  return undefined;
}

async function writePodfileJSON(
  podfilePath: string,
  cwd: string,
  podfile: PodfileJSON,
  platform: ApplePlatform,
  deploymentVersion: string
): Promise<void> {
  // CocoaPods 1.16.x does not support `pod ipc podfile-from-json`, so render manually.
  const platformKey = platform === 'macos' ? 'osx' : 'ios';
  const version =
    podfile.target_definitions[0]?.children?.[0]?.platform?.[platformKey] ||
    podfile.target_definitions[0]?.platform?.[platformKey] ||
    deploymentVersion;
  const content = renderPodfile(podfile, platform, version);
  await writePodfile(podfilePath, content);
}

function ensureDependency(target: PodTargetDefinition, podName: string): void {
  const deps = target.dependencies ?? [];
  const has = deps.some((dep) => dependencyName(dep)?.toLowerCase() === podName.toLowerCase());
  if (!has) {
    deps.push(podName);
  }
  target.dependencies = deps;
}

function dependencyName(dep: PodDependency): string | undefined {
  if (typeof dep === 'string') {
    return dep;
  }
  if (Array.isArray(dep) && dep.length > 0) {
    const first = dep[0];
    return typeof first === 'string' ? first : undefined;
  }
  if (dep && typeof dep === 'object' && 'name' in dep && dep.name) {
    return String(dep.name);
  }
  // CocoaPods ipc podfile-json outputs deps as { "PodName": [version, ...opts] }
  if (dep && typeof dep === 'object' && !Array.isArray(dep)) {
    const keys = Object.keys(dep as Record<string, unknown>).filter((k) => !k.endsWith('_comment'));
    if (keys.length === 1) return keys[0];
  }
  return undefined;
}

/**
 * Render a Podfile from its JSON form. The Podfile is Ruby source that CocoaPods evaluates,
 * so every embedded value goes through `rubyStringLiteral` (see injectionGuards.ts).
 * @internal Exported for scripts/test-podfile-injection.mjs.
 */
export function renderPodfile(podfile: PodfileJSON, platform: ApplePlatform, deploymentVersion: string): string {
  const podPlatform = platform === 'macos' ? ':osx' : ':ios';
  const platformKey = platform === 'macos' ? 'osx' : 'ios';
  const lines: string[] = [];
  lines.push(`source 'https://github.com/CocoaPods/Specs.git'`);
  lines.push('');
  lines.push(`platform ${podPlatform}, ${rubyStringLiteral(deploymentVersion)}`);
  lines.push('');

  const renderTarget = (def: PodTargetDefinition, indent: string) => {
    lines.push(`${indent}target ${rubyStringLiteral(def.name)} do`);
    const inner = `${indent}  `;
    if (def.uses_frameworks) {
      lines.push(`${inner}use_frameworks!`);
    }
    const defVersion = def.platform?.[platformKey];
    if (defVersion) {
      lines.push(`${inner}platform ${podPlatform}, ${rubyStringLiteral(defVersion)}`);
    }
    for (const dep of def.dependencies ?? []) {
      const name = dependencyName(dep);
      if (name) {
        lines.push(`${inner}pod ${rubyStringLiteral(name)}`);
      }
    }
    for (const phase of def.script_phases ?? []) {
      const name = String(phase.name ?? '');
      const script = String(phase.script ?? '');
      lines.push(
        `${inner}script_phase :name => ${rubyStringLiteral(name)}, :script => ${rubyStringLiteral(script)}, :execution_position => :before_compile`
      );
}
    for (const child of def.children ?? []) {
      lines.push('');
      renderTarget(child, inner);
    }
    lines.push(`${indent}end`);
  };

  for (const def of podfile.target_definitions ?? []) {
    renderTarget(def, '');
    lines.push('');
    }
  lines.push(...APPTICS_POST_INSTALL_HOOK_LINES);

  return lines.join('\n').trim() + '\n';
    }
    
function applyToTargets(defs: PodTargetDefinition[], fn: (target: PodTargetDefinition) => void): void {
  defs.forEach((def) => {
    fn(def);
    if (def.children && def.children.length > 0) {
      applyToTargets(def.children, fn);
    }
  });
  }
  
function createBasePodfile(
  targetNames: string[],
  podName: string,
  platform: ApplePlatform,
  deploymentVersion: string
): PodfileJSON {
  const platformKey = platform === 'macos' ? 'osx' : 'ios';
  const defs = targetNames.map<PodTargetDefinition>((name) => ({
    name,
    platform: { [platformKey]: deploymentVersion },
    uses_frameworks: true,
    dependencies: [podName]
  }));

  return {
    target_definitions: defs
  };
}

