import CoreServices
import Foundation
import ImageIO
import UniformTypeIdentifiers

func field(_ descriptor: Descriptor, _ name: String) -> Descriptor? {
    guard let container = descriptor.aeDesc else { return nil }
    var result = AEDesc()
    guard AEGetParamDesc(container, code(name), code("****"), &result) == noErr else { return nil }
    return Descriptor(aeDescNoCopy: &result)
}

@main struct ProbeTests {
    static func main() throws {
        let property = try specifier("prop", form: "prop", key: Descriptor(typeCode: code("pPos")))
        precondition(property.descriptorType == code("obj "))
        precondition(field(property, "want")?.typeCodeValue == code("prop"))
        precondition(field(property, "seld")?.typeCodeValue == code("pPos"))
        let document = try specifier("docu", form: "indx", key: Descriptor(int32: 1))
        precondition(field(document, "seld")?.int32Value == 1)
        precondition(appState(code("kPSP")) == "playing")
        precondition(appState(code("kPSp")) == "paused")
        precondition(appState(code("kPSS")) == "idle")
        precondition(appState(code("kPSF")) == "unavailable")
        precondition(seconds(Descriptor(double: 12.5)) == 12.5)
        precondition(seconds(Descriptor(double: -1)) == nil)
        precondition(number(Descriptor(int32: 0)) == 0)
        precondition(permissionRequired(ProbeError.application(-1744)))
        precondition(!permissionRequired(ProbeError.application(-1728)))
        let artwork = try specifier("cArt", container: document, form: "indx", key: Descriptor(int32: 1))
        precondition(field(artwork, "want")?.typeCodeValue == code("cArt"))
        let key = artworkKey(app: "tv", track: document, title: "First episode")
        precondition(key?.count == 64)
        precondition(key != artworkKey(app: "tv", track: document, title: "Second episode"))
        precondition(jpegThumbnail(Data("not an image".utf8)) == nil)
        let canvas = CGContext(data: nil, width: 800, height: 450, bitsPerComponent: 8, bytesPerRow: 0,
                               space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        canvas.setFillColor(red: 0.3, green: 0.4, blue: 0.8, alpha: 1)
        canvas.fill(CGRect(x: 0, y: 0, width: 800, height: 450))
        let original = NSMutableData()
        let destination = CGImageDestinationCreateWithData(original, UTType.png.identifier as CFString, 1, nil)!
        CGImageDestinationAddImage(destination, canvas.makeImage()!, nil)
        precondition(CGImageDestinationFinalize(destination))
        let thumbnail = jpegThumbnail(original as Data)!
        precondition(thumbnail.count <= 96 * 1024 && thumbnail.starts(with: [0xff, 0xd8, 0xff]))
        let thumbnailSource = CGImageSourceCreateWithData(thumbnail as CFData, nil)!
        let decoded = CGImageSourceCreateImageAtIndex(thumbnailSource, 0, nil)!
        precondition(decoded.width == 320 && decoded.height == 180)
        print("macOS Apple Event descriptor fixtures passed.")
    }
}
