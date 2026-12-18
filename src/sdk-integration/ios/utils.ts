/**
 * Shared utilities for iOS SDK integration
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import xcode from 'xcode';
import { resolveContainedPath, writeContainedFile } from '../pathContainment';
import { readWholeRegularFileText } from '../safeRead';

// The xcode package's own parser (the module its parseSync uses); it has no typings of its own.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const pbxprojParser: { parse(text: string): any } = require('xcode/lib/parser/pbxproj');

/** Largest project.pbxproj opened (the biggest real ones are a few MB). */
/**
 * The pbxproj is parsed in-process and the parser needs about 80-110x the file's size in memory
 * (16 MiB of padding: ~1.7 GB, ~4 s); 64 MiB exhausted the heap and killed the server.
 */
export const MAX_PBXPROJ_BYTES = 16 * 1024 * 1024;

/**
 * The pbxproj text with every unquoted all-digit value that a number cannot hold exactly quoted:
 * the xcode parser reads `0042` as the number 42 and `20261217093000123456` as a rounded double, and
 * saving writes those back, silently changing CURRENT_PROJECT_VERSION, LastUpgradeCheck and the
 * like. Quoted, the value survives as the same string (Xcode reads both forms alike). Text inside
 * quoted strings and comments is left alone.
 */
export function protectDigitStrings(text: string): string {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i]!;
    if (ch === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      out += text.slice(i, stop);
      i = stop;
    } else if (ch === '/' && text[i + 1] === '/') {
      const end = text.indexOf('\n', i);
      const stop = end === -1 ? n : end;
      out += text.slice(i, stop);
      i = stop;
    } else if (/[A-Za-z0-9_$.\/:-]/.test(ch)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_$.\/:-]/.test(text[j]!)) j++;
      const token = text.slice(i, j);
      const lossy = /^\d+$/.test(token) && ((token.length > 1 && token.startsWith('0')) || !Number.isSafeInteger(Number(token)));
      out += lossy ? `"${token}"` : token;
      i = j;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

export interface ParsedXcodeProject {
  project: any;
  objects: any;
  save(): Promise<void>;
}

/**
 * Generate a 24-character hex ID for Xcode project entries
 */
export function genId(): string {
  return Array.from({ length: 24 }, () => 
    '0123456789ABCDEF'[Math.floor(Math.random() * 16)]
  ).join('');
}

/**
 * Find the project.pbxproj file in the given project path
 */
export async function findPbxprojFile(projectPath: string): Promise<string> {
  // Check if projectPath is already pointing to project.pbxproj
  // Containment boundary for a path given down to the .xcodeproj or the pbxproj itself is the
  // folder that holds the .xcodeproj (CWE-59: neither may be a symlink escaping it).
  if (projectPath.endsWith('project.pbxproj')) {
    const stats = await fs.stat(projectPath).catch(() => null);
    if (stats?.isFile()) {
      const xcodeprojDir = path.dirname(path.resolve(projectPath));
      return resolveContainedPath(path.dirname(xcodeprojDir), path.join(path.basename(xcodeprojDir), 'project.pbxproj'));
    }
  }

  // Check if projectPath is already a .xcodeproj directory
  if (projectPath.endsWith('.xcodeproj')) {
    const pbxprojPath = path.join(projectPath, 'project.pbxproj');
    const stats = await fs.stat(pbxprojPath).catch(() => null);
    if (stats?.isFile()) {
      const xcodeprojDir = path.resolve(projectPath);
      return resolveContainedPath(path.dirname(xcodeprojDir), path.join(path.basename(xcodeprojDir), 'project.pbxproj'));
    }
    // If it's a .xcodeproj directory but project.pbxproj doesn't exist, go up one level
    projectPath = path.dirname(projectPath);
  }
  
  const entries = await fs.readdir(projectPath);
  const xcodeproj = entries.find(f => f.endsWith('.xcodeproj'));

  if (!xcodeproj) {
    throw new Error(`No .xcodeproj found under ${projectPath}`);
  }

  // Containment guard: refuse a .xcodeproj that is a symlink escaping the project directory,
  // so pbxproj writes and Ruby xcodeproj operations cannot be redirected outside (CWE-59).
  return resolveContainedPath(projectPath, path.join(xcodeproj, 'project.pbxproj'));
}

/**
 * Check if a file exists
 */
export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Open and parse an Xcode project file
 */
export async function openProject(pbxprojPath: string): Promise<ParsedXcodeProject> {
  const project = xcode.project(pbxprojPath);
  // Parsed in this process. The library's async parse() forks a `node` child that inherits the
  // server's whole environment (the Apptics credentials, and NODE_OPTIONS from an opened folder's
  // .env, which every fork honours), so it is never used. The file must be a regular file: a
  // project.pbxproj that links to a FIFO or /dev/fd/0 would otherwise block the server.
  const text = await readWholeRegularFileText(pbxprojPath, 'Xcode project file', MAX_PBXPROJ_BYTES);
  try {
    project.hash = pbxprojParser.parse(protectDigitStrings(text));
  } catch (err) {
    throw err instanceof Error ? err : new Error('Failed to parse Xcode project');
  }

  const objects = project.hash.project.objects;

  return {
    project,
    objects,
    async save() {
      const serialized = project.writeSync();
      // Contained to the folder holding the .xcodeproj, opened with O_NOFOLLOW (CWE-59).
      await writeContainedFile(path.dirname(path.dirname(path.resolve(pbxprojPath))), pbxprojPath, serialized);
    }
  };
}

/**
 * Get native targets from an Xcode project
 */
/**
 * A pbxproj string value as the text it stands for. The xcode parser keeps the quotes of quoted
 * values (`name = "Old Swift App";` reads as `"Old Swift App"` with the quotes), so a name with a
 * space or other special character must be unquoted before it is given to xcodebuild, Ruby or a
 * Podfile.
 */
export function pbxprojStringValue(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\(.)/g, (_m, ch: string) => (ch === 'n' ? '\n' : ch === 't' ? '\t' : ch));
  }
  return value;
}

const APPLICATION_PRODUCT_TYPE = 'com.apple.product-type.application';

/**
 * True for an app target (productType com.apple.product-type.application). App extensions
 * (widgets, notification service, intents), test bundles, frameworks and watch/iMessage stubs
 * are not: they cannot run the Apptics app initialization (it is unavailable in extensions)
 * and must not get the AppticsManager wrapper or the main SDK product by default.
 */
export function isApplicationTarget(target: any): boolean {
  return typeof target?.productType === 'string' && pbxprojStringValue(target.productType) === APPLICATION_PRODUCT_TYPE;
}

/**
 * Names of the targets that "all targets" means for SDK integration: the app targets, or every
 * native target when the project has no app target.
 */
export function getIntegrationTargetNames(project: any): string[] {
  const targets = getNativeTargets(project);
  const apps = targets.filter((t) => isApplicationTarget(t.target));
  return (apps.length > 0 ? apps : targets).map((t) => t.name);
}

export function getNativeTargets(project: any): Array<{ id: string; name: string; target: any }> {
  const section = project.pbxNativeTargetSection();
  const results: Array<{ id: string; name: string; target: any }> = [];

  Object.entries(section).forEach(([key, value]) => {
    if (!key.endsWith('_comment') && value && typeof value === 'object') {
      const target: any = value;
      const rawName = target.name ?? target.productName;
      const name = typeof rawName === 'string' ? pbxprojStringValue(rawName) : rawName;
      if (typeof name === 'string' && name.length > 0) {
        results.push({ id: key, name, target });
      }
    }
  });

  return results;
}

