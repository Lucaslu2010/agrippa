// Guardian STT shim — the system recognizer, exposed to Rust over stdout.
//
// This is the smallest possible bridge: Speech.framework is Objective-C/Swift
// only, so a few lines of Swift beat hand-rolled FFI bindings. The same
// SFSpeechRecognizer class backs iOS, so this file ports there unchanged; only
// the audio session setup differs.
//
// Build:  swiftc -O guardian-stt.swift -o guardian-stt
// Usage:  guardian-stt          # listen until silence, print transcript, exit
//
// Prints the transcript to stdout and exits 0. On failure, prints the reason to
// stderr and exits non-zero, so the Rust side can distinguish "heard nothing"
// from "recognizer is unavailable".

import AVFoundation
import Foundation
import Speech

/// Stop after this much silence — the caller wants one utterance, not a stream.
let silenceTimeout = 1.5
let hardTimeout = 30.0

func fail(_ msg: String) -> Never {
    FileHandle.standardError.write("guardian-stt: \(msg)\n".data(using: .utf8)!)
    exit(1)
}

// Authorization is a one-time system prompt; without it there is nothing to do.
var authorized = false
let authGate = DispatchSemaphore(value: 0)
SFSpeechRecognizer.requestAuthorization { status in
    authorized = (status == .authorized)
    authGate.signal()
}
authGate.wait()
guard authorized else {
    fail("speech recognition not authorized (grant it in System Settings > Privacy & Security > Speech Recognition)")
}

guard let recognizer = SFSpeechRecognizer(), recognizer.isAvailable else {
    fail("no recognizer available for this locale")
}

let request = SFSpeechAudioBufferRecognitionRequest()
request.shouldReportPartialResults = true
// Keep audio on the device. Slightly lower accuracy, but no upload and it works
// offline — the right trade for something always listening.
if recognizer.supportsOnDeviceRecognition {
    request.requiresOnDeviceRecognition = true
}

let engine = AVAudioEngine()
let input = engine.inputNode
input.installTap(onBus: 0, bufferSize: 1024, format: input.outputFormat(forBus: 0)) { buffer, _ in
    request.append(buffer)
}

engine.prepare()
do {
    try engine.start()
} catch {
    fail("could not start audio input: \(error.localizedDescription)")
}

var transcript = ""
var finished = false
let done = DispatchSemaphore(value: 0)
// Debounced by every partial result, so it fires only once speech actually stops.
var silenceTimer: DispatchWorkItem?

func finish() {
    guard !finished else { return }
    finished = true
    silenceTimer?.cancel()
    engine.stop()
    input.removeTap(onBus: 0)
    request.endAudio()
    done.signal()
}

let task = recognizer.recognitionTask(with: request) { result, error in
    if let result {
        transcript = result.bestTranscription.formattedString
        silenceTimer?.cancel()
        let t = DispatchWorkItem { finish() }
        silenceTimer = t
        DispatchQueue.main.asyncAfter(deadline: .now() + silenceTimeout, execute: t)
    }
    // Any error after we already have words is just the tail of a good capture.
    if error != nil || result?.isFinal == true {
        if transcript.isEmpty, let error {
            FileHandle.standardError.write("guardian-stt: \(error.localizedDescription)\n".data(using: .utf8)!)
        }
        finish()
    }
}

DispatchQueue.main.asyncAfter(deadline: .now() + hardTimeout) { finish() }

// Speech callbacks are delivered on the main queue, so pump it while waiting.
while done.wait(timeout: .now() + 0.05) == .timedOut {
    RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))
}
task.cancel()

let text = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
guard !text.isEmpty else {
    fail("heard nothing")
}
print(text)
