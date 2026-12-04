/**
 * Deployment-target fix the integration adds to every Podfile it writes or edits.
 *
 * Pod targets are built for the minimum OS their podspec declares (Apptics 4.0 declares iOS 13.0).
 * Newer Xcode rejects deployment targets below its supported range as a hard error (Xcode 27.2:
 * iOS 15.0+), so a CocoaPods integration would not build. The method raises each pod target to the
 * lowest deployment target among the app targets CocoaPods integrates, which is always supported
 * (the app builds with it) and stays compatible with every app target.
 *
 * It is a named method so an existing user `post_install` hook (CocoaPods allows only one) can call
 * it with a single inserted line. It is static Ruby: every version it uses is read inside CocoaPods
 * from the installer, so no caller- or project-supplied value is spliced in here.
 */
export const APPTICS_HOOK_METHOD_NAME = 'apptics_raise_pod_deployment_targets';

export const APPTICS_HOOK_METHOD_LINES: readonly string[] = [
  '# Added by Apptics integration: build pod targets for at least the app\'s own deployment target,',
  '# since podspecs may declare a minimum older than the current Xcode supports.',
  `def ${APPTICS_HOOK_METHOD_NAME}(installer)`,
  '  setting_keys = { ios: \'IPHONEOS_DEPLOYMENT_TARGET\', osx: \'MACOSX_DEPLOYMENT_TARGET\' }',
  '  lowest = {}',
  '  installer.aggregate_targets.each do |aggregate|',
  '    name = aggregate.platform.name',
  '    version = aggregate.platform.deployment_target',
  '    next unless setting_keys[name] && version',
  '    lowest[name] = version if lowest[name].nil? || version < lowest[name]',
  '  end',
  '  installer.pods_project.targets.each do |target|',
  '    target.build_configurations.each do |config|',
  '      lowest.each do |name, version|',
  '        key = setting_keys[name]',
  '        current = config.build_settings[key]',
  '        next unless current',
  '        if Gem::Version.new(current.to_s) < Gem::Version.new(version.to_s)',
  '          config.build_settings[key] = version.to_s',
  '        end',
  '      end',
  '    end',
  '  end',
  'end'
];

/** Call inserted into a `post_install do |<var>|` block. */
export function appticsHookCall(installerVariable: string): string {
  return `${APPTICS_HOOK_METHOD_NAME}(${installerVariable})`;
}

/** Method plus hook, for a Podfile the integration generates. */
export const APPTICS_POST_INSTALL_HOOK_LINES: readonly string[] = [
  ...APPTICS_HOOK_METHOD_LINES,
  '',
  'post_install do |installer|',
  `  ${appticsHookCall('installer')}`,
  'end'
];
