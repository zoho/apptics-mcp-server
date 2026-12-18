import * as path from 'path';
import * as fs from 'fs/promises';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { toolEnvironment } from '../toolEnvironment';
import { findPbxprojFile, genId, openProject, getNativeTargets } from './utils';
import { assertSafeBuildPhaseArgs } from '../injectionGuards';

const execFileAsync = promisify(execFile);

/**
 * The Apptics run script inside THIS project's own SPM checkout. Xcode sets BUILD_DIR to
 * `<DerivedData>/<Project-hash>/Build/Products` (archives: `.../Build/Intermediates.noindex/...`),
 * so stripping `/Build/*` yields the project's DerivedData folder. This is the same lookup
 * Firebase Crashlytics documents for its SPM run script.
 *
 * Never search DerivedData as a whole: it holds every project's package checkouts, so any
 * package named `Apptics*` from another project (merely opened once in Xcode) would run in
 * this project's build, unsandboxed (CWE-427).
 */
export const SPM_APPTICS_RUN_SCRIPT = '${BUILD_DIR%/Build/*}/SourcePackages/checkouts/Apptics-SP/scripts/run';

/** Identifies "Apptics pre build" phases written before the fix, which searched all of DerivedData. */
export const LEGACY_SPM_SCRIPT_MARKER = 'find "$HOME/Library/Developer/Xcode/DerivedData"';

/**
 * The complete script the SPM integration wrote before the fix, as a Ruby regexp (\\A...\\z): only a
 * phase whose script is exactly that template (any argument values) is upgraded in place. A phase
 * the developer edited, even one that still contains the old search, is theirs and is left alone.
 */
export const LEGACY_SPM_SCRIPT_PATTERN =
  '\\ASCRIPT_PATH=\\$\\(find "\\$HOME/Library/Developer/Xcode/DerivedData" -name "run" -path "\\*/SourcePackages/checkouts/Apptics\\*" \\| head -1\\); ' +
  'if \\[ -n "\\$SCRIPT_PATH" \\]; then sh "\\$SCRIPT_PATH" --upload-symbols-for-configurations="[^"]*"' +
  '(?: --config-file-path="[^"]*")?(?: --app-group-identifier="[^"]*")?(?: --upload-symbols-for-frameworks="[^"]*")?' +
  '; fi; OUT_MARKER="\\$DERIVED_FILE_DIR/AppticsPreBuild\\.marker"; mkdir -p "\\$\\(dirname "\\$OUT_MARKER"\\)"; touch "\\$OUT_MARKER"\\z';

/**
 * Some legacy integrations wrote PBXShellScriptBuildPhase names without quotes,
 * e.g. `name = Apptics pre build;`, which makes the pbxproj unparsable. This
 * helper rewrites those names with proper quoting so xcodebuild can open the
 * project before we proceed with integration.
 */
/**
 * Ruby that defines quote_group_source_trees(content): `sourceTree = <group>;` written unquoted
 * becomes `sourceTree = "<group>";`, but only in code. Quoted strings and comments are copied
 * unchanged, so a script phase whose text mentions it is not corrupted.
 */
export const RUBY_QUOTE_GROUP_SOURCE_TREES = `
    require 'strscan'
    def quote_group_source_trees(content)
      ss = StringScanner.new(content)
      out = +''
      until ss.eos?
        if (t = ss.scan(/"(?:[^"\\\\]|\\\\.)*"/m)) then out << t
        elsif (t = ss.scan(%r{/\\*.*?\\*/}m)) then out << t
        elsif ss.scan(/sourceTree = <group>;/) then out << 'sourceTree = "<group>";'
        elsif (t = ss.scan(%r{[^"s/]+})) then out << t
        else out << ss.getch
        end
      end
      out
    end
`;

export async function repairLegacyAppticsScriptNames(projectPath: string): Promise<boolean> {
  const pbxprojPath = await findPbxprojFile(projectPath);
  const xcodeprojPath = path.dirname(pbxprojPath);
  
  const script = `
    require 'xcodeproj'
    require 'tmpdir'
    ${RUBY_QUOTE_GROUP_SOURCE_TREES}
    proj_path = ARGV.shift
    pbxproj_path = File.join(proj_path, 'project.pbxproj')
    
    begin
      # Opens: nothing to repair. Never re-saved here, since a save drops whatever this Xcodeproj
      # version does not model (newer attributes) from a project that was fine.
      Xcodeproj::Project.open(proj_path)
      puts "NoFix"
    rescue
      content = File.read(pbxproj_path)
      fixed = quote_group_source_trees(content)
      # Legacy defect: an outputPaths entry written as a bare $(DERIVED_FILE_DIR)/... token.
      # Only a wholly unquoted token is quoted; Xcode's own "$(DERIVED_FILE_DIR)/x" is left alone.
      lines = fixed.lines
      lines.each_with_index do |line, i|
        next unless line.include?('outputPaths = (') && i + 1 < lines.length
        lines[i + 1] = lines[i + 1].sub(/\\A(\\s*)(\\$\\(DERIVED_FILE_DIR\\)[^\\s",;()]*)(\\s*,?\\s*)\\z/) { "#{$1}\\"#{$2}\\"#{$3}" }
      end
      fixed = lines.join
      if fixed == content
        puts "NoFix"
      else
        # Written only if the result is a valid property list that Xcodeproj can now open; the
        # project's own file stays as it was otherwise (it may fail for an unrelated reason, e.g.
        # an object type newer than this Xcodeproj).
        repaired = Dir.mktmpdir do |dir|
          probe = File.join(dir, 'Probe.xcodeproj')
          Dir.mkdir(probe)
          probe_file = File.join(probe, 'project.pbxproj')
          File.write(probe_file, fixed)
          system('plutil', '-lint', '-s', probe_file) && begin
            Xcodeproj::Project.open(probe)
            true
          rescue StandardError
            false
          end
        end
        if repaired
          File.write(pbxproj_path, fixed)
          puts "Fixed"
        else
          puts "NoFix"
        end
      end
    end
  `;
  
  try {
    const { stdout } = await execFileAsync('ruby', ['-e', script, xcodeprojPath], {
      env: toolEnvironment(),
      maxBuffer: 5 * 1024 * 1024
    });
    return stdout.includes('Fixed');
  } catch {
    return false;
  }
}


export function buildSPMScriptCommand(params: {
  projectPath: string;
  uploadSymbolsConfigurations: string;
  configFilePath?: string;
  appGroupIdentifier?: string;
  uploadFrameworks?: string;
}): string {
  const outputMarker = '$DERIVED_FILE_DIR/AppticsPreBuild.marker';
  const {
    uploadSymbolsConfigurations,
    configFilePath,
    appGroupIdentifier,
    uploadFrameworks
  } = params;

  // Injection guard (CWE-78): these values are spliced into a shell script Xcode runs on every build.
  assertSafeBuildPhaseArgs({
    'config.uploadSymbolsConfigurations': uploadSymbolsConfigurations,
    'config.configFilePath': configFilePath,
    'config.appGroupIdentifier': appGroupIdentifier,
    'config.uploadFrameworks': uploadFrameworks
  });

  let scriptCmd = `SCRIPT_PATH="${SPM_APPTICS_RUN_SCRIPT}"; if [ -f "$SCRIPT_PATH" ]; then sh "$SCRIPT_PATH" --upload-symbols-for-configurations="${uploadSymbolsConfigurations}"`;

  if (configFilePath) {
    scriptCmd += ` --config-file-path="${configFilePath}"`;
  }
  if (appGroupIdentifier) {
    scriptCmd += ` --app-group-identifier="${appGroupIdentifier}"`;
  }
  if (uploadFrameworks) {
    scriptCmd += ` --upload-symbols-for-frameworks="${uploadFrameworks}"`;
  }
  
  scriptCmd += `; else echo "warning: Apptics run script not found at $SCRIPT_PATH (resolve the Apptics-SP package)"; fi; OUT_MARKER="${outputMarker}"; mkdir -p "$(dirname "$OUT_MARKER")"; touch "$OUT_MARKER"`;

  return scriptCmd;
}

export async function addBuildScriptPhaseWithParser(
  pbxprojPath: string,
  targetName: string,
  scriptName: string,
  script: string
): Promise<string> {
  const projectDir = path.dirname(pbxprojPath);
  const resolved = path.join(projectDir, path.basename(pbxprojPath));

  const projectWrapper = await openProject(resolved);
  const objects = projectWrapper.objects;
  const targets = getNativeTargets(projectWrapper.project);
  const target = targets.find((t) => t.name === targetName);
  if (!target) {
    throw new Error(`Could not find PBXNativeTarget ${targetName} in project`);
  }

  const shellSection = objects.PBXShellScriptBuildPhase ?? {};
  const existingPhaseId = Object.entries(shellSection).find(([key, value]) => {
    if (key.endsWith('_comment')) return false;
    const phase: any = value;
    const name = phase.name ? String(phase.name).split('"').join('') : '';
    return name === scriptName;
  })?.[0];

  const phaseId = existingPhaseId ?? genId();
  if (!existingPhaseId) {
    shellSection[phaseId] = {
      isa: 'PBXShellScriptBuildPhase',
      buildActionMask: 2147483647,
      files: [],
      inputFileListPaths: [],
        inputPaths: [],
      name: scriptName,
      outputFileListPaths: [],
        outputPaths: ['$(DERIVED_FILE_DIR)/AppticsPreBuild.marker'],
      runOnlyForDeploymentPostprocessing: 0,
      shellPath: '/bin/sh',
      shellScript: script
    };
    objects.PBXShellScriptBuildPhase = shellSection;
  }

  const buildPhases: Array<{ value: string; comment?: string }> =
    (target.target.buildPhases as Array<{ value: string; comment?: string }>) ?? [];
  const alreadyLinked = buildPhases.some((bp) => bp.value === phaseId);
  if (!alreadyLinked) {
    buildPhases.push({ value: phaseId, comment: scriptName });
    target.target.buildPhases = buildPhases;
  }

  await projectWrapper.save();
  const content = projectWrapper.project.writeSync();
  
  // Repair any unquoted script names/paths immediately after write
  await repairLegacyAppticsScriptNames(path.dirname(pbxprojPath));
  
  return content;
}

export async function disableUserScriptSandboxing(params: {
  projectPath: string;
  targetName?: string;
  /** Targets the integration changed; only they get the setting. Omitted: every target. */
  targetNames?: string[];
}) {
  const { projectPath, targetName, targetNames } = params;
  const only = targetNames ?? (targetName ? [targetName] : []);

  try {
    const pbxprojPath = await findPbxprojFile(projectPath);
    await setSandboxingWithRuby(pbxprojPath, only);
    return {
      success: true,
      targetsModified: only.length > 0 ? only : ['All targets'],
      message: 'User script sandboxing disabled via xcodeproj'
    };
  } catch (error: any) {
    throw new Error(`Failed to disable sandboxing: ${error.message}`);
  }
}

async function setSandboxingWithRuby(pbxprojPath: string, targetNames: string[]): Promise<void> {
  const xcodeprojPath = path.dirname(pbxprojPath);
  // The Apptics run script (and CocoaPods' embed phase) read files they do not declare, so the
  // integrated targets build with script sandboxing off. A target-level setting overrides the
  // project's, so other targets (tests, widgets, frameworks) keep theirs. Saved only on change.
  const script = `
    require 'xcodeproj'
    proj_path = ARGV.shift
    only = ARGV
    project = Xcodeproj::Project.open(proj_path)
    changed = false
    targets = only.empty? ? project.targets : project.targets.select { |t| only.include?(t.name) }
    configs = targets.flat_map { |t| t.build_configurations }
    configs += project.build_configurations if only.empty?
    configs.each do |cfg|
      next if cfg.build_settings['ENABLE_USER_SCRIPT_SANDBOXING'] == 'NO'
      cfg.build_settings['ENABLE_USER_SCRIPT_SANDBOXING'] = 'NO'
      changed = true
    end
    project.save if changed
  `;
  await execFileAsync('ruby', ['-e', script, xcodeprojPath, ...targetNames], { env: toolEnvironment(), maxBuffer: 5 * 1024 * 1024 });
}

export async function addBuildScriptPhaseWithRuby(
  pbxprojPath: string,
  targetName: string,
  scriptName: string,
  scriptBody: string
): Promise<void> {
  const xcodeprojPath = path.dirname(pbxprojPath);
  const script = `
    require 'xcodeproj'
    proj_path = ARGV.shift
    target_name = ARGV.shift
    phase_name = ARGV.shift
    shell_script = ARGV.shift
    legacy_pattern = Regexp.new(ARGV.shift)

    project = Xcodeproj::Project.open(proj_path)
    target = project.targets.find { |t| t.name == target_name }
    raise "Target #{target_name} not found" unless target

    existing = target.shell_script_build_phases.find { |p| p.name == phase_name }
    if existing.nil?
      phase = target.new_shell_script_build_phase(phase_name)
      phase.shell_script = shell_script
      phase.output_paths = ['$(DERIVED_FILE_DIR)/AppticsPreBuild.marker']
    elsif legacy_pattern.match?(existing.shell_script.to_s.strip)
      # Upgrade a phase this tool wrote before the DerivedData-wide search was removed.
      existing.shell_script = shell_script
    elsif existing.shell_script.to_s.include?('Library/Developer/Xcode/DerivedData')
      # Customised by the developer: left as is, reported so they can update it themselves.
      print 'LEGACY_PHASE_CUSTOMISED'
    end

    project.save
  `;
  const { stdout } = await execFileAsync('ruby', ['-e', script, xcodeprojPath, targetName, scriptName, scriptBody, LEGACY_SPM_SCRIPT_PATTERN], {
    env: toolEnvironment(),
    maxBuffer: 5 * 1024 * 1024
  });
  if (String(stdout).includes('LEGACY_PHASE_CUSTOMISED')) {
    console.error(
      `Warning: target ${targetName}: the existing "${scriptName}" phase was edited by hand and still searches all of ` +
      `DerivedData for Apptics' run script; it was left unchanged. Point it at ${SPM_APPTICS_RUN_SCRIPT} instead.`
    );
  }
}
