import Foundation
let app = Bundle(path:CommandLine.arguments[1])!
precondition(app.bundleIdentifier=="local.mooebing.glimmer")
print(app.developmentLocalization ?? "-", app.localizations, app.preferredLocalizations, app.localizedInfoDictionary?["CFBundleDisplayName"] ?? "-")
precondition(app.developmentLocalization=="zh-Hans" && app.preferredLocalizations.first=="zh-Hans" && app.localizedInfoDictionary?["CFBundleDisplayName"] as? String=="Glimmer")
