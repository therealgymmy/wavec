import SwiftUI

/// iOS container stub. The real app is the watch target; this exists only
/// because a watch-only TestFlight record ships inside an iOS container
/// (same pattern as Move+Stress). It holds no state and no token.
@main
struct ContainerApp: App {
    var body: some Scene {
        WindowGroup {
            VStack(spacing: 12) {
                Image(systemName: "waveform.circle.fill")
                    .font(.system(size: 56))
                    .foregroundStyle(.pink)
                Text("WaveC Watch")
                    .font(.title.bold())
                Text("Open WaveC on your Apple Watch.\nPair it there with a Watch code from WaveC on your phone: Settings → Connect backend → Watch.")
                    .multilineTextAlignment(.center)
                    .foregroundStyle(.secondary)
            }
            .padding()
        }
    }
}
