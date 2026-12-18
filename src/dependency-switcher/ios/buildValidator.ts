/**
 * Build validator and backup utilities
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { exec, execFile } from 'child_process';
import { promisify } from 'util';
import { toolEnvironment } from '../../sdk-integration/toolEnvironment';
import { findPbxprojFile, fileExists, MAX_PBXPROJ_BYTES } from '../../sdk-integration/ios/utils';
import { assertBuildToolPathsContained, copyContainedFile, resolveContainedPath } from '../../sdk-integration/pathContainment';
import { shellQuote } from '../../sdk-integration/injectionGuards';
import type { BackupPaths, BuildValidationResult } from './types';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

/**
 * Create backups of Podfile and project.pbxproj.
 * Both files and their backups must resolve inside the project (CWE-59): a Podfile or project
 * file that is a symlink escaping the project is refused, never copied in.
 */
export async function createBackups(projectPath: string): Promise<BackupPaths> {
  const resolvedPath = path.resolve(projectPath);
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, -5);
  const backups: BackupPaths = {};

  // Backup Podfile
  const podfilePath = await resolveContainedPath(resolvedPath, 'Podfile');
  if (await fileExists(podfilePath)) {
    backups.podfile = await copyContainedFile(resolvedPath, podfilePath, `${podfilePath}.backup.${timestamp}`);
  }

  // Backup project.pbxproj (findPbxprojFile already refuses one that escapes the project)
  let pbxprojPath: string | undefined;
  try {
    pbxprojPath = await findPbxprojFile(resolvedPath);
  } catch (error: any) {
    // No project file at all - that's okay, just skip that backup. Anything else (a containment
    // refusal) must stop the switch.
    if (!String(error?.message ?? '').startsWith('No .xcodeproj found')) {
      throw error;
    }
  }
  if (pbxprojPath) {
    backups.pbxproj = await copyContainedFile(resolvedPath, pbxprojPath, `${pbxprojPath}.backup.${timestamp}`, MAX_PBXPROJ_BYTES);
  }

  return backups;
}

/**
 * Validate build after switching
 */
export async function validateBuildAfterSwitch(
  projectPath: string,
  switchedTo: 'spm' | 'cocoapods',
  skipBuild?: boolean
): Promise<BuildValidationResult> {
  if (skipBuild) {
    return {
      valid: true,
      warnings: ['Build validation skipped']
    };
  }
  
  const resolvedPath = path.resolve(projectPath);
  const errors: string[] = [];
  const warnings: string[] = [];
  let buildCommand: string | undefined;
  // xcodebuild args as an array (execFile, no shell): project/workspace names are untrusted
  // (attacker-controlled repo layout) and must never be interpreted by a shell (CWE-78).
  let buildArgs: string[] | undefined;

  try {
    // Determine which file to use for build
    let buildFile: string;

    if (switchedTo === 'cocoapods') {
      // Look for .xcworkspace
      const entries = await fs.readdir(resolvedPath);
      const workspace = entries.find(e => e.endsWith('.xcworkspace'));
      if (workspace) {
        buildFile = path.join(resolvedPath, workspace);
        buildArgs = ['-workspace', workspace, '-list'];
        buildCommand = `xcodebuild -workspace ${shellQuote(workspace)} -list`;
      } else {
        warnings.push('No .xcworkspace found - CocoaPods may not be properly installed. Run "pod install".');
        // Fall back to .xcodeproj
        const xcodeproj = entries.find(e => e.endsWith('.xcodeproj'));
        if (xcodeproj) {
          buildFile = path.join(resolvedPath, xcodeproj);
          buildArgs = ['-project', xcodeproj, '-list'];
          buildCommand = `xcodebuild -project ${shellQuote(xcodeproj)} -list`;
        } else {
          errors.push('No .xcodeproj or .xcworkspace found');
          return { valid: false, errors, warnings: warnings.length > 0 ? warnings : undefined, buildCommand };
        }
      }
    } else {
      // SPM - use .xcodeproj
      const entries = await fs.readdir(resolvedPath);
      const xcodeproj = entries.find(e => e.endsWith('.xcodeproj'));
      if (xcodeproj) {
        buildFile = path.join(resolvedPath, xcodeproj);
        buildArgs = ['-project', xcodeproj, '-list'];
        buildCommand = `xcodebuild -project ${shellQuote(xcodeproj)} -list`;
      } else {
        errors.push('No .xcodeproj found');
        return { valid: false, errors, warnings: warnings.length > 0 ? warnings : undefined, buildCommand };
      }
    }

    // Run xcodebuild -list to verify project structure. xcodebuild may also resolve packages and
    // write Package.resolved inside the project, following symlinks (CWE-59).
    await assertBuildToolPathsContained(resolvedPath);
    try {
      const { stdout, stderr } = await execFileAsync('xcodebuild', buildArgs, {
        cwd: resolvedPath,
        env: toolEnvironment(),
        timeout: 30000
      }) as { stdout: string; stderr: string };

      if (stderr && !stdout) {
        warnings.push(`xcodebuild -list produced warnings: ${stderr.slice(0, 200)}`);
      }

      // For SPM, also try to resolve packages
      if (switchedTo === 'spm') {
        try {
          const xcodeprojName = path.basename(buildFile);
          await execFileAsync('xcodebuild', ['-project', xcodeprojName, '-resolvePackageDependencies'], {
            cwd: resolvedPath,
            env: toolEnvironment(),
            timeout: 60000
          });
        } catch (resolveError: any) {
          warnings.push(`Package resolution warning: ${resolveError.message?.slice(0, 200) || 'Unknown error'}`);
          // Don't fail validation for package resolution issues
        }
      }
      
      return {
        valid: true,
        warnings: warnings.length > 0 ? warnings : undefined,
        buildCommand: buildCommand
      };
    } catch (buildError: any) {
      errors.push(`Build validation failed: ${buildError.message?.slice(0, 300) || 'Unknown error'}`);
      return { valid: false, errors, warnings: warnings.length > 0 ? warnings : undefined, buildCommand };
    }
  } catch (error: any) {
    errors.push(`Validation error: ${error.message || 'Unknown error'}`);
    return { valid: false, errors, warnings: warnings.length > 0 ? warnings : undefined };
  }
}

/**
 * Generate rollback instructions
 */
export function generateRollbackInstructions(backups: BackupPaths): string {
  const instructions: string[] = [];
  
  instructions.push('To rollback the dependency switch:');
  
  if (backups.podfile) {
    instructions.push(`1. Restore Podfile: cp ${shellQuote(backups.podfile)} ${shellQuote(backups.podfile.replace(/\.backup\.[^/]+$/, ''))}`);
  }
  
  if (backups.pbxproj) {
    instructions.push(`2. Restore project.pbxproj: cp ${shellQuote(backups.pbxproj)} ${shellQuote(backups.pbxproj.replace(/\.backup\.[^/]+$/, ''))}`);
  }
  
  if (backups.podfile) {
    instructions.push('3. Run: pod install');
  }
  
  instructions.push('4. Open the project in Xcode and verify it builds correctly');
  
  return instructions.join('\n');
}


/**
 * Clean up backup files after successful switch
 */
export async function cleanupBackups(backups: BackupPaths): Promise<void> {
  const filesToClean = [backups.podfile, backups.pbxproj].filter((p): p is string => Boolean(p));
  
  for (const backupPath of filesToClean) {
    try {
      await fs.unlink(backupPath);
    } catch {
      // Ignore if file doesn't exist or can't be deleted
    }
  }
}
