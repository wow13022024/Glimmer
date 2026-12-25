#if !DEBUG
import AppKit
import Sparkle

/// Sparkle owns the schedule, signed feed, download and installation. Glimmer
/// owns the decision to interrupt a model and its in-memory conversations.
@MainActor final class AppUpdates:NSObject,SPUUpdaterDelegate {
    private let model:Model
    private lazy var controller=SPUStandardUpdaterController(startingUpdater:false,updaterDelegate:self,userDriverDelegate:nil)
    private var waiting:Task<Void,Never>?

    init(model:Model) { self.model=model }

    func start() {
        let updater=controller.updater
        model.configureUpdateChecks={ [weak updater] enabled in
            updater?.automaticallyChecksForUpdates=enabled
        }
        model.checkUpdates={ [weak updater] in
            guard let updater,updater.canCheckForUpdates else{return}
            updater.checkForUpdates()
        }
        if updater.automaticallyChecksForUpdates != model.autoCheckUpdates {
            updater.automaticallyChecksForUpdates=model.autoCheckUpdates
        }
        controller.startUpdater()
        if model.autoCheckUpdates && !updater.sessionInProgress {
            updater.checkForUpdatesInBackground()
        }
    }

    func updaterShouldRelaunchApplication(_ updater:SPUUpdater)->Bool {
        // A deferred install comes back through this gate after the last reply.
        if model.updateBusy {return waiting == nil}
        guard model.updateNeedsConfirmation else{return true}
        let prompt=NSAlert()
        prompt.messageText="现在安装更新并重启 Glimmer？"
        prompt.informativeText="重启会中断模型服务和共享连接，并清除临时对话和草稿。模型文件、用量和设置会保留。"
        prompt.addButton(withTitle:"更新并重启")
        prompt.addButton(withTitle:"稍后再说").keyEquivalent="\u{1b}"
        guard prompt.runModal() == .alertFirstButtonReturn else{return false}
        // Sparkle can postpone only once. A new request might have arrived
        // during this confirmation after we already used that postponement.
        if waiting != nil && model.updateBusy {
            model.showNotice("有新请求正在处理 请稍后更新")
            return false
        }
        return true
    }

    func updater(_ updater:SPUUpdater,shouldPostponeRelaunchForUpdate item:SUAppcastItem,
                 untilInvokingBlock install:@escaping ()->Void)->Bool {
        guard model.updateBusy else{return false}
        model.showNotice("当前请求完成后再更新")
        waiting=Task { [weak self] in
            while self?.model.updateBusy == true {
                do {try await Task.sleep(for:.milliseconds(500))} catch {return}
            }
            guard let self,!Task.isCancelled else{return}
            install()
            self.waiting=nil
        }
        return true
    }

    func updater(_ updater:SPUUpdater,didAbortWithError error:Error) {
        waiting?.cancel()
        waiting=nil
    }
}
#endif
