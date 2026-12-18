import * as fs from 'fs/promises';
import { RUBY_QUOTE_GROUP_SOURCE_TREES } from './buildScriptPhase';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { toolEnvironment } from '../toolEnvironment';
import { linkFileToXcodeProject } from './universalFileLinker';
import { fileExists, findPbxprojFile } from './utils';
import { readContainedFile, resolveContainedPath, writeContainedFile } from '../pathContainment';
import { normalizeTargets } from './pbxprojUtils';
import type { Dirent } from 'fs';
import { isRegularFile, readRegularFileText, readWholeRegularFile } from '../safeRead';
import { isFileSystemSyncedProject } from './xcodeProjectParser';
import { lastTopLevelImportIndex, maskCommentsAndStrings } from './entryInjection';
import {
  APPTICS_MANAGER_PLACEHOLDER_IMPORTS,
  APPTICS_MANAGER_PLACEHOLDER_EXTENSIONS,
  getOptionalModules,
  buildManagerOptionalImports,
  buildManagerOptionalExtensions,
} from './appticsOptionalModules';

const APPTICS_MANAGER_FOLDER = 'AppticsManager';
const APPTICS_MANAGER_FILENAME = 'AppticsManager.swift';
const APPTICS_MANAGER_TEMPLATE = `import Foundation
import Apptics
import AppticsEventTracker
${APPTICS_MANAGER_PLACEHOLDER_IMPORTS}

public enum AppticsEventGroup: String {
    case general = "general"
    case lifecycle = "appLifecycle"
    case engagement = "userEngagement"
    case retention = "userRetention"

    public static func custom(_ name: String) -> AppticsEventGroup {
        return AppticsEventGroup(rawValue: name) ?? .general
    }
}

public struct AppticsEventDescriptor {
    public let name: String
    public let group: AppticsEventGroup

    public init(name: String, group: AppticsEventGroup = .general) {
        self.name = name
        self.group = group
    }
}

public final class AppticsManager {
    public static let shared = AppticsManager()
    private var isInitialized = false

    private init() {}

    @discardableResult
    public func configure(
        verbose: Bool = true,
        configuration: ((AppticsConfig) -> Void)? = nil
    ) -> Bool {
        guard !isInitialized else { return false }

        configuration?(AppticsConfig.default)
        Apptics.initialize(withVerbose: verbose)
        isInitialized = true
        return true
    }

    public func track(
        _ event: AppticsEventDescriptor,
        properties: [String: Any]? = nil
    ) {
        guard ensureInitialized() else { return }

        if let properties {
            APEvent.trackEvent(
                event.name,
                andGroupName: event.group.rawValue, withProperties: properties
            )
        } else {
            APEvent.trackEvent(
                event.name,
                andGroupName: event.group.rawValue, withProperties: [:]
            )
        }
    }

    public func track(
        _ name: String,
        group: AppticsEventGroup = .general,
        properties: [String: Any]? = nil
    ) {
        let descriptor = AppticsEventDescriptor(name: name, group: group)
        track(descriptor, properties: properties)
    }

    private func ensureInitialized() -> Bool {
        guard isInitialized else {
        #if DEBUG
            print("AppticsManager warning: configure() was not called before tracking.")
        #endif
            return false
        }
        return true
    }
}

${APPTICS_MANAGER_PLACEHOLDER_EXTENSIONS}

public enum AnalyticsEvents {
    public static let appLaunched = AppticsEventDescriptor(
        name: "appLaunched",
        group: .lifecycle
    )

    public static let onboardingCompleted = AppticsEventDescriptor(
        name: "onboardingCompleted",
        group: .engagement
    )

    public static func trackAppLaunch(source: String) {
        AppticsManager.shared.track(
            appLaunched,
            properties: ["source": source]
        )
    }

    public static func trackOnboardingCompleted(stepCount: Int) {
        AppticsManager.shared.track(
            onboardingCompleted,
            properties: ["steps": stepCount]
        )
    }

    // Extend this namespace with your domain-specific analytics helpers.
}
`;

/**
 * Suggested snippet when Apptics is already initialized directly (e.g. Apptics.initialize(withVerbose:))
 * and we skip creating AppticsManager. User can copy this as a good-practice wrapper if they want.
 */
export const APPTICS_MANAGER_SUGGESTION_SNIPPET = `
// Optional: Use an AppticsManager wrapper for a single place to configure and track events.
// 1. Create a new file AppticsManager/AppticsManager.swift in your project.
// 2. Replace your existing Apptics.initialize(withVerbose: true) with:
//    AppticsManager.shared.configure(verbose: true)
// 3. Add AppticsManager.swift to your app target in Xcode.

import Foundation
import Apptics
import AppticsEventTracker

public final class AppticsManager {
    public static let shared = AppticsManager()
    private var isInitialized = false
    private init() {}

    @discardableResult
    public func configure(verbose: Bool = true, configuration: ((AppticsConfig) -> Void)? = nil) -> Bool {
        guard !isInitialized else { return false }
        configuration?(AppticsConfig.default)
        Apptics.initialize(withVerbose: verbose)
        isInitialized = true
        return true
    }
}
`;

export async function addAppticsConfigFile(params: {
  projectPath: string;
  configFileSource: string;
  configFileName?: string;
  addToAllTargets?: boolean;
  targetNames?: string[];
  /** What the config must match (the selected app, the API's domain); its values are always checked. */
  expectation?: AppticsConfigExpectation;
}) {
  const {
    projectPath,
    configFileSource,
    configFileName = 'apptics-config.plist',
    addToAllTargets = true,
    targetNames,
    expectation = {}
  } = params;

  // Canonicalize the destination and refuse to follow symlinks that escape the project.
  const destPath = await resolveContainedPath(projectPath, configFileName);

  try {
    if (await isSameFile(configFileSource, destPath)) {
      // Used in place: still an Apptics config with safe values (the SDK's build script reads it).
      await assertAppticsConfigFile(destPath, expectation, `the project's ${configFileName}`);
    } else {
      await copyAppticsConfig(configFileSource, projectPath, destPath, expectation);
    }

    // Linked per target: each target that does not yet bundle a file of this name gets it, so a
    // second target integrated later is linked too and no target bundles it twice.
    const linked = await linkConfigFileAsResource(projectPath, configFileName, targetNames);

    return {
      success: true,
      configFilePath: destPath,
      targetsUpdated: linked,
      message: linked.length > 0
        ? 'Config file added and linked to Xcode project successfully'
        : 'Config file already bundled by every target, nothing to link'
    };
  } catch (error: any) {
    throw new Error(`Failed to add config file: ${error.message}`);
  }
}

async function linkConfigFileAsResource(
  projectPath: string,
  configFileName: string,
  targetNames?: string[]
): Promise<string[]> {
  const pbxprojPath = await findPbxprojFile(projectPath);
  const xcodeprojPath = path.dirname(pbxprojPath);
  
  // Use Ruby xcodeproj to link config file specifically to Resources build phase
  const targetArgs = targetNames && targetNames.length > 0 ? targetNames : [];
  const script = `
    require 'xcodeproj'
    require 'json'
    ${RUBY_QUOTE_GROUP_SOURCE_TREES}
    proj_path = ARGV.shift
    file_name = ARGV.shift
    targets = ARGV
    
    project = Xcodeproj::Project.open(proj_path)
    main_group = project.main_group

    wanted = if targets.length > 0
      targets.map { |tname| project.targets.find { |t| t.name == tname } }.compact
    else
      project.targets
    end
    wanted = wanted.select { |t| t.respond_to?(:resources_build_phase) }
    # A target already bundles the config if any of its resources has this file name (from
    # whichever group): adding a second one would make Xcode copy two files to one place.
    missing = wanted.reject do |tgt|
      tgt.resources_build_phase.files_references.compact.any? do |ref|
        File.basename(ref.path.to_s) == file_name || ref.display_name == file_name
      end
    end
    if missing.empty?
      puts 'LINKED:[]'
      exit 0
    end

    # Find or create file reference in main group (project root)
    file_ref = main_group.files.find { |f| f.path == file_name || f.display_name == file_name }
    unless file_ref
      file_ref = main_group.new_file(file_name)
      file_ref.source_tree = '<group>' if file_ref.source_tree.nil? || file_ref.source_tree.to_s != '<group>'
    end
    # Add to Resources build phase (not Sources)
    missing.each { |tgt| tgt.resources_build_phase.add_file_reference(file_ref) }

    project.save
    puts "LINKED:#{JSON.generate(missing.map(&:name))}"
    
    # Fix any unquoted sourceTree values
    pbxproj_path = File.join(proj_path, 'project.pbxproj')
    content = File.read(pbxproj_path)
    fixed = quote_group_source_trees(content)
    File.write(pbxproj_path, fixed) if fixed != content
  `;
  
  const { stdout } = await execFileAsync('ruby', ['-e', script, xcodeprojPath, configFileName, ...targetArgs], {
    cwd: projectPath,
    env: toolEnvironment(),
    maxBuffer: 5 * 1024 * 1024
  });
  const line = String(stdout).split('\n').find((l) => l.startsWith('LINKED:'));
  try {
    const names: unknown = JSON.parse(line ? line.slice('LINKED:'.length) : '[]');
    return Array.isArray(names) ? names.map(String) : [];
  } catch {
    return [];
  }
}

export async function addAppticsManagerWrapper(params: {
  projectPath: string;
  targetName?: string;
  targetNames?: string[];
  outputPath?: string;
  overwrite?: boolean;
  spmProductName?: string;
  /** Optional module ids (e.g. remoteConfig, feedbackKit). Fills placeholders and adds module-specific extensions. */
  optionalModuleIds?: string[];
  // When true, do not attempt pbxproj linking (useful for fs-synced projects to avoid corruption).
  skipProjectLink?: boolean;
}) {
  const {
    projectPath,
    targetName,
    targetNames,
    outputPath,
    overwrite = false,
    spmProductName,
    optionalModuleIds,
    skipProjectLink
  } = params;
  try {
    const usesFsSync = await isFileSystemSyncedProject(projectPath);
    const normalizedTargets = await normalizeTargets(projectPath, targetName, targetNames);

      const folderRelativeToProject = APPTICS_MANAGER_FOLDER;

      const effectiveFileName = outputPath
        ? path.basename(outputPath)
        : APPTICS_MANAGER_FILENAME;

      // Canonicalize the manager path and refuse to follow symlinks (e.g. a symlinked
      // `AppticsManager` directory) that would redirect the write outside the project.
      const existingManagerPath = await resolveContainedPath(
        projectPath,
        path.join(folderRelativeToProject, effectiveFileName)
      );
      const managerExists = await fileExists(existingManagerPath);

      let managerTemplate = APPTICS_MANAGER_TEMPLATE;
      // Always keep `import Apptics` - AppticsConfig and Apptics.initialize are in the Apptics module.
      // When using SPM with AppticsAnalytics, that product brings in Apptics as a dependency.
      const optionalIds = optionalModuleIds ?? [];
      const optionalImports = buildManagerOptionalImports(optionalIds);
      const optionalExtensions = buildManagerOptionalExtensions(optionalIds);
      managerTemplate = managerTemplate
        .replace(APPTICS_MANAGER_PLACEHOLDER_IMPORTS, optionalImports)
        .replace(APPTICS_MANAGER_PLACEHOLDER_EXTENSIONS, optionalExtensions);

    if (!managerExists && !outputPath) {
      // The team may have moved the manager (e.g. into the app's synced folder): update that one.
      // A second AppticsManager would not compile ("Multiple commands produce ...").
      const moved = await findMovedAppticsManager(projectPath);
      if (moved) {
        const existing = await readContainedFile(projectPath, moved);
        const updated = overwrite ? managerTemplate : mergeManagerOptionalModules(existing, optionalIds);
        if (updated !== existing) await writeContainedFile(projectPath, moved, updated);
        return {
          success: true,
          skipped: false,
          filePath: moved,
          addedToProject: true,
          message: `Existing Apptics manager at ${path.relative(projectPath, moved)} used (not created again)`
        };
      }
    }

    await fs.mkdir(path.dirname(existingManagerPath), { recursive: true });
    // An existing manager is the developer's file (the template invites them to extend it), so it
    // is replaced only on overwrite. Adding optional modules to it only adds what is missing: the
    // module imports and extension blocks, never rewriting what is already there.
    let managerContent = managerTemplate;
    if (managerExists && !overwrite) {
      const existing = await readContainedFile(projectPath, existingManagerPath);
      managerContent = mergeManagerOptionalModules(existing, optionalIds);
      if (managerContent !== existing) {
        await writeContainedFile(projectPath, existingManagerPath, managerContent);
      }
    } else {
      await writeContainedFile(projectPath, existingManagerPath, managerContent);
    }

    const shouldLink = !skipProjectLink;
    if (!shouldLink) {
      return {
        success: true,
        skipped: false,
        filePath: existingManagerPath,
        addedToProject: false,
        message: 'Apptics manager written to disk (linking skipped)'
      };
      }

      const linkerParams: Parameters<typeof linkFileToXcodeProject>[0] = {
        projectPath,
        fileName: effectiveFileName,
        fileContent: managerTemplate,
        folderRelativeToProject,
        overwrite
      };
      if (managerExists && !overwrite) {
        linkerParams.fileContent = managerContent;
        linkerParams.overwrite = true;
      }

      if (normalizedTargets.length > 0) {
        linkerParams.targets = normalizedTargets;
      }
    try {
      const targetPath = usesFsSync
        ? await linkAppticsManagerWithXcodeproj(
            projectPath,
            folderRelativeToProject,
            effectiveFileName,
            normalizedTargets
          )
        : await linkFileToXcodeProject(linkerParams);

      return {
        success: true,
        skipped: false,
        filePath: targetPath,
        addedToProject: true,
        message: 'Apptics manager file created and linked to Xcode project'
      };
    } catch (err) {
      // Fallback: keep the file on disk even if linking fails (the content decided above, so an
      // existing manager is never replaced by the template here).
      await fs.mkdir(path.dirname(existingManagerPath), { recursive: true });
      await writeContainedFile(projectPath, existingManagerPath, managerContent);
      return {
        success: true,
        skipped: false,
        filePath: existingManagerPath,
        addedToProject: false,
        message: `Apptics manager written to disk (link failed: ${(err as Error).message})`
      };
    }
  } catch (error: any) {
    throw new Error(`Failed to add Apptics manager file: ${error.message}`);
  }
}

const execFileAsync = promisify(execFile);

/** Folders never searched for the team's AppticsManager: build output and third-party code. */
const MANAGER_SEARCH_SKIP = new Set([
  'Pods', 'build', 'DerivedData', '.build', 'SourcePackages', 'Carthage', 'node_modules', '.git',
  'vendor', 'Vendor', 'ThirdParty', 'third_party', '.swiftpm', 'xcuserdata'
]);
const MANAGER_SEARCH_MAX_DEPTH = 8;

/**
 * An AppticsManager the team moved elsewhere in the project: a Swift file named
 * AppticsManager*.swift whose code (not a comment) declares `class AppticsManager`. Directory
 * symlinks are not followed.
 */
async function findMovedAppticsManager(projectPath: string): Promise<string | undefined> {
  const queue: Array<{ dir: string; depth: number }> = [{ dir: projectPath, depth: 0 }];
  while (queue.length > 0) {
    const { dir, depth } = queue.shift()!;
    let entries: Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (
          depth < MANAGER_SEARCH_MAX_DEPTH &&
          !MANAGER_SEARCH_SKIP.has(entry.name) &&
          !/\.(xcodeproj|xcworkspace|xcassets|bundle|framework|xcframework|app)$/.test(entry.name)
        ) {
          queue.push({ dir: full, depth: depth + 1 });
        }
      } else if (entry.isFile() && /^AppticsManager.*\.swift$/i.test(entry.name)) {
        const text = await readRegularFileText(full);
        if (text && /\bclass\s+AppticsManager\b/.test(maskCommentsAndStrings(text))) return full;
      }
    }
  }
  return undefined;
}

/**
 * `existing` AppticsManager.swift with the imports and extension blocks of `optionalIds` that it
 * lacks added (imports after its last top-level import, blocks at the end). A block counts as
 * present when the file already declares the first function the block declares (or contains its
 * first comment line, for blocks without a function). Nothing else in the file changes.
 */
export function mergeManagerOptionalModules(existing: string, optionalIds: readonly string[]): string {
  if (optionalIds.length === 0) return existing;
  const modules = getOptionalModules([...optionalIds]);
  const lines = existing.split('\n');
  // Presence is decided on code only: an import or function in a comment or string does not count.
  const codeLines = maskCommentsAndStrings(existing).split('\n');
  const missingImports = modules
    .map((m) => m.managerImportSwift)
    .filter((line): line is string => Boolean(line))
    .filter((line) => !codeLines.some((l) => l.trim() === line.trim()));
  if (missingImports.length > 0) {
    lines.splice(lastTopLevelImportIndex(lines, 'swift') + 1, 0, ...missingImports);
  }
  let merged = lines.join('\n');
  const mergedCode = maskCommentsAndStrings(merged);
  const missingBlocks = modules
    .map((m) => m.managerExtensionSwift)
    .filter((block): block is string => Boolean(block))
    .filter((block) => {
      const fn = /func\s+(\w+)/.exec(block)?.[1];
      if (fn) return !new RegExp(`func\\s+${fn}\\b`).test(mergedCode);
      const marker = block.split('\n').map((l) => l.trim()).find((l) => l.startsWith('//'));
      return marker ? !merged.includes(marker) : !merged.includes(block.trim());
    });
  if (missingBlocks.length > 0) {
    merged = `${merged.trimEnd()}\n\n${missingBlocks.join('\n\n')}\n`;
  }
  return merged;
}

/** Keys every Apptics config property list carries. */
const APPTICS_CONFIG_KEYS = ['API_KEY', 'BUNDLE_ID', 'SERVER_URL'];

/**
 * Copy an Apptics config into the project. `source` comes from the tool input and may name any
 * file, so it is copied only if it really is an Apptics config: a property list whose
 * API_KEY, BUNDLE_ID and SERVER_URL are non-empty strings. Anything else (e.g. a private key)
 * is refused instead of being copied into the project. The destination is contained (CWE-59).
 */
/** Largest Apptics config accepted from the API (real ones are a few hundred bytes). */
const MAX_DOWNLOADED_CONFIG_BYTES = 256 * 1024;

/**
 * A property list (a file, or text plutil reads from stdin) as JSON values, or undefined unless it
 * is a dictionary of strings, numbers, booleans, arrays and dictionaries. `plutil -convert json`
 * refuses <data> and <date> values, which matters: `plutil -extract raw` prints a <data> value as
 * base64 (which passes every pattern below), while the SDK's scripts read the same key with
 * PlistBuddy, which prints the raw bytes into their Ruby one-liners.
 */
function plistObject(input: { file: string } | { text: string }): Promise<Record<string, unknown> | undefined> {
  return new Promise((resolve) => {
    const source = 'file' in input ? input.file : '-';
    const child = execFile(
      'plutil',
      ['-convert', 'json', '-o', '-', source],
      { env: toolEnvironment(), timeout: 10000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error) return resolve(undefined);
        try {
          const parsed: unknown = JSON.parse(String(stdout));
          resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined);
        } catch {
          resolve(undefined);
        }
      }
    );
    child.stdin?.on('error', () => undefined);
    child.stdin?.end('text' in input ? input.text : undefined);
  });
}

/** The Apptics config given as text, as JSON values (see `plistObject`). */
export function readAppticsConfigText(content: string): Promise<Record<string, unknown> | undefined> {
  return plistObject({ text: content });
}

/** The Apptics config at `file` as JSON values, or undefined unless it is a regular file holding such a property list. */
export async function readAppticsConfigFile(file: string): Promise<Record<string, unknown> | undefined> {
  // plutil would block on a FIFO (or a link to /dev/fd/0).
  if (!(await isRegularFile(file))) return undefined;
  return plistObject({ file });
}

/** What the config must match: the app the user selected and the Apptics API it came from. */
export interface AppticsConfigExpectation {
  /** Bundle identifiers registered for the selected Apptics app; BUNDLE_ID must be one of them. */
  bundleIds?: readonly string[];
  /** Base URL of the Apptics API the config was downloaded from; SERVER_URL must be on its domain. */
  apiBaseUrl?: string;
  /**
   * For a config that was not just downloaded (already in the project, or a file the agent named):
   * SERVER_URL may be on any Zoho data center's domain, since the app may report to another data
   * center than the one this server's account uses; it must still be Zoho's.
   */
  anyZohoDataCenter?: boolean;
}

/** Domains of the Zoho data centers Apptics runs in (SERVER_URL hosts are subdomains of one). */
const ZOHO_DATA_CENTER_DOMAINS = [
  'zoho.com', 'zoho.eu', 'zoho.in', 'zoho.com.au', 'zoho.com.cn', 'zoho.jp', 'zohocloud.ca', 'zoho.sa', 'zoho.uk'
];

/** Apple bundle identifier: letters, digits, hyphens and periods. */
const BUNDLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/;
/** API key: no quotes, whitespace, `$` or backticks (the SDK's build script embeds it in commands). */
const API_KEY_PATTERN = /^[A-Za-z0-9._~+/=-]{1,512}$/;
/** https://host[:port][/path], nothing a shell or Ruby string could interpret. */
const SERVER_URL_PATTERN = /^https:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?(\/[A-Za-z0-9._~\/-]*)?$/;

/**
 * Characters the SDK's dSYM upload script cannot take in an APP_VERSION_META value: it splices
 * those values into single-quoted Ruby strings of a `ruby -e` one-liner, so a quote or backslash
 * would end the string and run the rest as Ruby on the developer's Mac.
 */
const UNSAFE_META_VALUE = /['"\\`$]|[^\P{Cc}\t\n\r]/u;

/** Problems with APP_VERSION_META, which the SDK's build script writes into the config after the first build. */
function appVersionMetaProblems(meta: unknown): string[] {
  if (meta === undefined) return [];
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return ['APP_VERSION_META is not a dictionary'];
  const unsafe = Object.entries(meta as Record<string, unknown>)
    .filter(([, value]) => !(typeof value === 'number' || typeof value === 'boolean' || (typeof value === 'string' && !UNSAFE_META_VALUE.test(value))))
    .map(([key]) => JSON.stringify(key.slice(0, 60)));
  return unsafe.length > 0
    ? [`APP_VERSION_META has values the SDK's build scripts cannot take safely (${unsafe.slice(0, 5).join(', ')})`]
    : [];
}

function isLocalHost(host: string): boolean {
  return host === 'localhost' || /^[0-9.]+$/.test(host) || host.includes(':') || !host.includes('.');
}

/**
 * The domain an Apptics API host serves: the host without its first label when it has three or
 * more (apptics.zoho.com -> zoho.com, apptics.zoho.com.au -> zoho.com.au), else the host itself.
 */
function appticsDomainOf(host: string): string {
  const labels = host.split('.');
  return labels.length >= 3 ? labels.slice(1).join('.') : host;
}

/**
 * Problems with an Apptics config's values, or [] when it is fine. The values are not inert: the
 * SDK's build phase script reads BUNDLE_ID and SERVER_URL from the config, builds paths and Ruby
 * one-liners from them and sends API_KEY to SERVER_URL on every build, and the app sends its data
 * to SERVER_URL. So each value must have the shape a real Apptics config has (a quote in
 * BUNDLE_ID would break out of the script's Ruby string), BUNDLE_ID must be one of the selected
 * app's identifiers, and SERVER_URL must be https on the Apptics API's own domain.
 */
export function appticsConfigProblems(
  values: Record<string, unknown>,
  expectation: AppticsConfigExpectation = {}
): string[] {
  const problems: string[] = [];
  for (const key of APPTICS_CONFIG_KEYS) {
    const value = values[key];
    if (typeof value !== 'string' || value.length === 0) problems.push(`${key} is missing, empty or not text`);
  }
  if (problems.length > 0) return problems;
  const apiKey = values.API_KEY as string;
  const bundleId = values.BUNDLE_ID as string;
  const serverUrl = values.SERVER_URL as string;
  if (!API_KEY_PATTERN.test(apiKey)) problems.push('API_KEY has characters an Apptics API key never has');
  if (!BUNDLE_ID_PATTERN.test(bundleId)) {
    problems.push('BUNDLE_ID is not a bundle identifier (letters, digits, hyphens and periods only)');
  } else if (expectation.bundleIds && expectation.bundleIds.length > 0) {
    const wanted = expectation.bundleIds.map((id) => id.toLowerCase());
    if (!wanted.includes(bundleId.toLowerCase())) {
      problems.push(
        `BUNDLE_ID ${JSON.stringify(bundleId.slice(0, 100))} is not the selected app's bundle ID ` +
          `(${expectation.bundleIds.slice(0, 5).map((id) => JSON.stringify(id.slice(0, 100))).join(', ')})`
      );
    }
  }
  if (!SERVER_URL_PATTERN.test(serverUrl)) {
    problems.push('SERVER_URL is not a plain https:// URL');
  } else {
    let apiHost = '';
    if (expectation.apiBaseUrl) {
      try {
        apiHost = new URL(expectation.apiBaseUrl).hostname.toLowerCase();
      } catch {
        apiHost = '';
      }
    }
    // A loopback or bare-name API host is a local server the user pointed the MCP at; no domain to match.
    const localApi = Boolean(expectation.apiBaseUrl) && (!apiHost || isLocalHost(apiHost));
    const allowed = [
      ...(apiHost && !localApi ? [appticsDomainOf(apiHost)] : []),
      ...(expectation.anyZohoDataCenter && !localApi ? ZOHO_DATA_CENTER_DOMAINS : [])
    ];
    if (allowed.length > 0) {
      const host = new URL(serverUrl).hostname.toLowerCase();
      if (!allowed.some((domain) => host === domain || host.endsWith(`.${domain}`))) {
        problems.push(
          expectation.anyZohoDataCenter
            ? `SERVER_URL host ${JSON.stringify(host.slice(0, 100))} is not on a Zoho data center's domain`
            : `SERVER_URL host ${JSON.stringify(host.slice(0, 100))} is not on the Apptics domain ${allowed[0]}`
        );
      }
    }
  }
  problems.push(...appVersionMetaProblems(values.APP_VERSION_META));
  return problems;
}

/**
 * Refuse a downloaded config that is not an Apptics config for the selected app: it is written
 * into the project, bundled into the app and read by the SDK's build script, so it must be a
 * property list of a plausible size whose values pass `appticsConfigProblems`. An API error page,
 * another app's config or a config with crafted values is not written.
 */
export async function assertAppticsConfigContent(
  content: string,
  expectation: AppticsConfigExpectation = {}
): Promise<void> {
  if (Buffer.byteLength(content, 'utf8') > MAX_DOWNLOADED_CONFIG_BYTES) {
    throw new Error(`The config downloaded from Apptics is larger than ${MAX_DOWNLOADED_CONFIG_BYTES} bytes; refusing to write it.`);
  }
  const values = await readAppticsConfigText(content);
  const problems = values
    ? appticsConfigProblems(values, expectation)
    : ['it is not a property list of text values (data and date values are not allowed)'];
  if (problems.length > 0) {
    throw new Error(
      `The config downloaded from Apptics was refused and not written into the project: ${problems.join('; ')}.`
    );
  }
}

/** String value of `key` in the Apptics config at `file`, or '' if absent, not text or unreadable. */
export async function appticsConfigFileValue(file: string, key: string): Promise<string> {
  const value = (await readAppticsConfigFile(file))?.[key];
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Refuse `file` unless it is an Apptics config whose values pass `appticsConfigProblems` for
 * `expectation`; returns its values. Used for every config the integration uses, whether copied
 * into the project or already at its root: the SDK's build script reads it either way.
 */
export async function assertAppticsConfigFile(
  file: string,
  expectation: AppticsConfigExpectation = {},
  label = JSON.stringify(file)
): Promise<Record<string, unknown>> {
  // plutil would block on a FIFO (or a link to /dev/fd/0), and the file may be any path.
  if (!(await isRegularFile(file))) {
    throw new Error(`Refusing to use ${label} as the Apptics config: it is not a regular file.`);
  }
  const values = await plistObject({ file });
  if (!values || APPTICS_CONFIG_KEYS.some((key) => typeof values[key] !== 'string' || !values[key])) {
    throw new Error(
      `Refusing to use ${label} as the Apptics config: it is not an Apptics config ` +
        `(expected a property list with text values for ${APPTICS_CONFIG_KEYS.join(', ')}; data and date values are not allowed).`
    );
  }
  const problems = appticsConfigProblems(values, expectation);
  if (problems.length > 0) {
    throw new Error(`Refusing to use ${label} as the Apptics config: ${problems.join('; ')}.`);
  }
  return values;
}

async function copyAppticsConfig(
  source: string,
  projectPath: string,
  destPath: string,
  expectation: AppticsConfigExpectation
): Promise<void> {
  await assertAppticsConfigFile(source, expectation);
  await writeContainedFile(projectPath, destPath, await readWholeRegularFile(source, 'Apptics config', MAX_DOWNLOADED_CONFIG_BYTES));
}

/** True when both paths name the same existing file (a symlinked or differently spelled project path included). */
async function isSameFile(a: string, b: string): Promise<boolean> {
  try {
    const [sa, sb] = await Promise.all([fs.stat(a), fs.stat(b)]);
    return sa.dev === sb.dev && sa.ino === sb.ino;
  } catch {
    return false;
  }
}

async function linkAppticsManagerWithXcodeproj(
  projectPath: string,
  folderRelativeToProject: string,
  fileName: string,
  targets: string[]
): Promise<string> {
  const pbxprojPath = await findPbxprojFile(projectPath);
  const xcodeprojPath = path.dirname(pbxprojPath);
  const script = `
    require 'xcodeproj'
    proj_path = ARGV.shift
    folder_rel = ARGV.shift
    file_name = ARGV.shift
    targets = ARGV
    project = Xcodeproj::Project.open(proj_path)
    main_group = project.main_group
    dir = folder_rel && folder_rel.length > 0 ? folder_rel : '.'
    if dir == '.'
      group = main_group
    else
      group = main_group.groups.find { |g| g.display_name == dir || g.path == dir }
      unless group
        group = main_group.new_group(dir, dir)
        # source_tree is already set to "<group>" by new_group, no need to set again
      end
    end
    file_ref = group.files.find { |f| f.path == file_name || f.display_name == file_name }
    unless file_ref
      file_ref = group.new_file(file_name)
      # source_tree is already set to "<group>" by new_file, no need to set again
    end
    targets.each do |tname|
      tgt = project.targets.find { |t| t.name == tname }
      next unless tgt
      unless tgt.source_build_phase.files_references.include?(file_ref)
        tgt.add_file_references([file_ref])
      end
    end
    project.save
  `;
  await execFileAsync('ruby', ['-e', script, xcodeprojPath, folderRelativeToProject, fileName, ...targets], {
    cwd: projectPath,
    env: toolEnvironment(),
    maxBuffer: 5 * 1024 * 1024
  });
  const relPathForReturn =
    folderRelativeToProject && folderRelativeToProject.length > 0
      ? path.join(projectPath, folderRelativeToProject, fileName)
      : path.join(projectPath, fileName);
  return relPathForReturn;
}

export async function setupMultiEnvironmentConfig(params: {
  projectPath: string;
  environments: Array<{
    name: string;
    configFileSource: string;
    targetName?: string;
  }>;
}) {
  const { projectPath, environments } = params;
  const configured: string[] = [];

  try {
    for (const env of environments) {
      const configFileName = `apptics-config-${env.name}.plist`;
      // Canonicalize the destination and refuse to follow symlinks escaping the project.
      const destPath = await resolveContainedPath(projectPath, configFileName);
      await copyAppticsConfig(env.configFileSource, projectPath, destPath, {});
      configured.push(env.name);
    }

    return {
      success: true,
      environmentsConfigured: configured,
      message: 'Multi-environment setup completed'
    };
  } catch (error: any) {
    throw new Error(`Multi-environment setup failed: ${error.message}`);
  }
}

export {
  APPTICS_MANAGER_FOLDER,
  APPTICS_MANAGER_FILENAME,
  APPTICS_MANAGER_TEMPLATE
};

