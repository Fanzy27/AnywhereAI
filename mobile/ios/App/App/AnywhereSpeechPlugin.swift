import AVFoundation
import Capacitor
import Foundation
import Speech

/**
 * Local on-device speech recognition plugin for AnywhereAI iOS.
 *
 * Privacy guarantee: strictly enforces `request.requiresOnDeviceRecognition = true` so recorded
 * audio is processed solely by Apple's on-device Speech engine and NEVER leaves the iPhone to
 * external servers. When an offline dictation model is not installed for the requested locale,
 * returns `on_device_unavailable` so the web layer can fall back to the user's own self-hosted
 * AnywhereAI Hub (via WKWebView audio capture) or show an explicit prompt.
 */
@objc(AnywhereSpeechPlugin)
public class AnywhereSpeechPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "AnywhereSpeechPlugin"
    public let jsName = "AnywhereSpeech"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getCapabilities", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestMicrophonePermission", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancel", returnType: CAPPluginReturnPromise)
    ]

    private let audioEngine = AVAudioEngine()
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var active = false
    private var userStopped = false
    private var latestText = ""
    private var lastLevelEmit: TimeInterval = 0

    private func micPermissionName() -> String {
        switch AVAudioSession.sharedInstance().recordPermission {
        case .granted: return "granted"
        case .denied: return "denied"
        default: return "prompt"
        }
    }

    private func speechPermissionName() -> String {
        switch SFSpeechRecognizer.authorizationStatus() {
        case .authorized: return "granted"
        case .denied, .restricted: return "denied"
        default: return "prompt"
        }
    }

    @objc public func getCapabilities(_ call: CAPPluginCall) {
        let lang = call.getString("language") ?? "zh-CN"
        let recognizer = SFSpeechRecognizer(locale: Locale(identifier: lang)) ?? SFSpeechRecognizer()
        let onDevice = recognizer?.supportsOnDeviceRecognition ?? false
        let hasInput = AVAudioSession.sharedInstance().isInputAvailable
        call.resolve([
            "platform": "ios",
            "hasMicrophone": hasInput,
            "onDeviceAvailable": hasInput && onDevice,
            "micPermission": micPermissionName(),
            "speechPermission": speechPermissionName()
        ])
    }

    @objc public func requestMicrophonePermission(_ call: CAPPluginCall) {
        AVAudioSession.sharedInstance().requestRecordPermission { granted in
            DispatchQueue.main.async {
                call.resolve([
                    "granted": granted,
                    "status": granted ? "granted" : self.micPermissionName()
                ])
            }
        }
    }

    @objc public func start(_ call: CAPPluginCall) {
        let lang = call.getString("language") ?? "zh-CN"
        AVAudioSession.sharedInstance().requestRecordPermission { micGranted in
            guard micGranted else {
                DispatchQueue.main.async {
                    call.reject("Microphone permission denied", "permission")
                }
                return
            }
            SFSpeechRecognizer.requestAuthorization { authStatus in
                DispatchQueue.main.async {
                    guard authStatus == .authorized else {
                        call.reject("Speech recognition permission denied", "permission")
                        return
                    }
                    self.beginOnDeviceSession(lang: lang, call: call)
                }
            }
        }
    }

    private func beginOnDeviceSession(lang: String, call: CAPPluginCall) {
        cleanupLocked()

        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: lang)) ?? SFSpeechRecognizer() else {
            call.reject("Speech recognizer unavailable for locale", "language_unsupported")
            return
        }
        guard recognizer.supportsOnDeviceRecognition else {
            call.reject("On-device speech recognition is unavailable for this language", "on_device_unavailable")
            return
        }
        guard recognizer.isAvailable else {
            call.reject("Speech recognizer is currently unavailable", "failed")
            return
        }

        do {
            let session = AVAudioSession.sharedInstance()
            guard session.isInputAvailable else {
                call.reject("No microphone detected", "device_missing")
                return
            }
            try session.setCategory(.record, mode: .measurement, options: .duckOthers)
            try session.setActive(true, options: .notifyOthersOnDeactivation)

            let request = SFSpeechAudioBufferRecognitionRequest()
            request.shouldReportPartialResults = true
            request.requiresOnDeviceRecognition = true
            recognitionRequest = request

            let inputNode = audioEngine.inputNode
            let format = inputNode.outputFormat(forBus: 0)
            guard format.channelCount > 0 else {
                cleanupLocked()
                call.reject("No microphone input channel available", "device_missing")
                return
            }

            active = true
            userStopped = false
            latestText = ""
            lastLevelEmit = 0

            inputNode.removeTap(onBus: 0)
            inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self, weak request] buffer, _ in
                guard let self = self, let req = request else { return }
                req.append(buffer)
                let now = CACurrentMediaTime()
                if now - self.lastLevelEmit >= 0.06 {
                    self.lastLevelEmit = now
                    let level = Self.computeRms(buffer: buffer)
                    DispatchQueue.main.async { [weak self] in
                        guard let self = self, self.active else { return }
                        self.notifyListeners("speechLevel", data: ["level": level])
                    }
                }
            }

            audioEngine.prepare()
            try audioEngine.start()

            recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
                DispatchQueue.main.async { [weak self] in
                    guard let self = self, self.active else { return }
                    if let result = result {
                        let text = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !text.isEmpty {
                            self.latestText = text
                            self.notifyListeners("speechPartial", data: ["text": text])
                        }
                        if result.isFinal {
                            let finalStr = self.latestText
                            self.cleanupLocked()
                            if finalStr.isEmpty {
                                self.notifyListeners("speechError", data: ["code": "silent", "message": "No speech recognized"])
                            } else {
                                self.notifyListeners("speechResult", data: ["text": finalStr])
                            }
                            return
                        }
                    }
                    if let error = error {
                        let fallback = self.latestText
                        let wasStopped = self.userStopped
                        self.cleanupLocked()
                        if !fallback.isEmpty && wasStopped {
                            self.notifyListeners("speechResult", data: ["text": fallback])
                            return
                        }
                        let nsErr = error as NSError
                        let code: String
                        if nsErr.code == 1110 || nsErr.code == 203 || nsErr.code == 216 {
                            code = "silent"
                        } else {
                            code = "failed"
                        }
                        self.notifyListeners("speechError", data: ["code": code, "message": error.localizedDescription])
                    }
                }
            }

            notifyListeners("speechReady", data: [:])
            call.resolve(["onDevice": true])
        } catch {
            cleanupLocked()
            call.reject(error.localizedDescription, "failed")
        }
    }

    @objc public func stop(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard self.active else {
                call.resolve()
                return
            }
            self.userStopped = true
            self.audioEngine.stop()
            self.audioEngine.inputNode.removeTap(onBus: 0)
            self.recognitionRequest?.endAudio()
            call.resolve()
        }
    }

    @objc public func cancel(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.cleanupLocked()
            call.resolve()
        }
    }

    private func cleanupLocked() {
        active = false
        userStopped = false
        latestText = ""
        if audioEngine.isRunning {
            audioEngine.stop()
        }
        audioEngine.inputNode.removeTap(onBus: 0)
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        recognitionTask?.cancel()
        recognitionTask = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private static func computeRms(buffer: AVAudioPCMBuffer) -> Float {
        guard let channel = buffer.floatChannelData?[0] else { return 0 }
        let frameCount = Int(buffer.frameLength)
        if frameCount == 0 { return 0 }
        var sum: Float = 0
        for i in 0..<frameCount {
            let s = channel[i]
            sum += s * s
        }
        let rms = sqrt(sum / Float(frameCount))
        return min(1.0, rms * 4.0)
    }
}
