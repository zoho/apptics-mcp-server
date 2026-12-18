/**
 * Main dependency switcher orchestration
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { exec, execFile } from 'child_process';
import { promisify } from 'util';
import { toolEnvironment, podEnvironment } from '../../sdk-integration/toolEnvironment';
import {
  getSPMProductNamesFromCocoaPodsPodNames,
  getCocoaPodsPodNamesFromSPMProductNames
} from '../../sdk-integration/ios/appticsOptionalModules';
import {
  findPbxprojFile,
  fileExists,
  openProject,
  getNativeTargets,
  getIntegrationTargetNames,
  pbxprojStringValue,
  type ParsedXcodeProject
} from '../../sdk-integration/ios/utils';
import {
  assertBuildToolPathsContained,
  readContainedFile,
  resolveContainedPath,
  writeContainedFile
} from '../../sdk-integration/pathContainment';
import { assertValidSpmProductNames, BUILD_PHASE_ARG_RULE, isSafeBuildPhaseArg } from '../../sdk-integration/injectionGuards';
import { addBuildScriptPhaseWithRuby, buildSPMScriptCommand } from '../../sdk-integration/ios/buildScriptPhase';
import { detectAppticsDependency } from './detectors';
import {
  addAppticsPodToPodfile,
  removeAppticsPodFromPodfile,
  dedupeAppticsScriptPhasesInPodfile,
  evaluatePodfile,
  podErrorSummary,
  appticsPodNamesByTarget,
  appticsPodNamesIn,
  appticsScriptPhaseScripts,
  podNamesIn,
  type PodfileJSON
} from './podfileEditor';
import { addAppticsSPMToProject, removeAppticsSPMFromProject, getAppticsSPMProductNamesFromProject } from './spmEditor';
import { createBackups, validateBuildAfterSwitch, generateRollbackInstructions, cleanupBackups } from './buildValidator';
import type { BackupPaths, SwitchParams, SwitchResult, IOSLanguage, TargetSelection } from './types';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

/**
 * Main function to switch Apptics dependency
 */
/**
 * Delete what `pod install` would have cleaned up once no pods remain: a real Pods/ folder that
 * CocoaPods generated (it holds Manifest.lock) and a regular Podfile.lock. Never resolves a symlink
 * first: a `Pods` or `Podfile.lock` link is left alone, so a link to project sources (or to the
 * project itself) can never turn this into deleting them.
 */
async function removeGeneratedPodsFiles(projectRoot: string): Promise<void> {
  const podsDir = path.join(projectRoot, 'Pods');
  const podsStats = await fs.lstat(podsDir).catch(() => undefined);
  const manifest = await fs.lstat(path.join(podsDir, 'Manifest.lock')).catch(() => undefined);
  if (podsStats?.isDirectory() && manifest?.isFile()) {
    await fs.rm(podsDir, { recursive: true, force: true });
  }
  const lock = path.join(projectRoot, 'Podfile.lock');
  const lockStats = await fs.lstat(lock).catch(() => undefined);
  if (lockStats?.isFile() && lockStats.nlink === 1) {
    await fs.unlink(lock);
  }
}

export async function switchAppticsDependency(params: SwitchParams): Promise<SwitchResult> {
  const {
    projectPath,
    to,
    targetNames,
    language,
    spmProductName,
    confirmSpmSwitch,
    verbose = false,
    skipBuild = false
  } = params;
  
  const resolvedPath = path.resolve(projectPath);
  const filesChanged: string[] = [];
  const warnings: string[] = [];
  let backups: BackupPaths = {};

  try {
    // Containment first (CWE-59): resolve the Podfile once and check every path pod install /
    // xcodebuild write, before anything is read, copied or written. Only `podfilePath` is used below.
    const podfilePath = await resolveContainedPath(resolvedPath, 'Podfile');
    await assertBuildToolPathsContained(resolvedPath);
    // Written into project.pbxproj unescaped (CWE-94): refuse before backups or any edit.
    assertValidSpmProductNames([spmProductName], 'spmProductName');

    // Step 1: Detect current state
    if (verbose) console.error('Detecting current Apptics dependency state...');
    const detection = await detectAppticsDependency(resolvedPath);
    const fromState = detection.state;
    
    // Pre-flight checks
    if (fromState === 'both') {
      if (verbose) {
        console.error('Warning: Both SPM and CocoaPods detected. Will clean up and switch to target dependency manager.');
      }
      // Don't fail - proceed with switch and clean up conflicting state
    }
    
    if (fromState === 'none') {
      throw new Error(
        'Apptics is not currently integrated. ' +
        'Please use the integration tool first to add Apptics, then use this tool to switch dependency managers.'
      );
    }
    
    // Check if already in target state
    const targetState = to === 'spm' ? 'spm' : 'cocoapods';
    if (fromState === targetState) {
      return {
        success: true,
        fromState,
        toState: targetState,
        filesChanged: [],
        message: `Apptics is already using ${to}. No changes needed.`
      };
    }
    
    // Asked before anything is resolved, backed up or written.
    if (to === 'spm' && fromState === 'cocoapods' && !confirmSpmSwitch) {
      return {
        success: false,
        fromState,
        toState: targetState,
        filesChanged,
        message: 'SPM is recommended. Do you want to switch Apptics to SPM? Reply with confirmSpmSwitch: true (yes) to proceed.',
        needsConfirmation: true,
        rollbackInstructions: 'No changes made. Re-run with confirmSpmSwitch: true to proceed.'
      };
    }

    // CocoaPods → SPM: the Podfile as CocoaPods evaluates it says which targets have which Apptics
    // pods. A Podfile it cannot evaluate cannot be edited safely, so nothing is changed.
    let podfileBefore: PodfileJSON | undefined;
    if (to === 'spm' && (await fileExists(podfilePath))) {
      const evaluation = await evaluatePodfile(podfilePath);
      if (!evaluation.ok) {
        throw new Error(
          `CocoaPods cannot evaluate the Podfile, so Apptics cannot be removed from it safely: ${evaluation.error}. ` +
          'Fix the Podfile (`pod install` shows the same error), then run the switch again. Nothing was changed.'
        );
      }
      podfileBefore = evaluation.json;
    }

    // Step 2: Resolve target names
    const resolvedTargetNames = await resolveTargetNames(resolvedPath, targetNames, to, podfileBefore);
    if (resolvedTargetNames.length === 0) {
      throw new Error('No valid targets found. Please specify targetNames explicitly.');
    }
    
    // Step 3: Detect or use provided language
    const resolvedLanguage = language || await detectLanguage(resolvedPath);
    
    // Step 4: Create backups. pod install deletes and rewrites Pods/ and Podfile.lock, so a project
    // where those are symlinks (or lead outside) is refused before anything changes.
    await assertBuildToolPathsContained(resolvedPath);
    if (verbose) console.error('Creating backups...');
    backups = await createBackups(resolvedPath);
    
    // Step 5: Perform switch
    if (to === 'cocoapods') {
      // SPM → CocoaPods
      if (verbose) console.error('Switching from SPM to CocoaPods...');
      
      const pbxprojPathForRead = await findPbxprojFile(resolvedPath);
      const spmProducts = await getAppticsSPMProductNamesFromProject(pbxprojPathForRead);
      const podNamesToAdd = getCocoaPodsPodNamesFromSPMProductNames(spmProducts, resolvedLanguage);
      if (verbose && spmProducts.length > 0) {
        console.error(`Detected SPM products: ${spmProducts.join(', ')} → pods: ${podNamesToAdd.join(', ')}`);
      }

      // Pre-clean any duplicate Apptics script phases before touching the Podfile.
      await dedupeAppticsScriptPhasesInPodfile(podfilePath);
      await addAppticsPodToPodfile(podfilePath, resolvedTargetNames, resolvedLanguage, podNamesToAdd);
      filesChanged.push(podfilePath);
      
      // Run pod install
      if (verbose) console.error('Running pod install...');
      try {
        await assertBuildToolPathsContained(resolvedPath);
        const cmd = verbose ? 'pod install --verbose' : 'pod install';
        const env = podEnvironment();
        await execAsync(cmd, { cwd: resolvedPath, env, timeout: 300000 });
      } catch (podError: any) {
        const msg = String(podError?.message ?? '');
        const isDuplicatePhase =
          msg.includes('Script phase with name') &&
          msg.toLowerCase().includes('apptics pre build');
        if (isDuplicatePhase) {
          if (verbose) console.error('Detected duplicate Apptics script phase. Cleaning and retrying pod install...');
          await dedupeAppticsScriptPhasesInPodfile(podfilePath);
          await assertBuildToolPathsContained(resolvedPath);
          const cmd = verbose ? 'pod install --verbose' : 'pod install';
          const env = podEnvironment();
          await execAsync(cmd, { cwd: resolvedPath, env, timeout: 300000 });
        } else {
          throw new Error(`pod install failed: ${podError.message}. Rollback using backups.`);
        }
      }
      
      // Remove SPM references
      const pbxprojPath = await findPbxprojFile(resolvedPath);
      await removeAppticsSPMFromProject(pbxprojPath, spmProductName);
      filesChanged.push(pbxprojPath);
      
    } else {
      // CocoaPods → SPM
      if (verbose) console.error('Switching from CocoaPods to SPM...');
      
      let defaultSpmProducts: string[] = [spmProductName ?? 'AppticsAnalytics'];
      let targetProductMap: Record<string, string[]> = {};
      // Pods the Podfile still declares once Apptics is removed, as CocoaPods evaluates it.
      let remainingPods: string[] = [];
      
      if (podfileBefore) {
        // Per-target pod names from the Podfile as it was (for target-specific SPM products)
        const podNamesByTarget = appticsPodNamesByTarget(podfileBefore);
        const appticsPodNames = appticsPodNamesIn(podfileBefore);
        defaultSpmProducts = getSPMProductNamesFromCocoaPodsPodNames(appticsPodNames, resolvedLanguage);
        if (spmProductName && !defaultSpmProducts.includes(spmProductName)) {
          defaultSpmProducts[0] = spmProductName;
        }
        if (verbose && appticsPodNames.length > 0) {
          console.error(`Detected Apptics pods: ${appticsPodNames.join(', ')} → SPM products: ${defaultSpmProducts.join(', ')}`);
        }
        // Build target-specific product map (extension targets get AppticsExtension, main app gets full suite)
        const projectUsesAppticsExtension = appticsPodNames.some((p) =>
          p.toLowerCase() === 'appticsextension'
        );
        for (const t of resolvedTargetNames) {
          const pods = podNamesByTarget[t];
          let products = (pods && pods.length > 0)
            ? getSPMProductNamesFromCocoaPodsPodNames(pods, resolvedLanguage)
            : [...defaultSpmProducts];
          // If any target uses AppticsExtension, add it to all Apptics targets (main app may share
          // source that uses AppticsExtensionManager, e.g. AssistAPIManager with #if canImport)
          if (
            projectUsesAppticsExtension &&
            !products.includes('AppticsExtension') &&
            !products.every((p) => p === 'AppticsExtension')
          ) {
            products = [...products, 'AppticsExtension'];
          }
          targetProductMap[t] = products;
        }
        
        warnings.push(...(await removeAppticsPodFromPodfile(podfilePath)));

        // Proven by CocoaPods' own evaluation, not by the line editor: the Podfile must still
        // evaluate and declare no Apptics pod in any target. Pods declared through a list or a
        // variable (`%w[Apptics-Swift ...].each { |n| pod n }`) survive a line-based removal, and
        // the project must not end up with Apptics from both SPM and CocoaPods.
        const afterRemoval = await evaluatePodfile(podfilePath);
        const leftover = afterRemoval.ok ? appticsPodNamesIn(afterRemoval.json) : [];
        if (!afterRemoval.ok || leftover.length > 0) {
          await restorePodfileFromBackup(resolvedPath, podfilePath, backups);
          throw new Error(afterRemoval.ok
            ? `The Podfile still declares Apptics pods after their \`pod\` lines were removed: ${leftover.join(', ')}. ` +
              'They are declared in a way this tool cannot edit (for example a %w[...] list, a variable or a method). ' +
              'Remove those declarations from the Podfile yourself, then run the switch again. ' +
              'The Podfile was restored from its backup; nothing else was changed.'
            : `Removing Apptics left a Podfile CocoaPods cannot evaluate (${afterRemoval.error}). ` +
              'The Podfile was restored from its backup; nothing else was changed. ' +
              'Remove the Apptics pods from the Podfile yourself, then run the switch again.');
        }
        remainingPods = podNamesIn(afterRemoval.json);
        filesChanged.push(podfilePath);
        
        // Run pod install to clean up Pods folder (remove Apptics pods)
        if (verbose) console.error('Running pod install to clean up Pods folder...');
        try {
          await assertBuildToolPathsContained(resolvedPath);
          const cmd = verbose ? 'pod install --verbose' : 'pod install';
          const env = podEnvironment();
          await execAsync(cmd, { cwd: resolvedPath, env, timeout: 300000 });
          if (verbose) console.error('✓ Pods folder cleaned up');
        } catch (podError: any) {
          if (remainingPods.length > 0) {
            // Other pods remain, so the project still needs a working CocoaPods install: a failed
            // pod install is a failed switch. The Podfile goes back to its backup (Apptics kept).
            await restorePodfileFromBackup(resolvedPath, podfilePath, backups);
            filesChanged.splice(filesChanged.indexOf(podfilePath), 1);
            throw new Error(
              `pod install failed after Apptics was removed from the Podfile: ${podErrorSummary(podError)}. ` +
              'The Podfile was restored from its backup and the project was not switched. Run `pod install` to make ' +
              'sure Pods/ matches it, fix the error, then run the switch again.'
            );
          }
          // No pods remain: pod install may refuse a Podfile without dependencies, so remove the
          // Pods folder and Podfile.lock it would have cleaned up.
          if (verbose) console.error(`Pod install failed (no pods remain): ${podError.message}`);
          try {
            if (verbose) console.error('No pods remaining, cleaning up Pods folder...');
            await removeGeneratedPodsFiles(resolvedPath);
          } catch {
            // Ignore cleanup errors
          }
        }
      }
      
      if (Object.keys(targetProductMap).length === 0) {
        resolvedTargetNames.forEach((t) => { targetProductMap[t] = [...defaultSpmProducts]; });
      }
      
      const pbxprojPath = await findPbxprojFile(resolvedPath);
      // Pods as CocoaPods evaluated the edited Podfile above (`pod('X')`, `%w[..].each { |p| pod p }`,
      // def blocks); that evaluation had to succeed for the switch to get here.
      const hasOtherPods = remainingPods.length > 0;
      
      // Only remove CocoaPods artifacts when switching away from pods entirely (no other pods remain)
      if (!hasOtherPods) {
        if (verbose) console.error('Removing CocoaPods artifacts (no other pods remain)...');
        await removeCocoaPodsScriptPhases(pbxprojPath, resolvedTargetNames);
        await removeCocoaPodsArtifacts(pbxprojPath, resolvedTargetNames);
      } else {
        if (verbose) console.error('Keeping CocoaPods integration (other pods remain).');
      }
      
      // Add SPM package with target-specific products
      if (verbose) {
        const productsStr = Object.entries(targetProductMap)
          .map(([t, p]) => `${t}: [${p.join(', ')}]`)
          .join('; ');
        console.error(`Adding SPM package: ${productsStr}`);
      }
      try {
        await addAppticsSPMToProject(pbxprojPath, targetProductMap, resolvedLanguage);
        filesChanged.push(pbxprojPath);
        if (verbose) console.error('SPM package added successfully');
      } catch (spmError: any) {
        throw new Error(`Failed to add SPM package: ${spmError.message}`);
      }

      // The dSYM upload moves with the SDK: the app targets get the SPM "Apptics pre build" phase
      // the SPM integration adds (same helper, idempotent), with the CocoaPods phase's arguments.
      try {
        const phaseTargets = await integrationTargetsAmong(pbxprojPath, Object.keys(targetProductMap));
        const script = buildSPMScriptCommand({ projectPath: resolvedPath, ...spmPhaseArgsFromPodfile(podfileBefore, warnings) });
        for (const target of phaseTargets) {
          await addBuildScriptPhaseWithRuby(pbxprojPath, target, APPTICS_PRE_BUILD_PHASE, script);
        }
        if (verbose && phaseTargets.length > 0) console.error(`Added the ${APPTICS_PRE_BUILD_PHASE} phase to: ${phaseTargets.join(', ')}`);
      } catch (phaseError: any) {
        throw new Error(`Failed to add the ${APPTICS_PRE_BUILD_PHASE} build phase: ${phaseError.message}`);
      }
      
      // Resolve SPM packages
      if (verbose) console.error('Resolving SPM packages...');
      try {
        const xcodeprojName = path.basename(pbxprojPath.replace('/project.pbxproj', ''));
        await assertBuildToolPathsContained(resolvedPath);
        // execFile + cwd (no shell): untrusted project name never reaches a shell (CWE-78).
        await execFileAsync('xcodebuild', ['-project', xcodeprojName, '-resolvePackageDependencies'], {
          cwd: resolvedPath,
          env: toolEnvironment(),
          timeout: 120000
        });
      } catch (resolveError: any) {
        // Don't fail on resolution errors - Xcode will resolve on next build
        if (verbose) console.error(`Package resolution warning: ${resolveError.message}`);
      }
    }
    
    // Step 6: Validate build
    if (verbose) console.error('Validating build...');
    const buildValidation = await validateBuildAfterSwitch(resolvedPath, to, skipBuild);
    if (!buildValidation.valid) {
      // Not a successful switch: the backups stay so it can be rolled back.
      return {
        success: false,
        fromState,
        toState: targetState,
        filesChanged,
        backupPaths: backups,
        buildValidation,
        error: (buildValidation.errors ?? []).join('; ') || 'Build validation failed',
        message: `Apptics was switched from ${fromState} to ${to}, but the project failed validation afterwards. The backups were kept.`,
        rollbackInstructions: generateRollbackInstructions(backups),
        ...(warnings.length > 0 ? { warnings } : {})
      };
    }
    
    // Step 7: Clean up backups, only now that the whole switch succeeded
    await cleanupBackups(backups);
    
    // Step 8: Return success result
    return {
      success: true,
      fromState,
      toState: targetState,
      filesChanged,
      message: `Successfully switched Apptics from ${fromState} to ${to}.`,
      buildValidation,
      ...(warnings.length > 0 ? { warnings } : {})
    };
    
  } catch (error: any) {
    // Return error result with rollback instructions. Reuse the backups taken before the switch
    // (they hold the pre-switch state); never take another, unguarded copy here.

    return {
      success: false,
      fromState: (await detectAppticsDependency(resolvedPath).catch(() => ({ state: 'none' as const }))).state,
      toState: to,
      filesChanged,
      backupPaths: backups,
      error: error.message || 'Unknown error occurred',
      message: `Failed to switch Apptics dependency: ${error.message}`,
      rollbackInstructions: Object.keys(backups).length > 0 
        ? generateRollbackInstructions(backups)
        : 'No backups available. Please manually restore from version control.'
    };
  }
}

/**
 * Resolve target names from input
 */
async function resolveTargetNames(
  projectPath: string,
  targetNames: TargetSelection | undefined,
  to: 'spm' | 'cocoapods',
  podfileBefore: PodfileJSON | undefined
): Promise<string[]> {
  const pbxprojPath = await findPbxprojFile(projectPath);
  const parsed = await openProject(pbxprojPath);
  const discoveredTargets = getNativeTargets(parsed.project).map((t) => t.name);
  // "All targets" (or none named): exactly the targets that have Apptics now (CocoaPods → SPM: the
  // targets CocoaPods links an Apptics pod into; SPM → CocoaPods: the targets linking an Apptics-SP
  // product), else the app targets as the integration picks them. Never every native target: unit
  // tests, extensions and frameworks would get the full SDK.
  const defaultTargets = () => {
    const withApptics = new Set(to === 'spm'
      ? (podfileBefore ? Object.keys(appticsPodNamesByTarget(podfileBefore)) : [])
      : targetsLinkingAppticsPackage(parsed));
    const current = discoveredTargets.filter((name) => withApptics.has(name));
    return current.length > 0 ? current : getIntegrationTargetNames(parsed.project);
  };
  
  if (targetNames === 'all') {
    return defaultTargets();
  }
  
  if (Array.isArray(targetNames) && targetNames.length > 0) {
    const normalized = targetNames.map(t => t.trim()).filter(t => t.length > 0);
    const matched: string[] = [];
    
    for (const target of normalized) {
      const exactMatch = discoveredTargets.find(dt => dt === target);
      if (exactMatch) {
        matched.push(exactMatch);
      } else {
        const caseInsensitiveMatch = discoveredTargets.find(
          dt => dt.toLowerCase() === target.toLowerCase()
        );
        if (caseInsensitiveMatch) {
          matched.push(caseInsensitiveMatch);
        }
      }
    }
    
    if (matched.length === 0 && discoveredTargets.length > 0) {
      throw new Error(
        `Target(s) not found: ${normalized.join(', ')}. ` +
        `Available targets: ${discoveredTargets.join(', ')}`
      );
    }
    
    return matched.length > 0 ? matched : normalized;
  }
  
  if (typeof targetNames === 'string' && targetNames.length > 0) {
    const exactMatch = discoveredTargets.find(dt => dt === targetNames);
    if (exactMatch) {
      return [exactMatch];
    }
    const caseInsensitiveMatch = discoveredTargets.find(
      dt => dt.toLowerCase() === targetNames.toLowerCase()
    );
    if (caseInsensitiveMatch) {
      return [caseInsensitiveMatch];
    }
    if (discoveredTargets.length > 0) {
      throw new Error(
        `Target not found: ${targetNames}. ` +
        `Available targets: ${discoveredTargets.join(', ')}`
      );
    }
    return [targetNames];
  }
  
  // Default: the targets that have Apptics now, else the app targets
  return defaultTargets();
}

/** Name of the build phase that uploads dSYMs (the SPM integration's, without CocoaPods' [CP-User] prefix). */
const APPTICS_PRE_BUILD_PHASE = 'Apptics pre build';

/** Native targets that link a product of the Apptics Swift package (github.com/zoho/Apptics-SP). */
function targetsLinkingAppticsPackage(parsed: ParsedXcodeProject): string[] {
  const products = parsed.objects.XCSwiftPackageProductDependency ?? {};
  const packages = parsed.objects.XCRemoteSwiftPackageReference ?? {};
  const isAppticsPackage = (id: unknown): boolean => {
    // Trimmed by hand (no regex on a project-controlled string): ".../Apptics-SP", "/", ".git".
    let url = pbxprojStringValue(String(packages[String(id)]?.repositoryURL ?? '')).trim().toLowerCase();
    while (url.endsWith('/')) url = url.slice(0, -1);
    if (url.endsWith('.git')) url = url.slice(0, -4);
    return url.endsWith('/apptics-sp');
  };
  return getNativeTargets(parsed.project)
    .filter((t) => ((t.target.packageProductDependencies as Array<{ value: string }> | undefined) ?? [])
      .some((dep) => isAppticsPackage(products[dep.value]?.package)))
    .map((t) => t.name);
}

/** Those of `names` that "all targets" means for the integration (the app targets, if there are any). */
async function integrationTargetsAmong(pbxprojPath: string, names: string[]): Promise<string[]> {
  const parsed = await openProject(pbxprojPath);
  const integration = new Set(getIntegrationTargetNames(parsed.project));
  return names.filter((name) => integration.has(name));
}

/** Arguments of the SPM "Apptics pre build" phase: the CocoaPods Apptics phase's own, where they are safe. */
function spmPhaseArgsFromPodfile(
  podfile: PodfileJSON | undefined,
  warnings: string[]
): { uploadSymbolsConfigurations: string; configFilePath?: string; appGroupIdentifier?: string; uploadFrameworks?: string } {
  const args: { uploadSymbolsConfigurations: string; configFilePath?: string; appGroupIdentifier?: string; uploadFrameworks?: string } =
    { uploadSymbolsConfigurations: 'Release, Appstore' };
  const script = podfile ? appticsScriptPhaseScripts(podfile)[0] : undefined;
  if (!script) return args;
  const flags = [
    ['uploadSymbolsConfigurations', '--upload-symbols-for-configurations'],
    ['configFilePath', '--config-file-path'],
    ['appGroupIdentifier', '--app-group-identifier'],
    ['uploadFrameworks', '--upload-symbols-for-frameworks']
  ] as const;
  for (const [key, flag] of flags) {
    const at = script.indexOf(`${flag}="`);
    if (at < 0) continue;
    const from = at + flag.length + 2;
    const to = script.indexOf('"', from);
    if (to < 0) continue;
    const value = script.slice(from, to);
    if (isSafeBuildPhaseArg(value)) {
      args[key] = value;
    } else {
      warnings.push(`The ${flag} value of the CocoaPods Apptics script phase was not carried over to the SPM "${APPTICS_PRE_BUILD_PHASE}" phase (${BUILD_PHASE_ARG_RULE}). Set it in that phase yourself.`);
    }
  }
  return args;
}

/** Put the Podfile back from the backup this switch took before changing anything. */
async function restorePodfileFromBackup(projectRoot: string, podfilePath: string, backups: BackupPaths): Promise<void> {
  if (!backups.podfile) {
    throw new Error('The Podfile could not be restored: no backup was taken. Restore it from version control.');
  }
  const content = await readContainedFile(projectRoot, backups.podfile);
  await writeContainedFile(projectRoot, podfilePath, content);
}

/**
 * Detect project language
 */
async function detectLanguage(projectPath: string): Promise<IOSLanguage> {
  // Look for Swift files first
  const entries = await fs.readdir(projectPath, { recursive: true, withFileTypes: true }).catch(() => []);
  
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.swift')) {
      return 'swift';
    }
  }
  
  // Look for Objective-C files
  for (const entry of entries) {
    if (entry.isFile() && (entry.name.endsWith('.m') || entry.name.endsWith('.mm'))) {
      return 'objc';
    }
  }
  
  // Default to Swift
  return 'swift';
}

/** @internal Exported for scripts/test-audit2-fixes.mjs. */
export async function removeCocoaPodsScriptPhases(pbxprojPath: string, targetNames: string[]): Promise<void> {
  try {
    const parsed = await openProject(pbxprojPath);
    const objects = parsed.objects;
    const targets = getNativeTargets(parsed.project);

    // Only the phases CocoaPods itself generates ("[CP] Check Pods Manifest.lock", "[CP] Embed Pods
    // Frameworks", "[CP] Copy Pods Resources") and the one it generated for the Apptics script_phase.
    // A developer's phase that merely mentions pods or frameworks is kept.
    const scriptSection = objects.PBXShellScriptBuildPhase ?? {};
    const isCocoaPodsPhase = (id: string): boolean => {
      const name = String(scriptSection[id]?.name ?? '').split('"').join('').trim().toLowerCase();
      return name.startsWith('[cp] ') || name === '[cp-user] apptics pre build';
    };

    const removed = new Set<string>();
    for (const targetName of targetNames) {
      const target = targets.find((t) => t.name === targetName);
      if (!target) continue;
      const buildPhases: Array<{ value: string; comment?: string }> =
        (target.target.buildPhases as Array<{ value: string; comment?: string }>) ?? [];
      target.target.buildPhases = buildPhases.filter((bp) => {
        if (!isCocoaPodsPhase(bp.value)) return true;
        removed.add(bp.value);
        return false;
      });
    }

    // Delete a phase object only when no target (including ones not being switched) still uses it.
    const stillReferenced = new Set<string>();
    for (const t of targets) {
      for (const bp of (t.target.buildPhases as Array<{ value: string }> | undefined) ?? []) stillReferenced.add(bp.value);
    }
    for (const phaseId of removed) {
      if (stillReferenced.has(phaseId)) continue;
      delete scriptSection[phaseId];
      delete scriptSection[`${phaseId}_comment`];
    }

    await parsed.save();
  } catch (error: any) {
    // Don't fail the switch if cleanup fails
    console.error(`Warning: Failed to remove CocoaPods script phases: ${error.message}`);
  }
}

/** True for the xcconfig CocoaPods generates for a target (Pods/Target Support Files/Pods-<target>/...). */
function isCocoaPodsXcconfig(fileRef: any): boolean {
  const text = `${String(fileRef?.path ?? '')} ${String(fileRef?.name ?? '')}`.split('"').join('');
  // A path component starting (or a word in it starting) with "Pods-" that goes on to ".xcconfig".
  // Checked per component: /(^|[\s/])Pods-[^/]*\.xcconfig\b/ retried the [^/]* scan from every
  // "Pods-", quadratic on a project-controlled path (CWE-1333).
  const isPodsXcconfigComponent = (component: string): boolean => {
    const at = component.search(/(?:^|\s)Pods-/);
    return at >= 0 && /\.xcconfig\b/.test(component.slice(at));
  };
  return text.split('/').some(isPodsXcconfigComponent) || text.includes('Target Support Files/Pods-');
}

/** @internal Exported for scripts/test-audit2-fixes.mjs. */
export async function removeCocoaPodsArtifacts(pbxprojPath: string, targetNames: string[]): Promise<void> {
  try {
    const parsed = await openProject(pbxprojPath);
    const objects = parsed.objects;
    const targets = getNativeTargets(parsed.project);
    const fileRefs = objects.PBXFileReference ?? {};

    // Detach only the CocoaPods-generated xcconfigs. A build configuration based on the team's own
    // xcconfig (Config/Debug.xcconfig, ...) keeps it.
    const configSection = objects.XCBuildConfiguration ?? {};
    Object.entries(configSection).forEach(([key, value]) => {
      if (key.endsWith('_comment')) return;
      const config: any = value;
      const ref = config?.baseConfigurationReference;
      if (ref && isCocoaPodsXcconfig(fileRefs[ref])) {
        delete config.baseConfigurationReference;
        delete config.baseConfigurationReference_comment;
      }
    });

    // Remove the Pods_<target>.framework link from each switched target's Frameworks phase.
    for (const targetName of targetNames) {
      const target = targets.find((t) => t.name === targetName);
      if (!target) continue;

      const frameworks = objects.PBXFrameworksBuildPhase ?? {};
      const frameworksPhases: Array<{ value: string; comment?: string }> =
        (target.target.buildPhases as Array<{ value: string; comment?: string }>) ?? [];

      for (const phaseRef of frameworksPhases) {
        const phase = frameworks[phaseRef.value];
        if (!phase) continue;
        const files: Array<{ value: string; comment?: string }> = phase.files ?? [];
        phase.files = files.filter((f) => !/^pods_[^ ]*\.framework\b/i.test(String(f.comment ?? '').trim()));
      }
    }

    await parsed.save();
  } catch (error: any) {
    console.error(`Warning: Failed to remove CocoaPods artifacts: ${error.message}`);
  }
}
