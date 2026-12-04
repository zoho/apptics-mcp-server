#!/usr/bin/env node
/**
 * Regression test for "integrating into a project with an existing Podfile silently rewrites it":
 * version pins, sources, hooks, defs, abstract targets and comments were dropped because the
 * Podfile was regenerated from `pod ipc podfile-json`. Existing Podfiles are now edited in place
 * (insert-only) by editExistingPodfile().
 *
 * Checks: every original line survives in order; Apptics pods, script phase and the
 * deployment-target hook are added; missing targets get a block; a second run changes nothing;
 * CocoaPods itself (`pod ipc podfile-json`) still parses the result with the user's pins intact;
 * hostile values cannot break out; an unrecognised hook form is left alone with a warning.
 *
 * Requires CocoaPods (`pod`) on PATH. No Xcode project or Apptics credentials needed.
 *
 * Usage:
 *   npm run build && node scripts/test-podfile-preservation.mjs
 */

import path from "path";
import fs from "fs/promises";
import os from "os";
import { execFileSync } from "child_process";
import { fileURLToPath, pathToFileURL } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const { editExistingPodfile } = await import(pathToFileURL(path.join(ROOT, "dist", "sdk-integration", "ios", "podfileTextEditor.js")).href);

let passed = 0;
let failed = 0;
const check = (name, ok, detail = "") => {
  if (ok) { passed += 1; console.log(`  ✓ ${name}`); } else { failed += 1; console.error(`  ✗ ${name}${detail ? `\n      ${detail}` : ""}`); }
};

/** True when every line of `original` appears in `edited`, in the same order. */
function keepsAllLinesInOrder(original, edited) {
  const out = edited.split(/\r?\n/);
  let j = 0;
  for (const line of original.split(/\r?\n/)) {
    while (j < out.length && out[j] !== line) j += 1;
    if (j === out.length) return { ok: false, missing: line };
    j += 1;
  }
  return { ok: true };
}

const USER_PODFILE = `# Team Podfile — do not reformat
source 'https://cdn.cocoapods.org/'

platform :ios, '16.0'
inhibit_all_warnings!
$alamofire_version = '~> 5.9'

def shared_pods
  pod 'Alamofire', $alamofire_version
  pod 'SwiftyJSON', :git => 'https://github.com/SwiftyJSON/SwiftyJSON.git', :tag => '5.0.2'
end

abstract_target 'Shared' do
  use_frameworks!
  shared_pods

  target 'App' do
    pod 'KeychainAccess', '~> 4.2' # pinned on purpose
  end

  target 'Widget' do
  end
end

pre_install do |installer|
  puts 'team pre_install'
end

post_install do |installer_representation|
  installer_representation.pods_project.targets.each do |target|
    target.build_configurations.each do |config|
      config.build_settings['TEAM_FLAG'] = 'YES'
    end
  end
end
`;

const plan = (targets) => ({
  platform: "ios",
  globalPlatformVersion: "26.0",
  targets: targets.map((name) => ({
    name,
    pods: ["Apptics-Swift", "AppticsRemoteConfig"],
    scriptPhase: { name: "Apptics pre build", script: 'sh "./Pods/Apptics-SDK/scripts/run" --upload-symbols-for-configurations="Release, Appstore"' },
  })),
});

const base = await fs.mkdtemp(path.join(os.tmpdir(), "apptics-podfile-preserve-"));
const podJson = (content) => {
  const file = path.join(base, `Podfile-${Math.random().toString(36).slice(2)}`);
  return fs.writeFile(file, content).then(() => JSON.parse(execFileSync("pod", ["ipc", "podfile-json", file], { encoding: "utf-8", env: { ...process.env, LANG: "en_US.UTF-8" } })));
};
const findTarget = (defs, name) => {
  for (const d of defs ?? []) {
    if (d.name === name) return d;
    const hit = findTarget(d.children, name);
    if (hit) return hit;
  }
};
const depNames = (def) => (def?.dependencies ?? []).map((d) => (typeof d === "string" ? d : Object.keys(d)[0]));

console.log("Scenario A: realistic team Podfile, targets App (nested in abstract_target) + SubB (missing)");
const first = editExistingPodfile(USER_PODFILE, plan(["App", "SubB"]));
const kept = keepsAllLinesInOrder(USER_PODFILE, first.content);
check("every original line is still there, in order", kept.ok, kept.missing && `missing: ${kept.missing}`);
check("existing post_install calls the method with the user's variable", first.content.includes("post_install do |installer_representation|\n  apptics_raise_pod_deployment_targets(installer_representation)"));
check("exactly one post_install hook", (first.content.match(/^post_install\b/gm) ?? []).length === 1);
check("method defined once", (first.content.match(/^def apptics_raise_pod_deployment_targets/gm) ?? []).length === 1);
check("cdn trunk source kept, no second trunk source added", !first.content.includes("github.com/CocoaPods/Specs"));
check("user's platform line kept, none added", (first.content.match(/^platform /gm) ?? []).length === 1);
check("no warnings", first.warnings.length === 0, first.warnings.join(" | "));

const json = await podJson(first.content);
const app = findTarget(json.target_definitions, "App");
const subB = findTarget(json.target_definitions, "SubB");
check("CocoaPods parses the edited Podfile", Boolean(app && subB));
check("App now has Apptics-Swift + AppticsRemoteConfig and keeps KeychainAccess", ["Apptics-Swift", "AppticsRemoteConfig", "KeychainAccess"].every((p) => depNames(app).includes(p)), JSON.stringify(depNames(app)));
const keychain = (app?.dependencies ?? []).find((d) => typeof d === "object" && d.KeychainAccess);
check("KeychainAccess pin '~> 4.2' survives", JSON.stringify(keychain?.KeychainAccess) === JSON.stringify(["~> 4.2"]), JSON.stringify(keychain));
const shared = findTarget(json.target_definitions, "Shared");
const alamo = (shared?.dependencies ?? []).find((d) => typeof d === "object" && d.Alamofire);
check("Alamofire pin via $alamofire_version survives", JSON.stringify(alamo?.Alamofire) === JSON.stringify(["~> 5.9"]), JSON.stringify(alamo));
const swifty = (shared?.dependencies ?? []).find((d) => typeof d === "object" && d.SwiftyJSON);
check("SwiftyJSON :git/:tag options survive", JSON.stringify(swifty?.SwiftyJSON) === JSON.stringify([{ git: "https://github.com/SwiftyJSON/SwiftyJSON.git", tag: "5.0.2" }]), JSON.stringify(swifty));
check("missing target SubB was added with the Apptics pods", ["Apptics-Swift", "AppticsRemoteConfig"].every((p) => depNames(subB).includes(p)));
const subBBlock = first.content.slice(first.content.indexOf("target 'SubB' do"));
const subBBody = subBBlock.slice(0, subBBlock.indexOf("\nend"));
check("SubB declares no platform of its own (inherits the Podfile's; no per-version pod split)", !/platform :/.test(subBBody) && !subB?.platform, subBBody);
check("SubB copies the Podfile's use_frameworks! (same linkage as the other targets)", /\n  use_frameworks!\n/.test(subBBody) && Boolean(subB?.uses_frameworks));
check("Widget (not integrated) untouched", depNames(findTarget(json.target_definitions, "Widget")).length === 0);

console.log("Scenario B: idempotent");
const second = editExistingPodfile(first.content, plan(["App", "SubB"]));
check("second run changes nothing", second.content === first.content && second.changes.length === 0, second.changes.join(" | "));

console.log("Scenario C: only a private source -> trunk added; no platform -> added; no hook -> added");
const minimal = "source 'https://git.example.com/private/Specs.git'\n\ntarget 'App' do\n  pod 'PrivateKit'\nend\n";
const c = editExistingPodfile(minimal, plan(["App"]));
check("original lines kept", keepsAllLinesInOrder(minimal, c.content).ok);
check("trunk source added after the private one", /private\/Specs\.git'\nsource 'https:\/\/github\.com\/CocoaPods\/Specs\.git'/.test(c.content));
check("global platform added", /^platform :ios, '26\.0'/m.test(c.content));
check("post_install hook added", /post_install do \|installer\|\n  apptics_raise_pod_deployment_targets\(installer\)\nend/.test(c.content));
check("CocoaPods parses it", Boolean(findTarget((await podJson(c.content)).target_definitions, "App")));

console.log("Scenario D: hostile names cannot break out of the Ruby literals");
const marker = path.join(base, "PWNED");
const hostile = `x'; system('touch ${marker}'); #`;
const d = editExistingPodfile("target 'App' do\nend\n", {
  platform: "ios", globalPlatformVersion: "26.0",
  targets: [{ name: `New${hostile}`, pods: [`P${hostile}`], scriptPhase: { name: "Apptics pre build", script: `echo ${hostile}` } }],
});
const dj = await podJson(d.content);
const executed = await fs.stat(marker).then(() => true, () => false);
check("injected Ruby did not run", !executed);
check("hostile target and pod names round-trip as plain strings", depNames(findTarget(dj.target_definitions, `New${hostile}`)).includes(`P${hostile}`));

console.log("Scenario E: post_install in an unrecognised form is left alone, with a warning");
const braces = "target 'App' do\nend\npost_install { |i| puts 'x' }\n";
const e = editExistingPodfile(braces, plan(["App"]));
check("hook line untouched and no second hook", e.content.includes("post_install { |i| puts 'x' }") && (e.content.match(/^post_install\b/gm) ?? []).length === 1);
check("warning returned", e.warnings.length === 1);

console.log("Scenario G: static-linkage Podfile (no use_frameworks!) -> created block stays static");
const staticPodfile = "platform :ios, '16.0'\n\ntarget 'App' do\n  pod 'Alamofire'\nend\n";
const g = editExistingPodfile(staticPodfile, plan(["App", "Other"]));
const other = findTarget((await podJson(g.content)).target_definitions, "Other");
check("created block has no use_frameworks!", !/use_frameworks!/.test(g.content) && !other?.uses_frameworks);

console.log("Scenario F: CRLF line endings preserved");
const crlf = USER_PODFILE.replace(/\n/g, "\r\n");
const f = editExistingPodfile(crlf, plan(["App"]));
check("output still CRLF only", !/[^\r]\n/.test(f.content));

await fs.rm(base, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
