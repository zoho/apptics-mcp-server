#!/usr/bin/env node
/**
 * Regression test for the Podfile Ruby-injection vulnerability
 * (bug bounty: "additionalCocoaPods entry breaks out of pod '...' into arbitrary Ruby,
 * executed when the tool's own runPodInstall() runs pod install").
 *
 * Covers every sink that splices strings into generated code:
 *  A. Both Podfile renderers (sdk-integration and dependency-switcher) are fed the reported
 *     PoC payload and its variants (backslash bypass, hostile target names, versions, script
 *     phases). The rendered Podfile is then evaluated by real Ruby, the way CocoaPods loads it,
 *     and must (1) not run the injected code and (2) round-trip every value exactly.
 *  B. Pod-name validation rejects the payloads and accepts every Apptics pod the tools emit.
 *  C. Build-phase argument validation rejects shell metacharacters and accepts real values.
 *
 * No Xcode project, CocoaPods or Apptics credentials required (only /usr/bin/ruby).
 *
 * Usage:
 *   npm run build && node scripts/test-podfile-injection.mjs
 */

import path from "path";
import fs from "fs/promises";
import os from "os";
import { execFileSync } from "child_process";
import { fileURLToPath, pathToFileURL } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const dist = (rel) => pathToFileURL(path.join(ROOT, "dist", rel)).href;

let passed = 0;
let failed = 0;
const ok = (name) => { passed += 1; console.log(`  ✓ ${name}`); };
const fail = (name, detail) => { failed += 1; console.error(`  ✗ ${name}\n      ${detail}`); };

/**
 * Evaluate a Podfile with stub DSL methods, as CocoaPods does (`load 'Podfile'`).
 * Returns every value the DSL received, so callers can assert an exact round trip.
 */
function evaluatePodfile(podfilePath) {
  const harness = `
    require 'json'
    $calls = []
    def source(*a); $calls << ['source', *a]; end
    def platform(_name, version); $calls << ['platform', version]; end
    def use_frameworks!; end
    def target(name); $calls << ['target', name]; yield; end
    def pod(name, *_rest); $calls << ['pod', name]; end
    def script_phase(opts); $calls << ['script_phase', opts[:name], opts[:script]]; end
    def post_install; end
    load ARGV[0]
    print JSON.generate($calls)
  `;
  return JSON.parse(execFileSync("ruby", ["-e", harness, podfilePath], { encoding: "utf-8" }));
}

async function main() {
  const guards = await import(dist("sdk-integration/injectionGuards.js"));
  const integrationRenderer = (await import(dist("sdk-integration/ios/cocoapodsIntegration.js"))).renderPodfile;
  const switcherRenderer = (await import(dist("dependency-switcher/ios/podfileEditor.js"))).renderPodfile;
  const { getOptionalModules, OPTIONAL_MODULE_IDS } = await import(dist("sdk-integration/ios/appticsOptionalModules.js"));

  const base = await fs.mkdtemp(path.join(os.tmpdir(), "apptics-podfile-injection-"));
  const marker = path.join(base, "PWNED");

  // Payloads that each try to execute `touch <marker>` from inside a Ruby string literal.
  const payloads = {
    reportedPoC: `Demo'; system('touch ${marker}'); #'`,
    backslashBypass: `x\\'; system("touch ${marker}"); #`,
    trailingBackslash: `x\\`,
    interpolationAttempt: `#{system('touch ${marker}')}`,
    newlineBreakout: `x'\nsystem('touch ${marker}')\n'`,
  };

  for (const [rendererName, render] of [["sdk-integration", integrationRenderer], ["dependency-switcher", switcherRenderer]]) {
    console.log(`Scenario A (${rendererName} renderPodfile): hostile values evaluated by Ruby`);
    for (const [payloadName, payload] of Object.entries(payloads)) {
      const podfileJson = {
        target_definitions: [{
          name: `App ${payload}`,
          platform: { ios: `13.0${payload}` },
          uses_frameworks: true,
          dependencies: ["Apptics-Swift", payload],
          script_phases: [{ name: `Apptics pre build ${payload}`, script: `sh "run" --x="${payload}"` }],
        }],
      };
      const podfilePath = path.join(base, `Podfile-${rendererName}-${payloadName}`);
      await fs.writeFile(podfilePath, render(podfileJson, "ios", `12.0${payload}`), "utf-8");
      await fs.rm(marker, { force: true });

      let calls;
      try {
        calls = evaluatePodfile(podfilePath);
      } catch (err) {
        fail(`${payloadName}: Podfile evaluates`, String(err.stderr || err.message).split("\n")[0]);
        continue;
      }
      const executed = await fs.stat(marker).then(() => true, () => false);
      if (executed) {
        fail(`${payloadName}: injected Ruby must not run`, `marker ${marker} was created`);
        continue;
      }
      const expected = [
        ["source", "https://github.com/CocoaPods/Specs.git"],
        ["platform", `12.0${payload}`],
        ["target", `App ${payload}`],
        ["platform", `13.0${payload}`],
        ["pod", "Apptics-Swift"],
        ["pod", payload],
        ["script_phase", `Apptics pre build ${payload}`, `sh "run" --x="${payload}"`],
      ];
      if (JSON.stringify(calls) === JSON.stringify(expected)) {
        ok(`${payloadName}: not executed, every value round-trips exactly`);
      } else {
        fail(`${payloadName}: values round-trip`, `got ${JSON.stringify(calls)}`);
      }
    }
  }

  console.log("Scenario B: pod-name validation");
  for (const [payloadName, payload] of Object.entries(payloads)) {
    if (guards.isValidPodName(payload)) fail(`rejects ${payloadName}`, "accepted");
    else ok(`rejects ${payloadName}`);
  }
  for (const bad of ["", "Pod Name", "Pod'", "-Leading", "Pod/", "a//b", "../x"]) {
    if (guards.isValidPodName(bad)) fail(`rejects ${JSON.stringify(bad)}`, "accepted");
    else ok(`rejects ${JSON.stringify(bad)}`);
  }
  try {
    guards.assertValidPodNames([payloads.reportedPoC], "additionalCocoaPods");
    fail("assertValidPodNames throws on the reported payload", "did not throw");
  } catch (err) {
    ok(`assertValidPodNames throws (${err.message.split(".")[0]})`);
  }
  const emittedPods = new Set(["Apptics-Swift", "Apptics-SDK", "AppticsExtension", "AppticsNotificationServiceExtension", "Apptics-SDK/Scripts"]);
  for (const m of getOptionalModules([...OPTIONAL_MODULE_IDS])) {
    if (m.cocoapods.swift) emittedPods.add(m.cocoapods.swift);
    if (m.cocoapods.objc) emittedPods.add(m.cocoapods.objc);
  }
  for (const good of [...emittedPods, "Firebase/Analytics", "GoogleUtilities", "Some.Pod_1+x", "SomePrivatePod"]) {
    if (guards.isValidPodName(good)) ok(`accepts ${good}`);
    else fail(`accepts ${good}`, "rejected a legitimate pod name");
  }

  console.log("Scenario C: build-phase argument validation");
  for (const bad of [`$(touch ${marker})`, "`touch x`", `"; touch x; "`, "x\\", "a\nb", "$((1+1))", "${A}$(id)", "$"]) {
    if (guards.isSafeBuildPhaseArg(bad)) fail(`rejects ${JSON.stringify(bad)}`, "accepted");
    else ok(`rejects ${JSON.stringify(bad)}`);
  }
  for (const good of ["Release, Appstore", "group.com.zoho.app", "AFNetworking, SwiftyJSON", "${SRCROOT}/Config/apptics-config.plist", "$PROJECT_DIR/apptics-config.plist", "My App/apptics-config.plist"]) {
    if (guards.isSafeBuildPhaseArg(good)) ok(`accepts ${JSON.stringify(good)}`);
    else fail(`accepts ${JSON.stringify(good)}`, "rejected a legitimate value");
  }

  await fs.rm(base, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
