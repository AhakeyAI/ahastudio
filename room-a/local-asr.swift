import Foundation
import AVFoundation
import Speech

// PCM comes from the trusted room's AudioWorklet. No microphone or file access here.
@main struct RoomTranscriber {
    static func fail(_ description: String) -> Never {
        FileHandle.standardError.write(Data(description.utf8))
        exit(1)
    }

    static func main() async {
        do {
            let zh = Locale(identifier: "zh-CN")
            let speech = await SpeechTranscriber.supportedLocale(equivalentTo: zh)
            let dictation = await DictationTranscriber.supportedLocale(equivalentTo: zh)
            let loaded = await SpeechTranscriber.installedLocales
            let other = await DictationTranscriber.installedLocales
            let install = CommandLine.arguments.contains("--install")
            if let l = speech, SpeechTranscriber.isAvailable, loaded.contains(l) {
                let m = SpeechTranscriber(locale: l, preset: .progressiveTranscription)
                try await run(m, results: m.results) { String($0.text.characters) }
            } else if let l = dictation, other.contains(l) {
                let m = DictationTranscriber(locale: l, preset: .progressiveShortDictation)
                try await run(m, results: m.results) { String($0.text.characters) }
            } else if install, let l = speech, SpeechTranscriber.isAvailable {
                let m = SpeechTranscriber(locale: l, preset: .progressiveTranscription)
                if let request = try await AssetInventory.assetInstallationRequest(supporting: [m]) {
                    try await request.downloadAndInstall()
                }
            } else { fail("本机尚未安装中文语音模型") }
        } catch { fail(error.localizedDescription) }
    }

    static func run<M: SpeechModule, R: SpeechModuleResult, S: AsyncSequence & Sendable>(
        _ m: M, results: S, text: @escaping @Sendable (R) -> String
    ) async throws where S.Element == R {
        guard let format = await m.availableCompatibleAudioFormats.first(where: {
            $0.channelCount == 1 && $0.sampleRate == 16000 && $0.commonFormat == .pcmFormatInt16
        }) else { fail("本机语音模型不支持 16kHz PCM") }
        if CommandLine.arguments.count > 1 { print("ready");return }
        let analyzer = SpeechAnalyzer(modules: [m])
        let stream = AsyncStream<AnalyzerInput>.makeStream()
        let output = Task {
            var confirmed = ""
            for try await item in results {
                let current = confirmed + text(item)
                if item.isFinal { confirmed = current }
                FileHandle.standardOutput.write(try JSONEncoder().encode(current) + Data([10]))
            }
        }
        try await analyzer.start(inputSequence: stream.stream)
        try await Task.detached {
            let input = FileHandle.standardInput
            var buffer = Data()
            while let data = try input.read(upToCount: 3200), !data.isEmpty {
                buffer.append(data)
                let size = buffer.count / 4
                if size == 0 { continue }
                let audio = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(size))!
                audio.frameLength = audio.frameCapacity
                buffer.withUnsafeBytes { bytes in
                    for i in 0..<size {
                        let value = bytes.loadUnaligned(fromByteOffset: i*4, as: Float.self)
                        audio.int16ChannelData![0][i] = Int16(max(-1, min(1,value))*32767)
                    }
                }
                buffer = Data(buffer.dropFirst(size*4))
                stream.continuation.yield(AnalyzerInput(buffer: audio))
            }
            stream.continuation.finish()
        }.value
        try await analyzer.finalizeAndFinishThroughEndOfInput()
        try await output.value
    }
}
