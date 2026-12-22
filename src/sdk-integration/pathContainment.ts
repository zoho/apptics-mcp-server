/**
 * Filesystem containment helpers for SDK integration tools.
 *
 * The integration MCP tools are invoked against project directories whose contents
 * are NOT inherently trusted (e.g. cloned, generated, or agent-produced repositories).
 * Every generated file must land strictly inside the selected project directory. A
 * project must not be able to redirect a write outside its own tree by planting a
 * symbolic link at a write location (e.g. `<projectPath>/AppticsManager` -> `/somewhere/else`).
 *
 * `path.join(projectPath, ...)` alone does NOT guarantee containment: Node's fs APIs
 * follow symlinks, and `path.basename()` only strips directory traversal from the
 * filename — it does nothing about a symlinked containing directory. This module
 * canonicalizes the target through `realpath` and rejects anything that escapes the
 * project root (CWE-59 / CWE-22).
 */

import { constants as fsConstants } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import { MAX_SOURCE_FILE_BYTES } from './safeRead';

// O_NONBLOCK: opening a FIFO planted at a project path returns at once instead of blocking the
// server until a writer appears; the handle is then refused as not a regular file.
const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK } = fsConstants;

/** True when `child` is `root` itself or nested beneath it (lexical check on already-canonical paths). */
function isWithin(root: string, child: string): boolean {
  if (child === root) {
    return true;
  }
  const rel = path.relative(root, child);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Refuse a regular file that has more than one directory entry (a hardlink, CWE-62). */
async function assertNotHardLinked(canonicalPath: string): Promise<void> {
  const stats = await fs.lstat(canonicalPath);
  if (stats.isFile() && stats.nlink > 1) {
    throw new Error(
      `Refusing to use "${canonicalPath}": it is hard-linked to ${stats.nlink - 1} other path(s), ` +
        `which may be outside the selected project directory. Replace it with a regular copy.`
    );
  }
}

/** Same check on an already-open file: closes the gap between the path check and the open. */
async function assertHandleNotHardLinked(handle: fs.FileHandle, canonicalPath: string): Promise<void> {
  const stats = await handle.stat();
  if (stats.isFile() && stats.nlink > 1) {
    throw new Error(
      `Refusing to use "${canonicalPath}": it is hard-linked to ${stats.nlink - 1} other path(s), ` +
        `which may be outside the selected project directory. Replace it with a regular copy.`
    );
  }
}

/**
 * The open handle is the contained file that `canonicalPath` names right now (CWE-367).
 *
 * resolveContainedPath checked every directory in the path, and O_NOFOLLOW covers the last
 * component, but a directory in the path could still be swapped for a symlink between that check
 * and the open. So after the open, the path is resolved again: it must still lead inside the
 * project, to the same device and inode as the handle. A handle stays bound to the file it
 * opened, so once this passes, every later read or write through it reaches the verified file.
 *
 * @internal Exported for scripts/test-audit2-fixes.mjs.
 */
export async function assertHandleIsContainedFile(
  handle: fs.FileHandle,
  projectPath: string,
  canonicalPath: string
): Promise<void> {
  const realRoot = await fs.realpath(path.resolve(projectPath));
  const opened = await handle.stat();
  if (!opened.isFile()) {
    throw new Error(`Refusing to use "${canonicalPath}": it is not a regular file (a device, pipe, socket or directory).`);
  }
  const real = await fs.realpath(canonicalPath).catch(() => undefined);
  const current = real ? await fs.stat(real).catch(() => undefined) : undefined;
  if (!real || !current || !isWithin(realRoot, real) || current.dev !== opened.dev || current.ino !== opened.ino) {
    throw new Error(
      `Refusing to use "${canonicalPath}": the path changed while it was being opened. A directory in it ` +
        `may have been replaced by a link to a location outside the selected project directory.`
    );
  }
}

/**
 * Canonicalize a would-be write target and guarantee it stays inside `projectPath`,
 * refusing to follow any symlink that escapes the selected project directory.
 *
 * All symlinks in the already-existing portion of the path are resolved, so the
 * returned path is safe to `mkdir`/`writeFile`/`copyFile` against: a subsequent write
 * cannot traverse an escaping symlink. Not-yet-existing trailing segments are appended
 * to the canonical base and re-checked.
 *
 * @param projectPath The selected project root (the containment boundary). Must exist.
 * @param targetPath  The desired write path, absolute or relative to `projectPath`.
 * @returns A canonical absolute path guaranteed to be within the resolved project root.
 * @throws  If the target resolves outside the project root (e.g. via a symlink).
 */
/**
 * The project's folder named after a target, or undefined unless `targetName` names a direct
 * child folder that resolves inside the project. Target names come from the project file, so a
 * target named "../x" (or a folder linked outside) must not make a source scan read elsewhere.
 */
export async function targetFolderInProject(projectPath: string, targetName: string): Promise<string | undefined> {
  const folder = path.join(projectPath, targetName);
  const relative = path.relative(projectPath, folder);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || relative.includes(path.sep)) return undefined;
  try {
    const [realRoot, realFolder] = await Promise.all([fs.realpath(projectPath), fs.realpath(folder)]);
    const realRelative = path.relative(realRoot, realFolder);
    if (!realRelative || realRelative.startsWith('..') || path.isAbsolute(realRelative)) return undefined;
    if (!(await fs.stat(realFolder)).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  return folder;
}

export async function resolveContainedPath(
  projectPath: string,
  targetPath: string
): Promise<string> {
  const realRoot = await fs.realpath(path.resolve(projectPath));
  const absTarget = path.resolve(projectPath, targetPath);

  // Find the deepest ancestor of absTarget that already exists on disk.
  let existing = absTarget;
  const missingSegments: string[] = [];
  while (true) {
    try {
      await fs.lstat(existing);
      break;
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) {
        // Reached the filesystem root without finding an existing ancestor.
        break;
      }
      missingSegments.unshift(path.basename(existing));
      existing = parent;
    }
  }

  // Canonicalize the existing ancestor: this resolves EVERY symlink in the existing chain,
  // including a symlinked containing directory or a symlinked target file.
  let realExisting: string;
  try {
    realExisting = await fs.realpath(existing);
  } catch (error) {
    // A broken symlink: writing through it would create its (possibly outside) target.
    const link = await fs.readlink(existing).catch(() => undefined);
    if (link !== undefined) {
      throw new Error(
        `Refusing to follow a broken symlink in the selected project directory: ` +
          `"${existing}" points to "${link}", which does not exist.`
      );
    }
    throw error;
  }

  if (!isWithin(realRoot, realExisting)) {
    throw new Error(
      `Refusing to write outside the selected project directory. ` +
        `Path "${absTarget}" resolves to "${realExisting}", which is outside "${realRoot}". ` +
        `A symlink inside the project may be redirecting the write.`
    );
  }

  // A hardlink is not a symlink: realpath leaves it inside the project, yet it is the same inode as
  // a file elsewhere, so copying it out (a backup) leaks that file and writing it edits that file in
  // place. A project file the tools touch never legitimately has a second name.
  if (missingSegments.length === 0) {
    await assertNotHardLinked(realExisting);
  }

  // Rebuild the full target from the canonical base plus the not-yet-created segments.
  const safeTarget =
    missingSegments.length > 0 ? path.join(realExisting, ...missingSegments) : realExisting;

  if (!isWithin(realRoot, safeTarget)) {
    throw new Error(
      `Refusing to write outside the selected project directory: ` +
        `"${safeTarget}" is outside "${realRoot}".`
    );
  }

  return safeTarget;
}

/*
 * Project file I/O. Every read, write and copy of a project file goes through these, so a new
 * call site is contained by default instead of depending on each caller remembering the check.
 * The path is canonicalized by resolveContainedPath (no symlink in it escapes the project), and
 * the file is then opened with O_NOFOLLOW, so a symlink swapped in at the final component
 * between the check and the open is refused instead of followed.
 */

/** Refuses a file larger than `maxBytes` before any of it is read (a huge file would exhaust the heap). */
async function assertHandleSizeAtMost(handle: fs.FileHandle, file: string, maxBytes: number): Promise<void> {
  const { size } = await handle.stat();
  if (size > maxBytes) {
    throw new Error(
      `Refusing to read ${JSON.stringify(file)}: it is ${size} bytes, more than the ${maxBytes} this tool reads.`
    );
  }
}

/** Read a project file as UTF-8. Throws if it resolves outside `projectPath` or is larger than `maxBytes`. */
export async function readContainedFile(
  projectPath: string,
  targetPath: string,
  maxBytes = MAX_SOURCE_FILE_BYTES
): Promise<string> {
  const safe = await resolveContainedPath(projectPath, targetPath);
  const handle = await fs.open(safe, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    await assertHandleIsContainedFile(handle, projectPath, safe);
    await assertHandleNotHardLinked(handle, safe);
    await assertHandleSizeAtMost(handle, safe, maxBytes);
    return await handle.readFile('utf-8');
  } finally {
    await handle.close();
  }
}

/** Create or replace a project file. Throws if it resolves outside `projectPath`. Returns the canonical path. */
export async function writeContainedFile(
  projectPath: string,
  targetPath: string,
  content: string | Uint8Array,
  mode = 0o644
): Promise<string> {
  const safe = await resolveContainedPath(projectPath, targetPath);
  // Opened without O_TRUNC: a file that turns out to be hard-linked is refused before any byte of
  // it (or of the file it shares an inode with) is lost; it is truncated only after the check.
  const handle = await fs.open(safe, O_WRONLY | O_CREAT | O_NOFOLLOW | O_NONBLOCK, mode);
  try {
    await assertHandleIsContainedFile(handle, projectPath, safe);
    await assertHandleNotHardLinked(handle, safe);
    await handle.truncate(0);
    await handle.writeFile(content);
  } finally {
    await handle.close();
  }
  return safe;
}

/**
 * Copy one project file to a NEW project path (e.g. a backup). Both ends must resolve inside
 * `projectPath`; the destination must not exist yet (O_EXCL), so a path planted in advance,
 * symlink or not, is never written through. Returns the canonical destination.
 */
export async function copyContainedFile(
  projectPath: string,
  sourcePath: string,
  destPath: string,
  maxBytes = MAX_SOURCE_FILE_BYTES
): Promise<string> {
  const safeSource = await resolveContainedPath(projectPath, sourcePath);
  const safeDest = await resolveContainedPath(projectPath, destPath);
  const input = await fs.open(safeSource, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    await assertHandleIsContainedFile(input, projectPath, safeSource);
    await assertHandleNotHardLinked(input, safeSource);
    await assertHandleSizeAtMost(input, safeSource, maxBytes);
    const data = await input.readFile();
    const output = await fs.open(safeDest, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_NONBLOCK, 0o644);
    try {
      await assertHandleIsContainedFile(output, projectPath, safeDest);
      await output.writeFile(data);
    } finally {
      await output.close();
    }
  } finally {
    await input.close();
  }
  return safeDest;
}

/**
 * Pre-flight for tools that write into the project themselves (`pod install`, `xcodebuild`, the
 * Ruby xcodeproj scripts): those follow symlinks and do not go through the helpers above, so the
 * paths they write are checked before they run. Covers the Podfile, Podfile.lock, the whole Pods/
 * tree, every .xcodeproj / .xcworkspace at the project root and the files Xcode and SwiftPM write
 * inside them. Throws on the first path that resolves outside `projectPath` or is hard-linked.
 */
export async function assertBuildToolPathsContained(projectPath: string): Promise<void> {
  const root = path.resolve(projectPath);
  const candidates = ['Podfile', 'Podfile.lock', 'Pods'];
  const entries = await fs.readdir(root).catch(() => [] as string[]);
  for (const name of entries) {
    if (name.endsWith('.xcodeproj')) {
      candidates.push(
        name,
        path.join(name, 'project.pbxproj'),
        path.join(name, 'project.xcworkspace'),
        path.join(name, 'project.xcworkspace', 'xcshareddata'),
        path.join(name, 'project.xcworkspace', 'xcshareddata', 'swiftpm'),
        path.join(name, 'project.xcworkspace', 'xcshareddata', 'swiftpm', 'Package.resolved'),
        path.join(name, 'xcshareddata')
      );
    } else if (name.endsWith('.xcworkspace')) {
      candidates.push(
        name,
        path.join(name, 'contents.xcworkspacedata'),
        path.join(name, 'xcshareddata'),
        path.join(name, 'xcshareddata', 'swiftpm', 'Package.resolved')
      );
    }
  }
  for (const relative of candidates) {
    const exists = await fs.lstat(path.join(root, relative)).then(() => true, () => false);
    if (exists) {
      await resolveContainedPath(root, relative);
    }
  }
  // pod install deletes and recreates Pods/ (and its entries named in Manifest.lock) and rewrites
  // Podfile.lock. Through a symlink that stays inside the project those would hit the link's
  // target, such as the app's sources or the project folder itself, so neither may be a link.
  for (const name of ['Pods', 'Podfile.lock']) {
    const stats = await fs.lstat(path.join(root, name)).catch(() => undefined);
    if (stats?.isSymbolicLink()) {
      throw new Error(
        `Refusing to run: ${name} in the project is a symlink. CocoaPods deletes and rewrites ${name}, which ` +
          'would reach whatever the link points to. Replace it with a regular ' +
          `${name === 'Pods' ? 'folder (or delete it; pod install recreates it)' : 'file'}.`
      );
    }
  }
  for (const name of entries) {
    if (name.endsWith('.xcodeproj') || name.endsWith('.xcworkspace')) {
      await assertBundleTreeContained(root, name);
    }
  }
  await assertPodsTreeContained(root);
}

/**
 * xcodebuild and SwiftPM write deep inside a project or workspace bundle (xcshareddata/swiftpm/
 * configuration, Package.resolved, xcuserdata) and follow any symlink on the way, including one
 * whose target does not exist yet (they create it). So every symlink in the bundle must resolve
 * inside the project; a broken one is refused, since its target may be created outside.
 */
async function assertBundleTreeContained(root: string, bundleName: string): Promise<void> {
  const realRoot = await fs.realpath(root);
  const bundle = path.join(root, bundleName);
  const stats = await fs.lstat(bundle).catch(() => undefined);
  if (!stats || !stats.isDirectory()) return; // absent, or a symlink already checked by the caller
  const stack: string[] = [bundle];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isSymbolicLink()) {
        const target = await fs.realpath(full).catch(() => undefined);
        if (target !== undefined && isWithin(realRoot, target)) continue;
        throw new Error(
          `Refusing to run a build tool: "${path.relative(root, full)}" is a symlink ` +
            `${target ? `resolving outside the selected project directory ("${target}")` : 'whose target does not exist'}, ` +
            `and xcodebuild would write through it. Replace it with a regular file or folder.`
        );
      }
    }
  }
}

/** Pods/ folders whose files `pod install` rewrites in place (generated xcconfigs, project, manifests). */
const PODS_GENERATED_DIRS = ['Target Support Files', 'Pods.xcodeproj', 'Local Podspecs', 'Headers'];

/**
 * `pod install` writes deep inside Pods/ (Target Support Files/Pods-App/*.xcconfig, Pods.xcodeproj,
 * Headers, Manifest.lock) and follows any symlink on the way, so the whole tree is checked, not
 * just its first level: every symlink must resolve inside the project, and a generated file must
 * not be a hardlink. CocoaPods' own header links for a development pod (`:path` outside the
 * project) are file links under Pods/Headers, which it deletes and recreates, so those are allowed.
 */
async function assertPodsTreeContained(root: string): Promise<void> {
  const realRoot = await fs.realpath(root);
  const podsDir = path.join(root, 'Pods');
  const podsStats = await fs.lstat(podsDir).catch(() => undefined);
  if (!podsStats || !podsStats.isDirectory()) return; // absent, or a symlink already checked above

  const stack: string[] = [podsDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const relative = path.relative(podsDir, full);
      const topLevel = relative.split(path.sep)[0] ?? '';
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isSymbolicLink()) {
        const target = await fs.realpath(full).catch(() => undefined);
        const inside = target !== undefined && isWithin(realRoot, target);
        if (inside) continue;
        const isFile = target !== undefined && (await fs.stat(target).then((st) => st.isFile(), () => false));
        if (topLevel === 'Headers' && isFile) continue;
        throw new Error(
          `Refusing to run a build tool: "${path.join('Pods', relative)}" is a symlink resolving outside the selected ` +
            `project directory${target ? ` ("${target}")` : ' (broken link)'}, and pod install would write through it.`
        );
      } else if (entry.isFile() && (PODS_GENERATED_DIRS.includes(topLevel) || relative === 'Manifest.lock')) {
        await assertNotHardLinked(full);
      }
    }
  }
}
