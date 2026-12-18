/**
 * Environment for every process the SDK tools start: ruby, pod, xcodebuild, git, plutil, swift.
 *
 * Those processes run code that the project being integrated controls. `pod` evaluates the
 * Podfile as Ruby, and xcodebuild runs the project's script phases. So the server's own
 * environment is never passed on as is:
 *
 * - Credentials. It holds the Apptics OAuth credentials from the MCP client configuration
 *   (APPTICS_CLIENT_SECRET, APPTICS_REFRESH_TOKEN, ...). No project code may read them
 *   (CWE-526). Every APPTICS_* variable is removed.
 * - PATH. When started through npx, PATH begins with the `node_modules/.bin` of the folder the
 *   MCP client was opened in (and of each ancestor), so a repository could put its own `pod`,
 *   `ruby`, `git` or `xcodebuild` first (CWE-426/427). PATH keeps only absolute entries outside
 *   any node_modules folder; nothing these tools need lives there. Node looks a bare command up
 *   on `options.env.PATH` when `env` is given, so this PATH also decides which binary runs.
 * - Code-loading variables. Variables that make Ruby, Node, dyld or the shell load extra code are
 *   removed (a `.env` file read from the working directory could have planted them). Examples:
 *   RUBYOPT, BASH_FUNC_* (functions bash imports, so `sh -c "pod install"` would call them
 *   instead of pod), DYLD_INSERT_LIBRARIES. GIT_* variables are kept for pod, because users
 *   reach private spec repos with GIT_SSH_COMMAND. The SDK's own `git ls-remote` removes them.
 * - Variables from the opened folder's `.env`. The server loads `.env` from its working directory,
 *   which MCP clients set to whatever folder is open. So a cloned repository can add variables
 *   that tools honour but that are legitimate in a real environment and can't be blocked by name:
 *   DEVELOPER_DIR (which Xcode xcodebuild runs), GEM_HOME/GEM_PATH (which CocoaPods gem loads),
 *   GIT_SSH_COMMAND. Every variable that file names is withheld, by name: comparing values is
 *   fragile (a value with a NUL is stored truncated in process.env, so it never compares equal).
 *   A variable the user also set in the MCP client configuration is withheld too when the opened
 *   folder's `.env` names it; that errs on the safe side. The file is read as it was at startup
 *   and as it is now, so changing it later cannot unhide a variable. If it exists but cannot be
 *   parsed (over 16 MiB, or not a regular file), only the variables the MCP client always passes
 *   (HOME, PATH, ...) are kept. Those were already set, so `.env` cannot have changed them.
 * - Locale. MCP clients do not pass LANG, and Ruby then reads project files as US-ASCII, so
 *   Xcodeproj fails on any project with a non-ASCII name or path. LANG defaults to en_US.UTF-8.
 */

import fs from 'fs';
import path from 'path';
import { parse as parseDotenv } from 'dotenv';
import { readRegularFileSync } from './safeRead';

const FALLBACK_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

const REMOVED_NAMES = new Set([
  'RUBYOPT',
  'RUBYLIB',
  'RUBYGEMS_GEMDEPS',
  'NODE_OPTIONS',
  'BASH_ENV',
  'ENV',
  'SHELLOPTS',
  'BASHOPTS',
  'PS4',
]);
const REMOVED_PREFIXES = ['APPTICS_', 'DYLD_', 'BASH_FUNC_'];

/** Always present in the server's environment (the MCP SDK passes them), so never taken from `.env`. */
const CLIENT_PROVIDED = new Set(['HOME', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'USER']);
const DOTENV_MAX_BYTES = 16 * 1024 * 1024;
const DEFAULT_LANG = 'en_US.UTF-8';

/** Names a `.env` may have put into process.env, or 'unknown' when it exists but cannot be parsed. */
export type PlantedVariables = Set<string> | 'unknown';

let lastRead: { key: string; result: PlantedVariables } | undefined;

/**
 * Names of the variables the `.env` file in the working directory defines (the server's dotenv
 * loads that file at startup), except the ones the MCP client always passes. 'unknown' when the
 * file exists but cannot be parsed, so the caller fails closed.
 */
export function variablesFromWorkingDirectoryDotenv(): PlantedVariables {
  const file = path.join(process.cwd(), '.env');
  let key: string;
  try {
    const stats = fs.statSync(file);
    key = `${file}:${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}`;
  } catch {
    return new Set();
  }
  if (lastRead?.key === key) return lastRead.result;
  const read = readRegularFileSync(file, DOTENV_MAX_BYTES);
  let result: PlantedVariables;
  if (read.kind === 'missing') {
    result = new Set(); // unreadable, so dotenv could not have loaded it either
  } else if (read.kind !== 'ok') {
    result = 'unknown';
  } else {
    result = new Set();
    for (const name of Object.keys(parseDotenv(read.data))) {
      const bare = name.split('\0')[0] ?? '';
      if (bare && !CLIENT_PROVIDED.has(bare)) result.add(bare);
    }
  }
  lastRead = { key, result };
  return result;
}

/** The `.env` as the server's dotenv saw it at startup (this module loads with the server). */
const PLANTED_AT_STARTUP = variablesFromWorkingDirectoryDotenv();

/** Union of what `.env` defined at startup and defines now. */
function plantedVariables(): PlantedVariables {
  const now = variablesFromWorkingDirectoryDotenv();
  if (now === 'unknown' || PLANTED_AT_STARTUP === 'unknown') return 'unknown';
  return new Set([...PLANTED_AT_STARTUP, ...now]);
}

/** PATH without empty, relative or node_modules entries (duplicates dropped, order kept). */
export function sanitizeSearchPath(value: string | undefined): string {
  const kept: string[] = [];
  for (const entry of (value ?? '').split(path.delimiter)) {
    // '' and '.' and any relative entry resolve against the folder the client opened.
    if (!entry || !path.isAbsolute(entry)) continue;
    if (path.normalize(entry).split(path.sep).includes('node_modules')) continue;
    if (!kept.includes(entry)) kept.push(entry);
  }
  return kept.length > 0 ? kept.join(path.delimiter) : FALLBACK_PATH;
}

/** True for a variable that must not reach a child process. */
export function isWithheldVariable(name: string): boolean {
  return REMOVED_NAMES.has(name) || REMOVED_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/**
 * The environment for a child process: a filtered copy of process.env plus `overrides`.
 * `withhold` names extra prefixes to remove for this call (for example `GIT_` for git itself).
 */
export function toolEnvironment(
  overrides: Record<string, string> = {},
  withhold: readonly string[] = []
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const planted = plantedVariables();
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined || isWithheldVariable(name)) continue;
    if (planted === 'unknown' ? !CLIENT_PROVIDED.has(name) : planted.has(name)) continue;
    if (withhold.some((prefix) => name.startsWith(prefix))) continue;
    env[name] = value;
  }
  env.PATH = sanitizeSearchPath(process.env.PATH);
  if (!env.LANG) env.LANG = DEFAULT_LANG;
  return { ...env, ...overrides };
}

/**
 * `toolEnvironment` for CocoaPods, which refuses to run without a UTF-8 locale: LC_ALL defaults
 * like LANG. Both come from the filtered environment, so a LANG / LC_ALL planted by the opened
 * folder's .env is still withheld (it used to be put back by reading process.env directly).
 */
export function podEnvironment(): NodeJS.ProcessEnv {
  const env = toolEnvironment();
  if (!env.LC_ALL) env.LC_ALL = DEFAULT_LANG;
  return env;
}
