import { execFile } from 'child_process';
import { promisify } from 'util';
import { toolEnvironment } from '../toolEnvironment';
import * as path from 'path';
import { findPbxprojFile, openProject, getNativeTargets } from './utils';

const execFileAsync = promisify(execFile);

/** Platform for Apple projects (iOS or macOS). */
export type ApplePlatform = 'ios' | 'macos';

/**
 * Extract build settings from Xcode project using Ruby xcodeproj library.
 * Detects platform (iOS vs macOS) from SDKROOT/SUPPORTED_PLATFORMS and returns
 * the appropriate deployment target.
 */
export async function getBuildSettings(
  projectPath: string,
  targetName?: string
): Promise<{
  platform: ApplePlatform;
  deploymentTarget: string;
  iosDeploymentTarget?: string;
  macosDeploymentTarget?: string;
  swiftVersion?: string;
  objectVersion?: string;
}> {
  const pbxprojPath = await findPbxprojFile(projectPath);
  const xcodeprojPath = path.dirname(pbxprojPath);

  const script = `
    require 'xcodeproj'
    require 'json'
    
    proj_path = ARGV.shift
    target_name = ARGV.shift
    
    project = Xcodeproj::Project.open(proj_path)
    
    result = {
      object_version: project.object_version,
      ios_deployment_target: nil,
      macos_deployment_target: nil,
      swift_version: nil,
      sdk_root: nil,
      supported_platforms: nil
    }
    
    targets_to_check = []
    if target_name && !target_name.empty?
      t = project.targets.find { |x| x.name == target_name }
      targets_to_check = t ? [t] : project.targets
    else
      targets_to_check = project.targets
    end
    
    targets_to_check.each do |target|
      next unless target.respond_to?(:build_configurations)
      target.build_configurations.each do |config|
        settings = config.build_settings
        result[:ios_deployment_target] ||= settings['IPHONEOS_DEPLOYMENT_TARGET']
        result[:macos_deployment_target] ||= settings['MACOSX_DEPLOYMENT_TARGET']
        result[:swift_version] ||= settings['SWIFT_VERSION']
        result[:sdk_root] ||= settings['SDKROOT']
        result[:supported_platforms] ||= settings['SUPPORTED_PLATFORMS']
      end
    end
    
    project.build_configurations.each do |config|
      settings = config.build_settings
      result[:ios_deployment_target] ||= settings['IPHONEOS_DEPLOYMENT_TARGET']
      result[:macos_deployment_target] ||= settings['MACOSX_DEPLOYMENT_TARGET']
      result[:swift_version] ||= settings['SWIFT_VERSION']
      result[:sdk_root] ||= settings['SDKROOT']
      result[:supported_platforms] ||= settings['SUPPORTED_PLATFORMS']
    end
    
    # Detect platform: macosx SDK or macosx in SUPPORTED_PLATFORMS => macOS
    is_macos = false
    sdk = (result[:sdk_root] || '').to_s.downcase
    plat = result[:supported_platforms]
    plat_str = plat.is_a?(Array) ? plat.join(' ').downcase : (plat || '').to_s.downcase
    if sdk.include?('macosx') || plat_str.include?('macosx')
      is_macos = true
    end
    result[:platform] = is_macos ? 'macos' : 'ios'
    result[:deployment_target] = is_macos ? (result[:macos_deployment_target] || '10.15') : (result[:ios_deployment_target] || '13.0')
    
    puts JSON.generate(result)
  `;

  try {
    const args = targetName ? [xcodeprojPath, targetName] : [xcodeprojPath, ''];
    const { stdout } = await execFileAsync('ruby', ['-e', script, ...args], {
      env: toolEnvironment(),
      maxBuffer: 5 * 1024 * 1024
    });

    const result = JSON.parse(stdout.trim());
    return {
      platform: result.platform,
      deploymentTarget: result.deployment_target,
      iosDeploymentTarget: result.ios_deployment_target,
      macosDeploymentTarget: result.macos_deployment_target,
      swiftVersion: result.swift_version,
      objectVersion: result.object_version
    };
  } catch (error: any) {
    throw new Error(`Failed to extract build settings: ${error.message}`);
  }
}

/**
 * Check if project uses PBXFileSystemSynchronizedRootGroup (Xcode 15+ feature).
 */
export async function isFileSystemSyncedProject(projectPath: string): Promise<boolean> {
  try {
    const pbxprojPath = await findPbxprojFile(projectPath);
    const parsed = await openProject(pbxprojPath);
    const objects = parsed.objects;

    // Check for PBXFileSystemSynchronizedRootGroup section
    const hasFsSyncGroup = !!objects.PBXFileSystemSynchronizedRootGroup;
    
    // Also check object version >= 77
    const buildSettings = await getBuildSettings(projectPath);
    const objectVersion = buildSettings.objectVersion ? parseInt(buildSettings.objectVersion, 10) : 0;
    const hasHighObjectVersion = objectVersion >= 77;

    return hasFsSyncGroup || hasHighObjectVersion;
  } catch {
    return false;
  }
}

/**
 * Get tool versions.
 */
export async function getToolVersions(): Promise<{
  xcodeVersion: string;
  swiftVersion: string;
  cocoapodsVersion: string;
}> {
  const result = {
    xcodeVersion: '',
    swiftVersion: '',
    cocoapodsVersion: ''
  };

  // Get Xcode version using Ruby xcodeproj
  try {
    const script = `
      require 'xcodeproj'
      puts Xcodeproj::XCScheme.user_data_dir(Xcodeproj::Workspace.new_from_xcworkspace('.'))
    `;
    
    // Fallback to xcodebuild since xcodeproj doesn't expose version directly
    const { stdout } = await execFileAsync('xcodebuild', ['-version'], {
      env: toolEnvironment(),
      maxBuffer: 1024 * 1024
    });
    
    // Parse structured output (first line is "Xcode X.Y.Z")
    const lines = stdout.trim().split('\n');
    if (lines.length > 0) {
      const firstLine = lines[0];
      if (firstLine) {
        const parts = firstLine.split(' ');
        if (parts.length >= 2 && parts[0] === 'Xcode' && parts[1]) {
          result.xcodeVersion = parts[1];
        }
      }
    }
  } catch {
    result.xcodeVersion = '';
  }

  // Get Swift version
  try {
    const { stdout } = await execFileAsync('swift', ['--version'], {
      env: toolEnvironment(),
      maxBuffer: 1024 * 1024
    });
    
    // Parse structured output (format: "Swift version X.Y.Z ...")
    const lines = stdout.trim().split('\n');
    if (lines.length > 0) {
      const firstLine = lines[0];
      if (firstLine) {
        const parts = firstLine.split(' ');
        const versionIndex = parts.indexOf('version');
        if (versionIndex >= 0 && versionIndex + 1 < parts.length) {
          const version = parts[versionIndex + 1];
          if (version) {
            result.swiftVersion = version;
          }
        }
      }
    }
  } catch {
    result.swiftVersion = '';
  }

  // Get CocoaPods version
  try {
    const { stdout } = await execFileAsync('pod', ['--version'], {
      env: toolEnvironment(),
      maxBuffer: 1024 * 1024
    });
    
    // Output is just the version number, already clean
    result.cocoapodsVersion = stdout.trim();
  } catch {
    result.cocoapodsVersion = '';
  }

  return result;
}
