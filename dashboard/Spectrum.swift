// One Core Audio tap, one 2048-sample analysis window. Only normalized
// frequency levels are written to the parent. No audio sink or file output.
import Foundation
import CoreAudio
import Accelerate

let size = 2048
let bandCount = 24

func emit(_ object: [String: Any]) {
    guard var data = try? JSONSerialization.data(withJSONObject: object) else { return }
    data.append(10)
    FileHandle.standardOutput.write(data)
}

// An armed tap that has never received audio needs no reset. Once Core
// Audio starts delivering buffers it can hold an idle-sleep assertion even
// after playback ends. Use monotonic time so a stalled callback also expires.
struct TapIdleTimer {
    private var lastActive: TimeInterval?

    mutating func observe(_ levels: [Float], at now: TimeInterval) {
        if lastActive == nil || levels.contains(where: { $0 > 0 }) {
            lastActive = now
        }
    }

    func expired(at now: TimeInterval) -> Bool {
        guard let lastActive else { return false }
        return now - lastActive >= 30
    }
}

final class Spectrum {
    // Read and write only on the analysis queue.
    private(set) var idle = TapIdleTimer()
    private var window = [Float](repeating: 0, count: size)
    private let fft = vDSP_create_fftsetup(11, FFTRadix(kFFTRadix2))!
    private let edges: [Int]
    private var samples = [Float](repeating: 0, count: size)
    private var cursor = 0

    init(rate: Double) {
        vDSP_hann_window(&window, vDSP_Length(size), Int32(vDSP_HANN_NORM))
        edges = (0...bandCount).map { index in
            let hz = 40.0 * pow(400.0, Double(index) / Double(bandCount))
            return min(size / 2 - 1, max(1, Int(ceil(hz * Double(size) / rate))))
        }
    }

    deinit { vDSP_destroy_fftsetup(fft) }

    func push(_ value: Float) {
        samples[cursor] = value
        cursor += 1
        if cursor == size {
            cursor = 0
            let levels = analyze(samples)
            idle.observe(levels, at: ProcessInfo.processInfo.systemUptime)
            emit(["levels": levels])
        }
    }

    func analyze(_ input: [Float]) -> [Float] {
        var re = vDSP.multiply(input, window)
        var im = [Float](repeating: 0, count: size)
        var power = [Float](repeating: 0, count: size / 2)
        re.withUnsafeMutableBufferPointer { real in
            im.withUnsafeMutableBufferPointer { imaginary in
                var split = DSPSplitComplex(realp: real.baseAddress!, imagp: imaginary.baseAddress!)
                vDSP_fft_zip(fft, &split, 1, 11, FFTDirection(kFFTDirection_Forward))
                vDSP_zvmags(&split, 1, &power, 1, vDSP_Length(size / 2))
            }
        }
        return (0..<bandCount).map { i in
            let start = edges[i]
            let end = max(start + 1, edges[i + 1])
            let peak = power[start..<end].max() ?? 0
            let amplitude = 2 * sqrt(peak) / Float(size)
            let db = 20 * log10f(max(amplitude, 0.000001))
            return min(1, max(0, (db + 65) / 50))
        }
    }
}

enum Failure: String, Error { case permission, format, device, start, unsupported }

func check(_ status: OSStatus, _ failure: Failure) throws {
    if status == kAudioDevicePermissionsError { throw Failure.permission }
    if status != noErr { throw failure }
}

func defaultOutput() throws -> AudioObjectID {
    var property = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice,
        mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var output = AudioObjectID(0)
    var bytes = UInt32(MemoryLayout.size(ofValue: output))
    try check(AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject),
        &property, 0, nil, &bytes, &output), .device)
    return output
}

@available(macOS 14.2, *)
func capture() throws -> Bool {
    let output = try defaultOutput()
    guard output != kAudioObjectUnknown else { throw Failure.device }
    let description = CATapDescription(monoGlobalTapButExcludeProcesses: [])
    description.name = "Hermes Audio Visualizer"
    description.isPrivate = true
    description.muteBehavior = .unmuted
    var tap = AudioObjectID(0)
    try check(AudioHardwareCreateProcessTap(description, &tap), .start)
    defer { AudioHardwareDestroyProcessTap(tap) }

    var address = AudioObjectPropertyAddress(mSelector: kAudioTapPropertyFormat,
        mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var format = AudioStreamBasicDescription()
    var bytes = UInt32(MemoryLayout.size(ofValue: format))
    try check(AudioObjectGetPropertyData(tap, &address, 0, nil, &bytes, &format), .format)
    guard format.mSampleRate > 0, format.mFormatID == kAudioFormatLinearPCM,
          format.mFormatFlags & kAudioFormatFlagIsFloat != 0,
          format.mBitsPerChannel == 32 else { throw Failure.format }

    let properties: [String: Any] = [
        kAudioAggregateDeviceNameKey: description.name,
        kAudioAggregateDeviceUIDKey: UUID().uuidString,
        kAudioAggregateDeviceIsPrivateKey: true,
        kAudioAggregateDeviceTapAutoStartKey: true,
        kAudioAggregateDeviceTapListKey: [[kAudioSubTapUIDKey: description.uuid.uuidString]]
    ]
    var device = AudioObjectID(0)
    try check(AudioHardwareCreateAggregateDevice(properties as CFDictionary, &device), .device)
    defer { AudioHardwareDestroyAggregateDevice(device) }
    let spectrum = Spectrum(rate: format.mSampleRate)
    let queue = DispatchQueue(label: "audio.visualizer.analysis", qos: .userInitiated)
    // Bounded handoff. Never block the Core Audio callback on FFT or stdout.
    let pending = DispatchSemaphore(value: 8)
    var proc: AudioDeviceIOProcID?
    let result = AudioDeviceCreateIOProcIDWithBlock(&proc, device, nil) { _, input, _, _, _ in
        let buffer = input.pointee.mBuffers
        guard let ptr = buffer.mData, buffer.mDataByteSize > 0,
              pending.wait(timeout: .now()) == .success else { return }
        let values = Array(UnsafeBufferPointer(start: ptr.assumingMemoryBound(to: Float.self),
            count: Int(buffer.mDataByteSize) / MemoryLayout<Float>.size))
        let channels = max(1, Int(buffer.mNumberChannels))
        queue.async {
            defer { pending.signal() }
            for i in stride(from: 0, to: values.count, by: channels) {
                spectrum.push(values[i])
            }
        }
    }
    try check(result, .start)
    guard let proc else { throw Failure.start }
    defer { AudioDeviceDestroyIOProcID(device, proc) }
    try check(AudioDeviceStart(device, proc), .start)
    defer { AudioDeviceStop(device, proc) }
    emit(["ready": true])
    // Poll outside the real-time callback, even when no samples arrive.
    // EOF stops capture immediately. Rebuild the entire tap on route changes
    // so the analyzer uses the new device's actual sample rate.
    var input = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
    while true {
        let result = poll(&input, 1, 750)
        if result == -1 && errno == EINTR { continue }
        if result != 0 { return false }
        let silent = queue.sync {
            spectrum.idle.expired(at: ProcessInfo.processInfo.systemUptime)
        }
        if silent { return true }
        if try defaultOutput() != output { return true }
        var current = AudioStreamBasicDescription()
        let status = AudioObjectGetPropertyData(tap, &address, 0, nil, &bytes, &current)
        if status != noErr || current.mSampleRate != format.mSampleRate { return true }
    }
}

if CommandLine.arguments.dropFirst() == ["--self-test"] {
    let analyzer = Spectrum(rate: 48000)
    for hz in [0, 80, 220, 500, 1000, 2300, 5000, 9000] {
        let input = (0..<size).map { Float(850.0/32768 * sin(Double($0 * hz) * 2 * .pi / 48000)) }
        emit(["hz": hz, "levels": analyzer.analyze(input)])
    }
} else if CommandLine.arguments.dropFirst() == ["--idle-self-test"] {
    var timer = TapIdleTimer()
    let silence = [Float](repeating: 0, count: bandCount)
    let waiting = timer.expired(at: 120)
    timer.observe(silence, at: 121)
    timer.observe(silence, at: 150)
    let quiet = timer.expired(at: 151)
    timer = TapIdleTimer()
    timer.observe([1], at: 200)
    timer.observe(silence, at: 229)
    timer.observe([0.01], at: 229.5)
    timer.observe(silence, at: 230)
    emit(["waiting": waiting, "quiet": quiet, "before": timer.expired(at: 259.49),
          "after": timer.expired(at: 259.5), "rearmed": TapIdleTimer().expired(at: 300)])
} else {
    do {
        guard #available(macOS 14.2, *) else { throw Failure.unsupported }
        while try capture() {
            // Allow the new device to settle before creating its tap.
            usleep(300_000)
        }
    } catch {
        emit(["error": (error as? Failure)?.rawValue ?? "start"])
        exit(1)
    }
}
