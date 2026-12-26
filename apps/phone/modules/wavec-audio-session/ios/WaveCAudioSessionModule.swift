import AVFoundation
import ExpoModulesCore

// Dec 18 2026: the predecessor app suspended ~50s after backgrounding despite
// UIBackgroundModes=[audio] in the IPA, expo-audio plugin
// enableBackgroundPlayback, shouldPlayInBackground=true, doNotMix.
// JS-side setAudioModeAsync success is not proof the shared
// AVAudioSession actually became .playback+active. This module:
//  1. Forces category .playback (mode .default, no options) + setActive
//     at native module creation — before any JS player exists.
//  2. Re-asserts category+active when the app enters background
//     (cheap, idempotent; category change while active is immediate).
//  3. Exposes diagnostics so the event log records the REAL category,
//     mode, options, route, and other-audio state at play/background.
public class WaveCAudioSessionModule: Module {
  private func configureSession() -> String {
    let session = AVAudioSession.sharedInstance()
    do {
      try session.setCategory(.playback, mode: .default, options: [])
      try session.setActive(true, options: [])
      return "ok"
    } catch {
      return "error:\(error.localizedDescription)"
    }
  }

  private func diagnostics() -> [String: Any] {
    let session = AVAudioSession.sharedInstance()
    let outputs = session.currentRoute.outputs.map { "\($0.portType.rawValue):\($0.portName)" }
    return [
      "category": session.category.rawValue,
      "mode": session.mode.rawValue,
      "options": session.categoryOptions.rawValue,
      "isOtherAudioPlaying": session.isOtherAudioPlaying,
      "secondaryAudioShouldBeSilencedHint": session.secondaryAudioShouldBeSilencedHint,
      "outputVolume": session.outputVolume,
      "outputs": outputs,
    ]
  }

  public func definition() -> ModuleDefinition {
    Name("WaveCAudioSession")

    OnCreate {
      _ = self.configureSession()
    }

    OnAppEntersBackground {
      _ = self.configureSession()
    }

    AsyncFunction("configure") { () -> [String: Any] in
      let result = self.configureSession()
      var diag = self.diagnostics()
      diag["result"] = result
      return diag
    }

    AsyncFunction("diagnostics") { () -> [String: Any] in
      return self.diagnostics()
    }
  }
}
