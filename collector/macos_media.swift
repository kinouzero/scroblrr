import AppKit
import CoreServices
import CryptoKit
import Foundation
import ImageIO
import UniformTypeIdentifiers

typealias Descriptor = NSAppleEventDescriptor

func code(_ literal: String) -> UInt32 {
    let bytes = literal.utf8
    precondition(bytes.count == 4)
    return bytes.reduce(0) { ($0 << 8) | UInt32($1) }
}

func specifier(_ target: String, container: Descriptor = .null(), form: String, key: Descriptor) throws -> Descriptor {
    guard var source = container.aeDesc?.pointee, var selection = key.aeDesc?.pointee else {
        throw ProbeError.missingData
    }
    var result = AEDesc()
    let status = withExtendedLifetime((container, key)) {
        CreateObjSpecifier(code(target), &source, code(form), &selection, false, &result)
    }
    guard status == noErr else { throw ProbeError.application(Int(status)) }
    return Descriptor(aeDescNoCopy: &result)
}

enum ProbeError: Error {
    case missingData
    case application(Int)
}

struct AppEndpoint {
    let target: Descriptor

    func property(_ name: String, in container: Descriptor = .null()) throws -> Descriptor {
        let object = try specifier("prop", container: container, form: "prop", key: Descriptor(typeCode: code(name)))
        return try read(object)
    }

    func read(_ object: Descriptor) throws -> Descriptor {
        let event = Descriptor(eventClass: code("core"), eventID: code("getd"), targetDescriptor: target,
                               returnID: AEReturnID(kAutoGenerateReturnID), transactionID: AETransactionID(kAnyTransactionID))
        event.setParam(object, forKeyword: code("----"))
        let noConsentPrompt = Descriptor.SendOptions(rawValue: UInt(kAEDoNotPromptForUserConsent))
        let options: Descriptor.SendOptions = [.waitForReply, .neverInteract, noConsentPrompt]
        let reply = try event.sendEvent(options: options, timeout: 1.5)
        if let status = reply.paramDescriptor(forKeyword: code("errn"))?.int32Value, status != 0 {
            throw ProbeError.application(Int(status))
        }
        guard let value = reply.paramDescriptor(forKeyword: code("----")) else {
            throw ProbeError.missingData
        }
        return value
    }
}

struct Reading: Codable {
    let app: String
    var state: String
    var title: String?
    var series: String?
    var kind: String?
    var season: Int?
    var episode: Int?
    var duration: Double?
    var position: Double?
    var artworkKey: String?
}

func appState(_ value: UInt32) -> String {
    switch value {
    case code("kPSP"): return "playing"
    case code("kPSp"): return "paused"
    case code("kPSS"): return "idle"
    default: return "unavailable"
    }
}

func seconds(_ descriptor: Descriptor?) -> Double? {
    guard let seconds = descriptor?.coerce(toDescriptorType: code("doub"))?.doubleValue,
          seconds.isFinite, seconds >= 0 else { return nil }
    return seconds
}

func number(_ descriptor: Descriptor?) -> Int? {
    descriptor?.coerce(toDescriptorType: code("long")).map { Int($0.int32Value) }
}

func title(_ descriptor: Descriptor?) -> String? {
    descriptor?.stringValue.map { String($0.prefix(200)) }
}

func artworkKey(app: String, track: Descriptor, title: String?) -> String? {
    guard let title, !title.isEmpty else { return nil }
    let data = Data("\(app)\0\(title)\0".utf8) + track.data
    return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

func jpegThumbnail(_ data: Data) -> Data? {
    guard !data.isEmpty, data.count <= 8 * 1024 * 1024,
          let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
          let type = CGImageSourceGetType(source) as String?,
          [UTType.jpeg.identifier, UTType.png.identifier].contains(type),
          let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let width = properties[kCGImagePropertyPixelWidth] as? Int,
          let height = properties[kCGImagePropertyPixelHeight] as? Int,
          (1...8192).contains(width), (1...8192).contains(height), width * height <= 32000000 else { return nil }
    let options = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                   kCGImageSourceCreateThumbnailWithTransform: true,
                   kCGImageSourceThumbnailMaxPixelSize: 320] as CFDictionary
    guard let thumbnail = CGImageSourceCreateThumbnailAtIndex(source, 0, options) else { return nil }
    for quality in [0.82, 0.66, 0.50] {
        let output = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(output, UTType.jpeg.identifier as CFString, 1, nil) else {
            return nil
        }
        CGImageDestinationAddImage(destination, thumbnail, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        if CGImageDestinationFinalize(destination), output.length > 0, output.length <= 96 * 1024 {
            return output as Data
        }
    }
    return nil
}

func trackArtwork(app: String, endpoint: AppEndpoint, expectedKey: String) throws -> Data? {
    let active = ["playing", "paused"]
    guard active.contains(appState(try endpoint.property("pPlS").enumCodeValue)) else { return nil }
    let track = try endpoint.property("pTrk")
    guard track.descriptorType == code("obj "),
          artworkKey(app: app, track: track, title: title(try endpoint.property("pnam", in: track))) == expectedKey else {
        return nil
    }
    let artwork = try specifier("cArt", container: track, form: "indx", key: Descriptor(int32: 1))
    let raw = try endpoint.property("pRaw", in: artwork)
    let current = try endpoint.property("pTrk")
    let state = appState(try endpoint.property("pPlS").enumCodeValue)
    guard active.contains(state), current.descriptorType == track.descriptorType,
          artworkKey(app: app, track: current, title: title(try endpoint.property("pnam", in: current))) == expectedKey else {
        return nil
    }
    return jpegThumbnail(raw.data)
}

func trackReading(app: String, endpoint: AppEndpoint) throws -> Reading {
    var reading = Reading(app: app, state: appState(try endpoint.property("pPlS").enumCodeValue))
    guard ["playing", "paused"].contains(reading.state) else { return reading }
    guard let track = try? endpoint.property("pTrk"), track.descriptorType == code("obj ") else {
        reading.title = title(try? endpoint.property("pStT"))
        return reading
    }
    reading.title = title(try? endpoint.property("pnam", in: track))
    reading.duration = seconds(try? endpoint.property("pDur", in: track))
    reading.position = seconds(try? endpoint.property("pPos"))
    if app == "tv" {
        switch (try? endpoint.property("pMdK", in: track))?.enumCodeValue {
        case code("kVdM"):
            reading.kind = "movie"
        case code("kVdT"):
            reading.kind = "episode"
            reading.series = title(try? endpoint.property("pShw", in: track))
            reading.season = number(try? endpoint.property("pSeN", in: track))
            reading.episode = number(try? endpoint.property("pEpN", in: track))
        default:
            break
        }
    }
    guard let current = try? endpoint.property("pTrk"), current.descriptorType == track.descriptorType,
          current.data == track.data else { return Reading(app: app, state: "unavailable") }
    reading.artworkKey = artworkKey(app: app, track: track, title: reading.title)
    return reading
}

func quickTimeReading(endpoint: AppEndpoint) throws -> Reading {
    let document = try specifier("docu", form: "indx", key: Descriptor(int32: 1))
    let playing: Bool
    do {
        playing = try endpoint.property("play", in: document).booleanValue
    } catch ProbeError.application(let status) where status == -1728 {
        return Reading(app: "quicktime", state: "idle")
    }
    let position = seconds(try? endpoint.property("time", in: document))
    guard playing || (position ?? 0) > 0 else { return Reading(app: "quicktime", state: "idle") }
    return Reading(app: "quicktime", state: playing ? "playing" : "paused",
                   title: title(try? endpoint.property("pnam", in: document)),
                   duration: seconds(try? endpoint.property("durn", in: document)), position: position)
}

let supportedApps = [("tv", "com.apple.TV"), ("music", "com.apple.Music"), ("quicktime", "com.apple.QuickTimePlayerX")]

func runningEndpoint(_ bundle: String) -> AppEndpoint? {
    guard let process = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first,
          !process.isTerminated else { return nil }
    return AppEndpoint(target: Descriptor(processIdentifier: process.processIdentifier))
}

func permissionRequired(_ error: Error) -> Bool {
    let status: Int
    if case ProbeError.application(let number) = error {
        status = number
    } else {
        status = (error as NSError).code
    }
    return [-1743, -1744].contains(status)
}

#if !STREAMRR_TEST
@main struct MacMediaProbe {
    static func main() throws {
        let args = Array(CommandLine.arguments.dropFirst())
        if args.count == 3 && args[0] == "--artwork" {
            guard ["tv", "music"].contains(args[1]), args[2].range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil,
                  let bundle = supportedApps.first(where: { $0.0 == args[1] })?.1 else { exit(2) }
            if let endpoint = runningEndpoint(bundle),
               let data = try? trackArtwork(app: args[1], endpoint: endpoint, expectedKey: args[2]) {
                try FileHandle.standardOutput.write(contentsOf: data)
            }
            return
        }
        let authorize = args == ["--authorize"]
        guard authorize || args.isEmpty else { exit(2) }
        var readings = [Reading]()
        for (app, bundle) in supportedApps {
            guard let endpoint = runningEndpoint(bundle) else { continue }
            do {
                if authorize {
                    if let target = endpoint.target.aeDesc {
                        let status = AEDeterminePermissionToAutomateTarget(target, code("core"), code("getd"), true)
                        readings.append(Reading(app: app, state: status == noErr ? "authorized" : "permission-required"))
                    }
                } else {
                    readings.append(try app == "quicktime" ? quickTimeReading(endpoint: endpoint) :
                                    trackReading(app: app, endpoint: endpoint))
                }
            } catch {
                readings.append(Reading(app: app, state: permissionRequired(error) ? "permission-required" : "unavailable"))
            }
        }
        try FileHandle.standardOutput.write(contentsOf: JSONEncoder().encode(readings))
    }
}
#endif
