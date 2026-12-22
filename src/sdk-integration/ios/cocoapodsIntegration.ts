/**
 * CocoaPods integration for Apptics iOS SDK.
 * Apptics Core (Apptics-Swift / Apptics-SDK) is mandatory for optional modules.
 * When adding optional modules (e.g. feedbackKit), we add core + optional pods explicitly.
 * Optional pods may declare core as a dependency (to be tested); if so, we could later
 * add only optional pods when user requested optional modules.
 */

import { exec } from 'child_process';
import { promisify } from 'util';
import { toolEnvironment, podEnvironment } from '../toolEnvironment';
import * as fs from 'fs/promises';
import * as path from 'path';
import { fileExists } from './utils';
import { assertBuildToolPathsContained, resolveContainedPath, writeContainedFile } from '../pathContainment';
import { assertSafeBuildPhaseArgs, assertValidPodNames, rubyStringLiteral } from '../injectionGuards';
import { APPTICS_POST_INSTALL_HOOK_LINES } from './podfilePostInstall';
import { getMinDeploymentTarget, isVersionAtLeast, normalizeTargets } from './pbxprojUtils';
import { getBuildSettings } from './xcodeProjectParser';
import type { ApplePlatform } from './xcodeProjectParser';

/** AppticsNotificationServiceExtension pod requires platform :ios, '15.0' minimum. */
const NSE_MIN_IOS = '15.0';
import { isFileSystemSyncedProject } from './xcodeProjectParser';
import { type PodfileEditPlan } from './podfileTextEditor';
import { editExistingPodfileVerified } from '../../dependency-switcher/ios/podfileEditor';
import { getOptionalModules, SKIP_OPTIONAL_PODS_COCOAPODS } from './appticsOptionalModules';

const execAsync = promisify(exec);

export async function createOrUpdatePodfile(params: {
  projectPath: string;
  targetName?: string;
  targetNames?: string[];
  language: 'swift' | 'objc';
  uploadSymbolsConfigurations?: string;
  configFilePath?: string;
  appGroupIdentifier?: string;
  uploadFrameworks?: string;
  /** Optional module ids (e.g. remoteConfig, feedbackKit). Adds corresponding pods per target. */
  optionalModuleIds?: string[];
  /** Target names that are Notification Service Extension targets; they get only AppticsNotificationServiceExtension, no core pod. */
  notificationServiceExtensionTargetNames?: string[];
  /** Extra CocoaPods pod names to add to every main app target (e.g. missing or private pods). */
  additionalPodNames?: string[];
}) {
  const {
    projectPath,
    targetName,
    targetNames,
    language,
    uploadSymbolsConfigurations = 'Release, Appstore',
    configFilePath,
    appGroupIdentifier,
    uploadFrameworks,
    optionalModuleIds,
    notificationServiceExtensionTargetNames: nseTargetNamesParam = [],
    additionalPodNames = []
  } = params;

  // Injection guards (CWE-94 / CWE-78): refuse hostile values before touching the project.
  assertValidPodNames(additionalPodNames, 'additionalCocoaPods');
  assertSafeBuildPhaseArgs({
    'config.uploadSymbolsConfigurations': uploadSymbolsConfigurations,
    'config.configFilePath': configFilePath,
    'config.appGroupIdentifier': appGroupIdentifier,
    'config.uploadFrameworks': uploadFrameworks
  });

  const targets = await normalizeTargets(projectPath, targetName, targetNames);

  if (targets.length === 0) {
    throw new Error('No target names provided for Podfile generation.');
  }

  const nseSet = new Set<string>(nseTargetNamesParam);
  const mainTargetsSet = new Set<string>(targets.filter((t) => !nseSet.has(t)));
  const nseTargetsSet = new Set<string>(targets.filter((t) => nseSet.has(t)));
  const targetsSet = new Set<string>(targets);

  // Containment guard: never read/write a Podfile that is a symlink escaping the project (CWE-59).
  const podfilePath = await resolveContainedPath(projectPath, 'Podfile');
  const sdkPod = language === 'swift' ? 'Apptics-Swift' : 'Apptics-SDK';

  const usesFsSync = await isFileSystemSyncedProject(projectPath);
  let scriptCmd: string;
  if (usesFsSync) {
    // Avoid calling bundled script to prevent sandbox issues on fs-synced/Xcode15 projects.
    scriptCmd = 'echo "Apptics pre build skipped for filesystem-synced project"';
  } else {
    scriptCmd = `sh "./Pods/Apptics-SDK/scripts/run" --upload-symbols-for-configurations="${uploadSymbolsConfigurations}"`;
    if (configFilePath) {
      scriptCmd += ` --config-file-path="${configFilePath}"`;
    }
    if (appGroupIdentifier) {
      scriptCmd += ` --app-group-identifier="${appGroupIdentifier}"`;
    }
    if (uploadFrameworks) {
      scriptCmd += ` --upload-symbols-for-frameworks="${uploadFrameworks}"`;
    }
  }

  const buildSettings = await getBuildSettings(projectPath);
  const platform = buildSettings.platform;
  const deploymentVersion = buildSettings.deploymentTarget ?? getMinDeploymentTarget(platform);
  const podPlatformVersions = await resolvePodPlatformVersions(projectPath, [...mainTargetsSet], [...nseTargetsSet], platform);

  // Pods beyond the core SDK pod: extra pods, optional modules, and the NSE pod (main targets get it too).
  const allMainPodNames: string[] = [...(additionalPodNames ?? [])];
  const nsePodName = 'AppticsNotificationServiceExtension';
  let wantsNse = false;
  if (optionalModuleIds && optionalModuleIds.length > 0) {
    const skipSet = new Set(SKIP_OPTIONAL_PODS_COCOAPODS);
    const mainModuleIds = optionalModuleIds.filter((id) => id !== 'notificationServiceExtension' && !skipSet.has(id));
    const optionalPodNames = getOptionalModules(mainModuleIds)
      .map((m) => (language === 'swift' ? m.cocoapods.swift : m.cocoapods.objc))
      .filter((name): name is string => Boolean(name?.trim()));
    allMainPodNames.push(...optionalPodNames);
    wantsNse = optionalModuleIds.includes('notificationServiceExtension') && !skipSet.has('notificationServiceExtension');
    if (wantsNse) {
      allMainPodNames.push(nsePodName);
    }
  }

  if (await fileExists(podfilePath)) {
    // The Podfile is the user's Ruby: edit it in place (insert-only) so pins, hooks and sources survive.
    // Read through the containment helpers (CWE-59) inside editExistingPodfileVerified.
    const minimum = getMinDeploymentTarget(platform);
    const nseVersion = (name: string) => atLeast(podPlatformVersions.get(name) ?? NSE_MIN_IOS, NSE_MIN_IOS);
    const firstMain = [...mainTargetsSet][0];
    const plan: PodfileEditPlan = {
      platform: platform === 'macos' ? 'osx' : 'ios',
      globalPlatformVersion: (firstMain && podPlatformVersions.get(firstMain)) || atLeast(deploymentVersion, minimum),
      targets: [
        ...[...mainTargetsSet].map((name) => ({
          name,
          pods: [sdkPod, ...allMainPodNames],
          scriptPhase: { name: 'Apptics pre build', script: scriptCmd }
        })),
        ...(wantsNse
          ? [...nseTargetsSet].map((name) => ({
              name,
              pods: [nsePodName],
              minimumBlockPlatformVersion: nseVersion(name)
            }))
          : [])
      ]
    };
    // Which targets exist and what they already declare is decided by CocoaPods' own evaluation;
    // the edited Podfile must evaluate again (no target declared twice, no duplicate Apptics script
    // phase) or it is put back as it was and the integration stops with the reason.
    const edit = await editExistingPodfileVerified(podfilePath, plan);
    return {
      success: true,
      podfilePath,
      message: edit.changes.length > 0
        ? `Existing Podfile updated in place (existing content kept): ${edit.changes.join('; ')}`
        : 'Existing Podfile already declares Apptics (no changes)',
      changes: edit.changes,
      warnings: edit.warnings
    };
  }

  const podfileJson = createBasePodfileJSON();
  ensureTargets(podfileJson, mainTargetsSet, sdkPod, scriptCmd, platform, podPlatformVersions);
  // NSE is iOS-only; for macOS projects, nseTargetsSet is typically empty
  ensureTargetDefinitionsExist(podfileJson, nseTargetsSet, 'ios', podPlatformVersions, NSE_MIN_IOS);
  (podfileJson.target_definitions ?? [])
    .filter((d) => d.name !== 'Pods' && targetsSet.has(d.name))
    .forEach((def) => {
      if (mainTargetsSet.has(def.name)) {
        allMainPodNames.forEach((podName) => ensureDependency(def, podName));
      }
      if (nseTargetsSet.has(def.name) && wantsNse) {
        ensureDependency(def, nsePodName);
      }
    });

  await writePodfileJSON(podfilePath, projectPath, podfileJson, platform, deploymentVersion);

  return {
    success: true,
    podfilePath,
    message: 'Podfile created',
    changes: [] as string[],
    warnings: [] as string[]
  };
}

export async function runPodInstall(params: {
  projectPath: string;
  verbose?: boolean;
}) {
  const { projectPath, verbose = false } = params;

  try {
    const cmd = verbose ? 'pod install --repo-update --verbose' : 'pod install --repo-update';
    const env = podEnvironment();
    // pod install writes Podfile.lock, Pods/ and the workspace itself, following symlinks (CWE-59).
    await assertBuildToolPathsContained(projectPath);
    const { stdout } = await execAsync(cmd, { cwd: projectPath, env });

    const installedPods = stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('Installing '))
      .map((line) => {
        const withoutPrefix = line.slice('Installing '.length);
        const idx = withoutPrefix.indexOf(' (');
        return idx >= 0 ? withoutPrefix.slice(0, idx) : withoutPrefix;
      });

    return {
      success: true,
      output: stdout,
      installedPods,
      message: 'Pods installed successfully'
    };
  } catch (error: any) {
    throw new Error(`Pod install failed: ${error.message}`);
  }
}

type PodDependency = string | [string, ...string[]] | { name?: string };

interface PodScriptPhase {
  name?: string;
  script?: string;
  [key: string]: unknown;
}

interface PodTargetDefinition {
  name: string;
  dependencies?: PodDependency[];
  children?: PodTargetDefinition[];
  platform?: Record<string, string>;
  uses_frameworks?: unknown;
  script_phases?: PodScriptPhase[];
  abstract?: boolean;
  [key: string]: unknown;
}

interface PodfileJSON {
  target_definitions: PodTargetDefinition[];
  [key: string]: unknown;
}

/**
 * Render a Podfile from its JSON form. The Podfile is Ruby source that CocoaPods evaluates,
 * so every embedded value goes through `rubyStringLiteral` (see injectionGuards.ts).
 * @internal Exported for scripts/test-podfile-injection.mjs.
 */
export function renderPodfile(podfile: PodfileJSON, platform: ApplePlatform, deploymentVersion: string): string {
  const podPlatform = platform === 'macos' ? ':osx' : ':ios';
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
    const defPlatform = platform === 'macos' ? def.platform?.osx : def.platform?.ios;
    if (defPlatform) {
      lines.push(`${inner}platform ${podPlatform}, ${rubyStringLiteral(defPlatform)}`);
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

function createBasePodfileJSON(): PodfileJSON {
  return {
    target_definitions: []
  };
}

/**
 * Podfile platform version per target, from the project's deployment targets (never below the
 * Apptics minimum) instead of a fixed floor newer Xcode rejects (iOS 13.0 vs Xcode 27.2's 15.0).
 *
 * All main targets share ONE version, the lowest of their deployment targets: CocoaPods builds a
 * shared pod once per distinct platform version (AppticsAnalytics-iOS17.0, -iOS26.0, ...), and those
 * copies all write the same XCFramework, failing the build with "Multiple commands produce".
 * NSE targets keep their own version (raised to the NSE minimum by the caller).
 */
async function resolvePodPlatformVersions(
  projectPath: string,
  mainTargets: string[],
  nseTargets: string[],
  platform: ApplePlatform
): Promise<Map<string, string>> {
  const minimum = getMinDeploymentTarget(platform);
  const own = async (targetName: string) => {
    const settings = await getBuildSettings(projectPath, targetName).catch(() => undefined);
    const deploymentTarget = platform === 'macos' ? settings?.macosDeploymentTarget : settings?.iosDeploymentTarget;
    return atLeast(deploymentTarget ?? minimum, minimum);
  };
  const versions = new Map<string, string>();
  const mainVersions = await Promise.all(mainTargets.map(own));
  const shared = mainVersions.reduce((low, v) => (isVersionAtLeast(v, low) ? low : v), mainVersions[0] ?? minimum);
  mainTargets.forEach((name) => versions.set(name, shared));
  for (const name of nseTargets) {
    versions.set(name, await own(name));
  }
  return versions;
}

function atLeast(version: string, minimum: string): string {
  return isVersionAtLeast(version, minimum) ? version : minimum;
}

function ensureTargets(
  podfile: PodfileJSON,
  targets: Set<string>,
  podName: string,
  script: string,
  platform: ApplePlatform,
  platformVersions: Map<string, string>
): void {
  flattenTargetDefinitions(podfile);
  const defs = podfile.target_definitions!;
  targets.forEach((targetName) => {
    const version = platformVersions.get(targetName) ?? getMinDeploymentTarget(platform);
    const def = ensureTargetDefinition(defs, targetName, platform, version);
    ensureDependency(def, podName);
    ensureScriptPhase(def, script);
  });
}

/**
 * Ensures target definitions exist for NSE (or other) targets without adding core pod or script.
 * Their platform is the target's deployment target raised to `minimumVersion` (e.g. 15.0 for NSE),
 * applied to existing definitions too. NSE is iOS-only.
 */
function ensureTargetDefinitionsExist(
  podfile: PodfileJSON,
  targets: Set<string>,
  platform: ApplePlatform,
  platformVersions: Map<string, string>,
  minimumVersion: string
): void {
  if (targets.size === 0) return;
  flattenTargetDefinitions(podfile);
  const defs = podfile.target_definitions!;
  targets.forEach((targetName) => {
    const version = atLeast(platformVersions.get(targetName) ?? minimumVersion, minimumVersion);
    ensureTargetDefinition(defs, targetName, platform, version, true);
  });
}

function flattenTargetDefinitions(podfile: PodfileJSON): void {
  const flat: PodTargetDefinition[] = [];
  for (const def of podfile.target_definitions ?? []) {
    if (def.children && def.children.length > 0) {
      flat.push(...def.children);
    } else {
      flat.push(def);
    }
  }
  podfile.target_definitions = flat.filter((d) => d.name !== 'Pods');
}

function ensureTargetDefinition(
  defs: PodTargetDefinition[],
  targetName: string,
  platform: ApplePlatform,
  version: string,
  overrideExisting = false
): PodTargetDefinition {
  const platformKey = platform === 'macos' ? 'osx' : 'ios';
  let def = defs.find((d) => d.name === targetName);
  if (!def) {
    def = {
      name: targetName,
      platform: { [platformKey]: version },
      uses_frameworks: true,
      dependencies: [],
      script_phases: []
    };
    defs.push(def);
  } else if (overrideExisting) {
    def.platform = { ...def.platform, [platformKey]: version };
  }
  return def;
}

function ensureDependency(target: PodTargetDefinition, podName: string): void {
  const deps = target.dependencies ?? [];
  const has = deps.some((dep) => dependencyName(dep)?.toLowerCase() === podName.toLowerCase());
  if (!has) {
    deps.push(podName);
  }
  target.dependencies = deps;
}

function ensureScriptPhase(target: PodTargetDefinition, script: string): void {
  const phases = target.script_phases ?? [];
  const exists = phases.some((phase) => {
    const name = phase.name ? String(phase.name).toLowerCase() : '';
    const body = phase.script ? String(phase.script).toLowerCase() : '';
    return name === 'apptics pre build' || body === script.toLowerCase();
  });
  if (!exists) {
    phases.push({
      name: 'Apptics pre build',
      script,
      execution_position: 'before_compile'
    });
  }
  target.script_phases = phases;
}

function dependencyName(dep: PodDependency): string | undefined {
  if (typeof dep === 'string') return dep;
  if (Array.isArray(dep) && dep.length > 0 && typeof dep[0] === 'string') {
    return dep[0];
  }
  if (dep && typeof dep === 'object' && 'name' in dep && (dep as any).name) {
    return String((dep as any).name);
  }
  // CocoaPods ipc podfile-json outputs deps as { "PodName": [version, ...opts] }
  if (dep && typeof dep === 'object' && !Array.isArray(dep)) {
    const keys = Object.keys(dep as Record<string, unknown>).filter((k) => !k.endsWith('_comment'));
    if (keys.length === 1) return keys[0];
  }
  return undefined;
}

async function writePodfileJSON(
  podfilePath: string,
  projectPath: string,
  podfile: PodfileJSON,
  platform: ApplePlatform,
  deploymentVersion: string
): Promise<void> {
  const version =
    podfile.target_definitions[0]?.children?.[0]?.platform?.[platform === 'macos' ? 'osx' : 'ios'] ||
    podfile.target_definitions[0]?.platform?.[platform === 'macos' ? 'osx' : 'ios'] ||
    deploymentVersion;
  const content = renderPodfile(podfile, platform, version);
  await writeContainedFile(projectPath, podfilePath, content);
}
