/**
 * Injection guards for values the SDK-integration tools splice into generated code.
 *
 * Two generated artifacts embed strings that come from MCP tool arguments (LLM-supplied,
 * therefore prompt-injectable) or from project files (not inherently trusted):
 *
 *  - The Podfile. CocoaPods evaluates it as Ruby, and the tools evaluate it themselves
 *    (`pod install`, `pod ipc podfile-json`). A value spliced into a Ruby string literal
 *    without escaping can close the literal and run arbitrary Ruby (CWE-94).
 *  - The "Apptics pre build" shell script phase (CocoaPods `script_phase` and the SPM
 *    PBXShellScriptBuildPhase), which Xcode runs with /bin/sh on every build. A value
 *    spliced into a double-quoted shell argument can run commands through `$(...)`,
 *    backticks, or by closing the quote (CWE-78).
 *
 *  - Swift source and project.pbxproj, which receive the SPM product name as
 *    `import <name>` and as an unescaped pbxproj value (CWE-94).
 *
 * Every Ruby string literal in a generated Podfile goes through `rubyStringLiteral`.
 * Pod names, SPM product names and build-phase arguments are additionally validated at the
 * tool boundary so a hostile value is refused before any project file is touched.
 */

/**
 * Render `value` as a single-quoted Ruby string literal that evaluates back to exactly `value`.
 *
 * Single-quoted Ruby literals interpret only two escapes, `\\` and `\'`, and never interpolate.
 * The backslash must be escaped first: escaping the quote alone lets an input ending in `\`
 * consume the inserted escape and reopen the literal.
 */
export function rubyStringLiteral(value: string): string {
  const escaped = String(value).split('\\').join('\\\\').split("'").join("\\'");
  return `'${escaped}'`;
}

/** CocoaPods pod name, optionally with subspecs (e.g. `Apptics-Swift`, `Firebase/Analytics`). */
export const POD_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.+-]*(?:\/[A-Za-z0-9][A-Za-z0-9_.+-]*)*$/;

export const POD_NAME_RULE =
  'Pod names may contain only letters, digits, ".", "_", "+" and "-", optionally followed by "/Subspec" segments';

export function isValidPodName(name: string): boolean {
  return typeof name === 'string' && POD_NAME_PATTERN.test(name);
}

/** Throws unless every entry is a well-formed CocoaPods pod name. */
export function assertValidPodNames(names: readonly string[] | undefined, field: string): void {
  const invalid = (names ?? []).filter((name) => !isValidPodName(name));
  if (invalid.length > 0) {
    throw new Error(
      `Invalid ${field}: ${invalid.map((name) => JSON.stringify(name)).join(', ')}. ${POD_NAME_RULE}.`
    );
  }
}

/**
 * Swift package product name. The tools also use it as the Swift module name (`import <name>`)
 * and write it into project.pbxproj, whose writer (the `xcode` npm package) does not quote or
 * escape it, so it must be a plain Swift identifier. Every Apptics-SP product is one
 * (e.g. `AppticsAnalytics`, `AppticsAnalyticscoreWithKSCrash`).
 */
export const SPM_PRODUCT_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const SPM_PRODUCT_NAME_RULE =
  'SPM product names must be Swift identifiers: letters, digits and "_", not starting with a digit';

export function isValidSpmProductName(name: string): boolean {
  return typeof name === 'string' && SPM_PRODUCT_NAME_PATTERN.test(name);
}

/** Throws unless every entry is a well-formed Swift package product name. */
export function assertValidSpmProductNames(names: readonly (string | undefined)[], field: string): void {
  const invalid = names.filter((name): name is string => name !== undefined && !isValidSpmProductName(name));
  if (invalid.length > 0) {
    throw new Error(
      `Invalid ${field}: ${invalid.map((name) => JSON.stringify(name)).join(', ')}. ${SPM_PRODUCT_NAME_RULE}.`
    );
  }
}

/** Shell variable references a build phase may legitimately use, e.g. `${SRCROOT}` or `$PROJECT_DIR`. */
const SHELL_VARIABLE_REFERENCE = /\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*/g;

/**
 * Characters with meaning inside a double-quoted sh argument, plus control characters, plus the
 * single quote: Apptics' own run script re-embeds these values in single-quoted PlistBuddy commands.
 */
const SHELL_DOUBLE_QUOTE_UNSAFE = /[$`"'\\\u0000-\u001f\u007f]/;

export const BUILD_PHASE_ARG_RULE =
  'It is embedded in the Xcode "Apptics pre build" shell script, so it must not contain quotes, backslashes, ' +
  'backticks, control characters, or "$" other than ${VAR} / $VAR references';

/** True when `value` is inert inside a double-quoted argument of the generated build-phase script. */
export function isSafeBuildPhaseArg(value: string): boolean {
  return typeof value === 'string' && !SHELL_DOUBLE_QUOTE_UNSAFE.test(value.replace(SHELL_VARIABLE_REFERENCE, ''));
}

/** Throws unless every provided value is safe to embed in the generated build-phase script. */
export function assertSafeBuildPhaseArgs(args: Record<string, string | undefined>): void {
  const invalid = Object.entries(args)
    .filter(([, value]) => value !== undefined && !isSafeBuildPhaseArg(value))
    .map(([name]) => name);
  if (invalid.length > 0) {
    throw new Error(`Invalid ${invalid.join(', ')}. ${BUILD_PHASE_ARG_RULE}.`);
  }
}

/**
 * A value as one POSIX shell word, single-quoted (`'` becomes `'\''`). For shell command TEXT this
 * server hands back to the agent or user (rollback / build instructions): project and backup paths
 * come from the project's own folder names, and a name like `App$(cmd).xcodeproj` must stay inert
 * when that text is pasted into a shell (CWE-78).
 */
export function shellQuote(value: string): string {
  return `'${value.split("'").join(`'\\''`)}'`;
}
