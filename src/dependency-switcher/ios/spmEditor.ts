/**
 * SPM editor for adding/removing Apptics SPM package references.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import { toolEnvironment } from '../../sdk-integration/toolEnvironment';
import { genId, openProject, getNativeTargets } from '../../sdk-integration/ios/utils';
import type { IOSLanguage } from './types';
import { assertValidSpmProductNames } from '../../sdk-integration/injectionGuards';
import { APPTICS_SPM_REPOSITORY_URL, packageUrlIdentity } from '../../sdk-integration/ios/appticsPackageUrl';

const execFileAsync = promisify(execFile);

const APPTICS_SPM_REPO_URL = APPTICS_SPM_REPOSITORY_URL;
const APPTICS_PACKAGE_NAME = 'Apptics';
/** Used only when the release tags cannot be listed (e.g. offline); resolution still picks the newest 3.x. */
const APPTICS_SPM_FALLBACK_MINIMUM_VERSION = '3.0.0';

/**
 * Minimum version for a new Apptics-SP package reference: the newest release tag, so resolution
 * picks the latest SDK. This mirrors Xcode's own default when adding a package
 * ("Up to Next Major Version" from the latest release), and lets a new major be picked up as soon
 * as it is tagged instead of being capped at 3.x.
 */
export async function getAppticsSPMMinimumVersion(): Promise<string> {
  try {
    // Run from the filesystem root, never the server's working directory: MCP clients start the
    // server inside the opened folder, and git applies the .git/config of the repository it runs
    // in (url.<x>.insteadOf, core.sshCommand, credential helpers), which a cloned project controls.
    const { stdout } = await execFileAsync('git', ['ls-remote', '--tags', '--refs', APPTICS_SPM_REPO_URL], {
      cwd: '/',
      // No GIT_* from the server's environment (GIT_SSH_COMMAND, GIT_CONFIG_* run commands); none is needed here.
      env: toolEnvironment({ GIT_TERMINAL_PROMPT: '0', GIT_CEILING_DIRECTORIES: '/' }, ['GIT_']),
      timeout: 30000
    });
    const versions = stdout
      .split('\n')
      .map((line) => line.split('refs/tags/')[1]?.trim().replace(/^v/, ''))
      .filter((tag): tag is string => !!tag && /^\d+\.\d+\.\d+$/.test(tag));
    if (versions.length === 0) {
      return APPTICS_SPM_FALLBACK_MINIMUM_VERSION;
    }
    return versions.sort(compareVersions)[versions.length - 1]!;
  } catch {
    return APPTICS_SPM_FALLBACK_MINIMUM_VERSION;
  }
}

function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export async function removeAppticsSPMFromProject(
  pbxprojPath: string,
  _spmProductName?: string
): Promise<void> {
  await removeAppticsPackage(pbxprojPath, true);
}

/**
 * Remove the Apptics package reference, its products and their build files, but no script phase:
 * used after a CocoaPods integration, whose own Apptics phase must stay. Saves only if something
 * was removed.
 */
export async function removeAppticsSPMPackage(pbxprojPath: string): Promise<void> {
  await removeAppticsPackage(pbxprojPath, false);
}

async function removeAppticsPackage(pbxprojPath: string, withScripts: boolean): Promise<void> {
  const parsed = await openProject(pbxprojPath);
  const objects = parsed.objects;

  const packageIds = findPackageReferenceIds(objects, APPTICS_SPM_REPO_URL);
  if (packageIds.length === 0) {
    return;
  }

  deletePackageReferences(objects, packageIds);
  deleteProjectPackageRefs(objects, packageIds);
  deleteProductDependenciesByPackage(objects, packageIds);
  if (withScripts) removeAppticsScripts(objects);

  await parsed.save();
}

/**
 * Map of target name -> SPM product names to add from Apptics-SP (e.g. AppticsAnalytics, AppticsRemoteConfig).
 * Main targets get core + optional products; NSE targets get only AppticsNotificationServiceExtension when requested.
 */
export async function addAppticsSPMToProject(
  pbxprojPath: string,
  targetProductMap: Record<string, string[]>,
  _language: IOSLanguage
): Promise<void> {
  // The xcode package writes `productName = <value>;` without quoting or escaping (CWE-94).
  assertValidSpmProductNames(Object.values(targetProductMap).flat(), 'SPM product name');
  const parsed = await openProject(pbxprojPath);
  const objects = parsed.objects;
  const targetNames = Object.keys(targetProductMap).filter((name) => (targetProductMap[name]?.length ?? 0) > 0);

  if (targetNames.length === 0) {
    return;
  }

  const minimumVersion = await getAppticsSPMMinimumVersion();
  const packageRefId = ensurePackageReference(objects, APPTICS_SPM_REPO_URL, minimumVersion);
  ensureProjectHasPackageRef(objects, packageRefId, APPTICS_PACKAGE_NAME);

  const targets = getNativeTargets(parsed.project);
  const missingTargets = targetNames.filter(
    (name) => !targets.some((t) => t.name === name)
  );
  if (missingTargets.length > 0) {
    throw new Error(`Target(s) not found: ${missingTargets.join(', ')}`);
  }

  targetNames.forEach((targetName) => {
    const target = targets.find((t) => t.name === targetName);
    const productNames = targetProductMap[targetName] ?? [];
    if (!target || productNames.length === 0) return;
    productNames.forEach((productName) => {
      const productDependencyId = ensureProductDependency(objects, packageRefId, productName);
      ensureTargetHasProductDependency(target.target, productDependencyId, productName);
    });
  });

  await parsed.save();
}

function findPackageReferenceIds(objects: any, repoUrl: string): string[] {
  const section = objects.XCRemoteSwiftPackageReference ?? {};
  const ids: string[] = [];
  Object.entries(section).forEach(([key, value]) => {
    if (key.endsWith('_comment')) return;
    const entry: any = value;
    if (packageUrlIdentity(entry.repositoryURL) === packageUrlIdentity(repoUrl)) {
      ids.push(key);
    }
  });
  return ids;
}

function deletePackageReferences(objects: any, packageIds: string[]): void {
  const section = objects.XCRemoteSwiftPackageReference ?? {};
  packageIds.forEach((id) => {
    delete section[id];
  });
  objects.XCRemoteSwiftPackageReference = section;
      }

function deleteProjectPackageRefs(objects: any, packageIds: string[]): void {
  const projectSection = objects.PBXProject ?? {};
  Object.values(projectSection).forEach((project: any) => {
    if (!project || typeof project !== 'object' || project.packageReferences === undefined) return;
    const refs = project.packageReferences as Array<{ value: string; comment?: string }>;
    const filtered = (refs ?? []).filter((ref) => !packageIds.includes(ref.value));
    project.packageReferences = filtered;
  });
}

/** Remove all SPM product dependencies that reference the given package refs (e.g. Apptics-SP). */
function deleteProductDependenciesByPackage(objects: any, packageIds: string[]): void {
  const productSection = objects.XCSwiftPackageProductDependency ?? {};

  const toRemove: string[] = [];
  Object.entries(productSection).forEach(([key, value]) => {
    if (key.endsWith('_comment')) return;
    const entry: any = value;
    const matchesPackage = entry.package && packageIds.includes(entry.package);
    if (matchesPackage) {
      toRemove.push(key);
    }
  });

  toRemove.forEach((id) => {
    delete productSection[id];
    delete productSection[`${id}_comment`];
  });

  // The build files Xcode adds to the Frameworks phase for each product (`productRef = <id>`) go
  // too: left behind they point at a product that no longer exists.
  const buildFiles = objects.PBXBuildFile ?? {};
  const removedBuildFiles = new Set<string>();
  Object.entries(buildFiles).forEach(([key, value]) => {
    if (key.endsWith('_comment')) return;
    const productRef = (value as any)?.productRef;
    if (typeof productRef === 'string' && toRemove.includes(productRef)) removedBuildFiles.add(key);
  });
  removedBuildFiles.forEach((id) => {
    delete buildFiles[id];
    delete buildFiles[`${id}_comment`];
  });
  if (removedBuildFiles.size > 0) {
    Object.keys(objects)
      .filter((section) => section.endsWith('BuildPhase'))
      .forEach((section) => {
        Object.entries(objects[section] ?? {}).forEach(([key, phase]) => {
          if (key.endsWith('_comment') || !phase || typeof phase !== 'object') return;
          const files = (phase as any).files as Array<{ value: string }> | undefined;
          if (Array.isArray(files)) (phase as any).files = files.filter((file) => !removedBuildFiles.has(file.value));
        });
      });
  }

  const nativeTargets = objects.PBXNativeTarget ?? {};
  Object.values(nativeTargets).forEach((target: any) => {
    if (!target || typeof target !== 'object') return;
    const deps = target.packageProductDependencies as Array<{ value: string; comment?: string }> | undefined;
    if (!deps) return;
    target.packageProductDependencies = deps.filter((dep) => !toRemove.includes(dep.value));
  });
}

function removeAppticsScripts(objects: any): void {
  const scripts = objects.PBXShellScriptBuildPhase ?? {};
  const idsToDelete: string[] = [];
  Object.entries(scripts).forEach(([key, value]) => {
    if (key.endsWith('_comment')) return;
    const entry: any = value;
    // Only the phase this tool writes, identified by its name. A developer's own phase is kept
    // even when its script calls Apptics' run script among its own steps, and so is the
    // "[CP-User] ..." phase CocoaPods manages for a Podfile script_phase.
    const name = normalize(entry.name).trim().toLowerCase();
    if (name === 'apptics pre build') {
      idsToDelete.push(key);
    }
  });

  idsToDelete.forEach((id) => delete scripts[id]);

  const nativeTargets = objects.PBXNativeTarget ?? {};
  Object.values(nativeTargets).forEach((target: any) => {
    if (!target || typeof target !== 'object') return;
    const phases = target.buildPhases as Array<{ value: string; comment?: string }> | undefined;
    if (!phases) return;
    target.buildPhases = phases.filter((phase) => !idsToDelete.includes(phase.value));
  });
}

function ensurePackageReference(objects: any, repoUrl: string, minimumVersion: string): string {
  const section = objects.XCRemoteSwiftPackageReference ?? {};
  let existingId: string | undefined;
  Object.entries(section).forEach(([key, value]) => {
    if (key.endsWith('_comment')) return;
    const entry: any = value;
    if (packageUrlIdentity(entry.repositoryURL) === packageUrlIdentity(repoUrl)) {
      existingId = key;
    }
  });

  if (existingId) {
    return existingId;
  }

  const id = genId();
  section[id] = {
    isa: 'XCRemoteSwiftPackageReference',
    repositoryURL: repoUrl,
    requirement: {
      kind: 'upToNextMajorVersion',
      minimumVersion
    }
  };

  objects.XCRemoteSwiftPackageReference = section;
  return id;
}

function ensureProjectHasPackageRef(objects: any, packageRefId: string, comment: string): void {
  const projectSection = objects.PBXProject ?? {};
  Object.values(projectSection).forEach((project: any) => {
    if (!project || typeof project !== 'object') return;
    const refs = (project.packageReferences as Array<{ value: string; comment?: string }>) ?? [];
    const already = refs.some((ref) => ref.value === packageRefId);
    if (!already) {
      refs.push({ value: packageRefId, comment });
      project.packageReferences = refs;
    }
  });
  }
  
function ensureProductDependency(objects: any, packageRefId: string, productName: string): string {
  const section = objects.XCSwiftPackageProductDependency ?? {};
  let existingId: string | undefined;
  Object.entries(section).forEach(([key, value]) => {
    if (key.endsWith('_comment')) return;
    const entry: any = value;
    if (
      normalize(entry.productName).toLowerCase() === productName.toLowerCase() &&
      normalize(entry.package).length > 0
    ) {
      existingId = key;
    }
  });

  if (existingId) {
    return existingId;
  }

  const id = genId();
  section[id] = {
    isa: 'XCSwiftPackageProductDependency',
    productName,
    package: packageRefId
  };
  objects.XCSwiftPackageProductDependency = section;
  return id;
}

function ensureTargetHasProductDependency(target: any, productDependencyId: string, productName: string): void {
  const deps = (target.packageProductDependencies as Array<{ value: string; comment?: string }>) ?? [];
  const already = deps.some((dep) => dep.value === productDependencyId);
  if (!already) {
    deps.push({ value: productDependencyId, comment: productName });
    target.packageProductDependencies = deps;
  }
}

function normalize(value: unknown): string {
  if (value === undefined || value === null) return '';
  return String(value).split('"').join('');
}

/**
 * Returns Apptics SPM product names currently linked in the project (from Apptics-SP).
 * Used when switching to CocoaPods to add the same modules via pods.
 */
export async function getAppticsSPMProductNamesFromProject(pbxprojPath: string): Promise<string[]> {
  const parsed = await openProject(pbxprojPath);
  const objects = parsed.objects;
  const packageIds = findPackageReferenceIds(objects, APPTICS_SPM_REPO_URL);
  if (packageIds.length === 0) return [];

  const productNames = new Set<string>();
  const section = objects.XCSwiftPackageProductDependency ?? {};
  Object.entries(section).forEach(([key, value]) => {
    if (key.endsWith('_comment')) return;
    const entry: any = value;
    if (entry.package && packageIds.includes(entry.package)) {
      const name = normalize(entry.productName);
      if (name) productNames.add(name);
    }
  });
  return Array.from(productNames);
}
