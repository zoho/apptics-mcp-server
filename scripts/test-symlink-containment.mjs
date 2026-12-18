#!/usr/bin/env node
/**
 * Regression test for the symlink out-of-project write vulnerability
 * (bug bounty: "iOS integration follows project symlinks and overwrites files
 * outside the selected project").
 *
 * Reproduces the reported PoC filesystem layout — `<projectPath>/AppticsManager`
 * is a symlink to a directory outside the project — and asserts that the shared
 * containment primitive `resolveContainedPath()` (now used by every integration
 * file-write sink) fails closed instead of following the symlink.
 *
 * No Xcode project or Apptics credentials required.
 *
 * Usage:
 *   npm run build && node scripts/test-symlink-containment.mjs
 */

import path from "path";
import fs from "fs/promises";
import os from "os";
import { fileURLToPath, pathToFileURL } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const MODULE_PATH = path.join(ROOT, "dist", "sdk-integration", "pathContainment.js");

let passed = 0;
let failed = 0;

function ok(name) {
  passed += 1;
  console.log(`  ✓ ${name}`);
}
function fail(name, detail) {
  failed += 1;
  console.error(`  ✗ ${name}\n      ${detail}`);
}

async function expectThrows(name, fn) {
  try {
    const result = await fn();
    fail(name, `expected a thrown error but call returned: ${result}`);
  } catch (err) {
    ok(`${name} (rejected: ${String(err.message).split("\n")[0]})`);
  }
}

async function expectResolvesInside(name, fn, projectRealRoot) {
  try {
    const result = await fn();
    const rel = path.relative(projectRealRoot, result);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      ok(`${name} (-> ${result})`);
    } else {
      fail(name, `resolved OUTSIDE project: ${result} (root ${projectRealRoot})`);
    }
  } catch (err) {
    fail(name, `unexpected throw: ${err.message}`);
  }
}

async function main() {
  const { resolveContainedPath } = await import(pathToFileURL(MODULE_PATH).href);

  const base = await fs.mkdtemp(path.join(os.tmpdir(), "apptics-symlink-test-"));
  const lab = path.join(base, "lab-project");
  const outside = path.join(base, "outside");
  await fs.mkdir(lab, { recursive: true });
  await fs.mkdir(outside, { recursive: true });

  // Canonical project root (tmp dirs are commonly behind a /var -> /private symlink on macOS).
  const labReal = await fs.realpath(lab);

  console.log("Scenario A: <projectPath>/AppticsManager is a symlink to an external dir");
  // Layout from PoC 1 & 2.
  await fs.symlink(outside, path.join(lab, "AppticsManager"));
  // PoC 2 seeds an existing external file that the attacker aims to overwrite.
  const sentinelPath = path.join(outside, "profile.mobileconfig");
  await fs.writeFile(sentinelPath, "ORIGINAL_SENTINEL\n", "utf-8");

  // PoC 1: default AppticsManager.swift write must be refused (would escape via symlink).
  await expectThrows("default manager write through symlinked dir is refused", () =>
    resolveContainedPath(lab, path.join("AppticsManager", "AppticsManager.swift"))
  );

  // PoC 2: attacker-chosen basename targeting an existing external file must be refused.
  await expectThrows("overwrite of external file via symlinked dir + basename is refused", () =>
    resolveContainedPath(lab, path.join("AppticsManager", "profile.mobileconfig"))
  );

  // The external file must be untouched (resolveContainedPath performs no writes).
  const sentinel = await fs.readFile(sentinelPath, "utf-8");
  if (sentinel === "ORIGINAL_SENTINEL\n") {
    ok("external sentinel file left intact");
  } else {
    fail("external sentinel file left intact", `contents changed to: ${JSON.stringify(sentinel)}`);
  }

  console.log("Scenario B: absolute path traversal / escape attempts are refused");
  await expectThrows("absolute path outside project is refused", () =>
    resolveContainedPath(lab, path.join(outside, "evil.swift"))
  );
  await expectThrows("../ traversal escaping project is refused", () =>
    resolveContainedPath(lab, path.join("..", "outside", "evil.swift"))
  );

  console.log("Scenario C: legitimate in-project writes still succeed");
  const cleanLab = path.join(base, "clean-project");
  await fs.mkdir(path.join(cleanLab, "existing"), { recursive: true });
  const cleanReal = await fs.realpath(cleanLab);
  await expectResolvesInside(
    "new nested file inside project resolves within root",
    () => resolveContainedPath(cleanLab, path.join("AppticsManager", "AppticsManager.swift")),
    cleanReal
  );
  await expectResolvesInside(
    "file in an existing subdirectory resolves within root",
    () => resolveContainedPath(cleanLab, path.join("existing", "apptics-config.plist")),
    cleanReal
  );

  console.log("Scenario D: symlink that stays INSIDE the project is allowed");
  // A symlinked group folder pointing to another folder within the same project is fine.
  await fs.mkdir(path.join(cleanLab, "realGroup"), { recursive: true });
  await fs.symlink(path.join(cleanLab, "realGroup"), path.join(cleanLab, "linkGroup"));
  await expectResolvesInside(
    "write through in-project symlink resolves within root",
    () => resolveContainedPath(cleanLab, path.join("linkGroup", "AppticsManager.swift")),
    cleanReal
  );

  console.log("Scenario E: project accessed via a symlinked root is still contained");
  // The project root itself may be reached through a symlink (e.g. /tmp -> /private/tmp).
  const linkRoot = path.join(base, "link-to-clean");
  await fs.symlink(cleanLab, linkRoot);
  await expectResolvesInside(
    "write via symlinked project root resolves within canonical root",
    () => resolveContainedPath(linkRoot, "AppticsManager/AppticsManager.swift"),
    cleanReal
  );

  // ---- Bug bounty #2 (CWE-59 in switch_apptics_dependency) and the project-I/O sweep ----
  const mod = (rel) => import(pathToFileURL(path.join(ROOT, "dist", rel)).href);
  const containment = await import(pathToFileURL(MODULE_PATH).href);
  const { createBackups } = await mod("dependency-switcher/ios/buildValidator.js");
  const podfileEditor = await mod("dependency-switcher/ios/podfileEditor.js");
  const { switchAppticsDependency } = await mod("dependency-switcher/ios/switcher.js");
  const { findPbxprojFile } = await mod("sdk-integration/ios/utils.js");
  const { addAppticsConfigFile } = await mod("sdk-integration/ios/configFile.js");

  const unchanged = async (name, file, expected) => {
    const now = await fs.readFile(file, "utf-8");
    if (now === expected) ok(name);
    else fail(name, `changed to ${JSON.stringify(now.slice(0, 80))}`);
  };
  const noBackups = async (name, dir) => {
    const left = (await fs.readdir(dir)).filter((f) => f.includes(".backup."));
    if (left.length === 0) ok(name);
    else fail(name, `backup files created: ${left.join(", ")}`);
  };
  const makeProject = async (name) => {
    const dir = path.join(base, name);
    await fs.mkdir(path.join(dir, "App.xcodeproj"), { recursive: true });
    await fs.writeFile(path.join(dir, "App.xcodeproj", "project.pbxproj"), "// pbxproj\n");
    await fs.writeFile(path.join(dir, "Podfile"), "target 'App' do\nend\n");
    return dir;
  };

  const victimDir = path.join(base, "victim");
  await fs.mkdir(path.join(victimDir, "elsewhere"), { recursive: true });
  const victim = path.join(victimDir, "OtherProject.Podfile");
  const VICTIM = "platform :ios, '16.0'\ntarget 'App' do\n  pod 'Apptics-Swift', '4.0'\nend\n# OUTSIDE-SENTINEL\n";
  await fs.writeFile(victim, VICTIM);

  console.log("Scenario F: report PoC — switch_apptics_dependency on a project whose Podfile links outside");
  const poc = await makeProject("poc-project");
  await fs.rm(path.join(poc, "Podfile"));
  await fs.symlink(victim, path.join(poc, "Podfile"));
  for (const to of ["spm", "cocoapods"]) {
    const r = await switchAppticsDependency({ projectPath: poc, to, confirmSpmSwitch: true, skipBuild: true });
    if (!r.success && /outside the selected project directory/.test(r.error ?? "")) ok(`switch to ${to} refused before any step`);
    else fail(`switch to ${to} refused`, JSON.stringify(r).slice(0, 200));
  }
  await unchanged("outside file not modified (claim 2: CocoaPods->SPM rewrite)", victim, VICTIM);
  await noBackups("outside file not copied into the project (claims 1 and 3: backups)", poc);

  console.log("Scenario G: createBackups refuses an escaping Podfile or project file");
  await expectThrows("createBackups with a symlinked Podfile", () => createBackups(poc));
  await noBackups("no backup written", poc);
  const pbxPoc = await makeProject("poc-pbxproj");
  const victimPbx = path.join(victimDir, "project.pbxproj");
  await fs.writeFile(victimPbx, "// another project's pbxproj\n");
  await fs.rm(path.join(pbxPoc, "App.xcodeproj", "project.pbxproj"));
  await fs.symlink(victimPbx, path.join(pbxPoc, "App.xcodeproj", "project.pbxproj"));
  await expectThrows("createBackups with a symlinked project.pbxproj", () => createBackups(pbxPoc));
  await noBackups("no pbxproj backup written", path.join(pbxPoc, "App.xcodeproj"));
  const good = await makeProject("good-project");
  const made = await createBackups(good);
  const sameCopy = async (copy, original) => copy && (await fs.readFile(copy, "utf-8")) === (await fs.readFile(original, "utf-8"));
  if ((await sameCopy(made.podfile, path.join(good, "Podfile"))) && (await sameCopy(made.pbxproj, path.join(good, "App.xcodeproj", "project.pbxproj")))) {
    ok("normal project: Podfile and pbxproj backups are exact copies");
  } else {
    fail("normal project backups", JSON.stringify(made));
  }

  console.log("Scenario H: Podfile editor functions refuse an escaping Podfile, whoever calls them");
  for (const [name, call] of [
    ["removeAppticsPodFromPodfile", () => podfileEditor.removeAppticsPodFromPodfile(path.join(poc, "Podfile"))],
    ["dedupeAppticsScriptPhasesInPodfile", () => podfileEditor.dedupeAppticsScriptPhasesInPodfile(path.join(poc, "Podfile"))],
    ["addAppticsPodToPodfile", () => podfileEditor.addAppticsPodToPodfile(path.join(poc, "Podfile"), ["App"], "swift", ["Apptics-Swift"])],
    ["readPodfileJSON (CocoaPods would run the outside file as Ruby)", () => podfileEditor.readPodfileJSON(path.join(poc, "Podfile"), poc)],
  ]) {
    await expectThrows(name, call);
  }
  await unchanged("outside file still intact", victim, VICTIM);

  console.log("Scenario I: findPbxprojFile refuses an escaping project file in every branch");
  await expectThrows("given the project folder", () => findPbxprojFile(pbxPoc));
  await expectThrows("given the .xcodeproj path", () => findPbxprojFile(path.join(pbxPoc, "App.xcodeproj")));
  await expectThrows("given the project.pbxproj path", () => findPbxprojFile(path.join(pbxPoc, "App.xcodeproj", "project.pbxproj")));
  await expectResolvesInside("normal project via its .xcodeproj path", () => findPbxprojFile(path.join(good, "App.xcodeproj")), await fs.realpath(good));

  console.log("Scenario J: pre-flight before pod install / xcodebuild (they write into the project themselves)");
  const elsewhere = path.join(victimDir, "elsewhere");
  const preflightCases = [
    ["Pods/ links outside", (d) => fs.symlink(elsewhere, path.join(d, "Pods"))],
    ["an entry inside Pods/ links outside", async (d) => { await fs.mkdir(path.join(d, "Pods")); await fs.symlink(elsewhere, path.join(d, "Pods", "Target Support Files")); }],
    ["Podfile.lock is a broken link to an outside path", (d) => fs.symlink(path.join(elsewhere, "not-created-yet.lock"), path.join(d, "Podfile.lock"))],
    ["the .xcworkspace links outside", (d) => fs.symlink(elsewhere, path.join(d, "App.xcworkspace"))],
    ["Package.resolved links outside", async (d) => {
      const swiftpm = path.join(d, "App.xcodeproj", "project.xcworkspace", "xcshareddata", "swiftpm");
      await fs.mkdir(swiftpm, { recursive: true });
      await fs.symlink(path.join(elsewhere, "Package.resolved"), path.join(swiftpm, "Package.resolved"));
    }],
  ];
  for (const [i, [label, setup]] of preflightCases.entries()) {
    const dir = await makeProject(`preflight-${i}`);
    await setup(dir);
    await expectThrows(label, () => containment.assertBuildToolPathsContained(dir));
  }
  const tidy = await makeProject("preflight-clean");
  await fs.mkdir(path.join(tidy, "Pods", "Real"), { recursive: true });
  await fs.symlink(path.join(tidy, "Pods", "Real"), path.join(tidy, "Pods", "Headers"));
  try {
    await containment.assertBuildToolPathsContained(tidy);
    ok("clean project with in-project symlinks passes");
  } catch (err) {
    fail("clean project with in-project symlinks passes", err.message);
  }
  if ((await fs.readdir(elsewhere)).length === 0) ok("nothing was created outside the project");
  else fail("nothing was created outside the project", (await fs.readdir(elsewhere)).join(", "));

  console.log("Scenario K: contained read / write / copy helpers");
  const io = await makeProject("io");
  await fs.symlink(victim, path.join(io, "Linked.txt"));
  await expectThrows("read through an escaping symlink", () => containment.readContainedFile(io, "Linked.txt"));
  await expectThrows("write through an escaping symlink", () => containment.writeContainedFile(io, "Linked.txt", "x"));
  await unchanged("outside file untouched by the refused write", victim, VICTIM);
  await expectThrows("copy onto an existing path (never overwrites)", () => containment.copyContainedFile(io, "Podfile", "App.xcodeproj/project.pbxproj"));
  const copied = await containment.copyContainedFile(io, "Podfile", "Podfile.copy");
  if ((await fs.readFile(copied, "utf-8")) === "target 'App' do\nend\n") ok("copy to a new in-project path works");
  else fail("copy to a new in-project path works", copied);

  console.log("Scenario L: configFileSource must be a real Apptics config");
  const cfgProject = await makeProject("config");
  const privateKey = path.join(victimDir, "id_rsa");
  await fs.writeFile(privateKey, "not a real key: stands in for ~/.ssh/id_rsa\n");
  const plist = (body) => `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>${body}</dict></plist>\n`;
  const notApptics = path.join(victimDir, "Other.plist");
  await fs.writeFile(notApptics, plist("<key>FOO</key><string>bar</string>"));
  const realConfig = path.join(victimDir, "apptics-config.plist");
  const REAL = plist("<key>API_KEY</key><string>k</string><key>BUNDLE_ID</key><string>com.example.app</string><key>SERVER_URL</key><string>https://apptics.zoho.com</string>");
  await fs.writeFile(realConfig, REAL);
  const dest = path.join(cfgProject, "apptics-config.plist");
  await expectThrows("a private key passed as configFileSource is not copied", () => addAppticsConfigFile({ projectPath: cfgProject, configFileSource: privateKey }));
  await expectThrows("a plist without the Apptics keys is not copied", () => addAppticsConfigFile({ projectPath: cfgProject, configFileSource: notApptics }));
  if (!(await fs.stat(dest).then(() => true, () => false))) ok("nothing was written as apptics-config.plist");
  else fail("nothing was written as apptics-config.plist", await fs.readFile(dest, "utf-8"));
  // A real config is copied (the later Xcode linking step fails on this placeholder project; only the copy is checked).
  await addAppticsConfigFile({ projectPath: cfgProject, configFileSource: realConfig }).catch(() => {});
  if ((await fs.readFile(dest, "utf-8").catch(() => "")) === REAL) ok("a real Apptics config is copied");
  else fail("a real Apptics config is copied", "dest missing or different");

  await fs.rm(base, { recursive: true, force: true });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err?.stack ?? String(err));
  process.exit(1);
});
