import SwiftUI
import WatchKit

/// Background URLSession relaunch: when discretionary downloads finish
/// while the app is suspended, watchOS relaunches us with a
/// WKURLSessionRefreshBackgroundTask. Hand its completion to the
/// download manager; setTaskCompleted only after session events drain.
final class AppDelegate: NSObject, WKApplicationDelegate {
    var downloads: DownloadManager?

    func handle(_ backgroundTasks: Set<WKRefreshBackgroundTask>) {
        for task in backgroundTasks {
            if let urlTask = task as? WKURLSessionRefreshBackgroundTask {
                if let downloads {
                    downloads.handleBackgroundEvents {
                        urlTask.setTaskCompletedWithSnapshot(false)
                    }
                } else {
                    urlTask.setTaskCompletedWithSnapshot(false)
                }
            } else {
                task.setTaskCompletedWithSnapshot(false)
            }
        }
    }
}

@main
struct WaveCWatchApp: App {
    @WKApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @StateObject private var state = AppState()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(state)
                .environmentObject(state.engine)
                .environmentObject(state.library)
                .environmentObject(state.downloads)
                .environmentObject(state.podcasts)
                .environmentObject(ArtworkCacheStore.shared)
                .onAppear {
                    delegate.downloads = state.downloads
                    state.onLaunch()
                }
                .onChange(of: scenePhase) { _, phase in
                    switch phase {
                    case .active: state.onForeground()
                    case .background: state.onBackground()
                    default: break
                    }
                }
        }
    }
}
