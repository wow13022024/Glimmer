import Foundation
let app = Bundle(path:CommandLine.arguments[1])!
precondition(app.bundleIdentifier=="local.mooebing.glimmer")
let info=app.infoDictionary!
precondition(info["SUFeedURL"] as? String=="https://github.com/wow13022024/Glimmer/releases/latest/download/appcast.xml")
precondition(info["SUScheduledCheckInterval"] as? Int==43200)
precondition(info["SUShowReleaseNotes"] as? Bool==false)
for setting in ["SUEnableAutomaticChecks","SURequireSignedFeed","SURequireFeedBundleIdentifier","SUVerifyUpdateBeforeExtraction"] {
    precondition(info[setting] as? Bool==true)
}
let root=URL(fileURLWithPath:#filePath).deletingLastPathComponent().deletingLastPathComponent()
let rules=try Data(contentsOf:root.appendingPathComponent("Resources/ModelRules.json"))
let installed=try Data(contentsOf:app.url(forResource:"ModelRules",withExtension:"json")!)
precondition(installed==rules)
let key=try String(contentsOf:root.appendingPathComponent("Resources/UpdateKey.txt"),encoding:.utf8)
precondition(info["SUPublicEDKey"] as? String==key.trimmingCharacters(in:.whitespacesAndNewlines))
precondition(FileManager.default.fileExists(atPath:app.privateFrameworksURL!.appendingPathComponent("Sparkle.framework/Sparkle").path))
precondition(app.url(forResource:"Sparkle-LICENSE",withExtension:nil) != nil)
print(app.developmentLocalization ?? "-", app.localizations, app.preferredLocalizations, app.localizedInfoDictionary?["CFBundleDisplayName"] ?? "-")
precondition(app.developmentLocalization=="zh-Hans" && app.preferredLocalizations.first=="zh-Hans" && app.localizedInfoDictionary?["CFBundleDisplayName"] as? String=="Glimmer")
