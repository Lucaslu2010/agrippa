import AppKit
import CryptoKit
import ImageIO
import UniformTypeIdentifiers
import WebKit

final class ConversationWebView: WKWebView {
    private var pendingDrop: PastedFiles.Source?
    private var dropSequence = 0

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        // Capture the drag before WebKit dispatches the DOM event in its web process.
        // The ordinary clipboard can hold a completely different selection.
        pendingDrop = PastedFiles.selection(from: sender.draggingPasteboard)
        let accepted = super.performDragOperation(sender)
        guard accepted, pendingDrop != nil else { pendingDrop = nil; return accepted }
        dropSequence += 1
        let sequence = dropSequence
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
            if self?.dropSequence == sequence { self?.pendingDrop = nil }
        }
        return accepted
    }

    func takeDrop() -> PastedFiles.Source {
        defer { pendingDrop = nil }
        return pendingDrop ?? .failure(.unavailable)
    }
}

final class PastedFiles {
    enum Failure: String, Error { case tooMany, folder, unavailable, empty, changed }
    enum Source {
        case text(String), files([URL]), image(Data), failure(Failure)
    }

    private let queue = DispatchQueue(label: "dev.agrippa.paste", qos: .userInitiated)
    private let scratch = FileManager.default.temporaryDirectory.appendingPathComponent("Agrippa-\(UUID().uuidString)")
    private let imageLimit = 32 * 1024 * 1024
    private let imageTypes: Set<String> = ["png", "jpg", "jpeg", "heif", "heic", "gif", "webp", "bmp", "tif", "tiff", "avif"]

    // File managers may include non-file pasteboard items with copy metadata.
    // Require every advertised file, preserving order and rejecting partial batches.
    static func selection(from board: NSPasteboard) -> Source? {
        let count = (board.pasteboardItems ?? []).filter { $0.types.contains(.fileURL) }.count
        guard count > 0 else { return nil }
        guard count <= 8 else { return .failure(.tooMany) }
        let objects = board.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true])
        let urls = (objects as? [NSURL] ?? []).compactMap { $0.filePathURL }
        guard urls.count == count else { return .failure(.unavailable) }
        return .files(urls)
    }

    static func paste(_ text: String, names: [String]? = nil, from board: NSPasteboard = .general) -> Source {
        if !text.isEmpty {
            guard text.utf8.count <= 32768, let actual = board.string(forType: .string),
                  actual.replacingOccurrences(of: "\r\n", with: "\n") == text.replacingOccurrences(of: "\r\n", with: "\n")
            else { return .failure(.empty) }
            return .text(actual)
        }
        if let selection = selection(from: board) {
            if case .files(let urls) = selection, let names, !names.isEmpty, names != urls.map(\.lastPathComponent) {
                return .failure(.changed)
            }
            return selection
        }
        if let data = board.data(forType: .png) ?? board.data(forType: .tiff) {
            return .image(data)
        }
        return .failure(names == nil ? .empty : .unavailable)
    }

    func read(_ source: Source, completion: @escaping (Result<[[String: Any]], Failure>) -> Void) {
        queue.async {
            let result = self.previewResult(source)
            DispatchQueue.main.async { completion(result) }
        }
    }

    func clear() {
        queue.sync { try? FileManager.default.removeItem(at: scratch) }
    }

    private func fingerprint(_ url: URL, size: Int) -> String? {
        guard size <= imageLimit, size >= 0, let file = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? file.close() }
        do {
            let bytes = try file.read(upToCount: size + 1) ?? Data()
            guard bytes.count == size else { return nil }
            return SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        } catch { return nil }
    }

    func verify(_ files: [(path: String, size: Int, sha256: String?)], requireDigest: Bool,
                completion: @escaping (Bool) -> Void) {
        queue.async {
            let ok = files.allSatisfy { file in
                let url = URL(fileURLWithPath: file.path)
                guard let info = try? url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey, .volumeIsLocalKey]),
                      info.isRegularFile == true, info.isSymbolicLink != true, info.fileSize == file.size,
                      info.volumeIsLocal != false else { return false }
                guard let expected = file.sha256 else { return !requireDigest }
                return self.fingerprint(url, size: file.size) == expected
            }
            DispatchQueue.main.async { completion(ok) }
        }
    }

    func previewResult(_ source: Source) -> Result<[[String: Any]], Failure> {
        let urls: [URL]
        switch source {
        case .failure(let reason): return .failure(reason)
        case .files(let paths): urls = paths
        case .text(let text):
            let paths = text.trimmingCharacters(in: .whitespacesAndNewlines).split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
            guard paths.count <= 8 else { return .failure(.tooMany) }
            urls = paths.compactMap { localFile(String($0)) }
            guard urls.count == paths.count else { return .failure(.unavailable) }
        case .image(let bytes):
            guard bytes.count <= imageLimit,
                  let source = CGImageSourceCreateWithData(bytes as CFData, nil),
                  validSize(source), let image = CGImageSourceCreateImageAtIndex(source, 0, nil),
                  let data = png(image), data.count <= imageLimit else { return .failure(.unavailable) }
            let url = scratch.appendingPathComponent("Paste-\(UUID().uuidString.prefix(8)).png")
            do {
                try FileManager.default.createDirectory(at: scratch, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
                try data.write(to: url, options: .withoutOverwriting)
            } catch { return .failure(.unavailable) }
            urls = [url]
        }
        guard !urls.isEmpty else { return .failure(.empty) }
        guard urls.count <= 8 else { return .failure(.tooMany) }
        var result: [[String: Any]] = []
        for url in urls {
            guard url.isFileURL, ["", "localhost"].contains(url.host?.lowercased() ?? ""),
                  url.port == nil, url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
                  AttachmentReference.validPath(url.path),
                  let properties = try? url.resourceValues(forKeys: [.isRegularFileKey, .isDirectoryKey, .isSymbolicLinkKey, .fileSizeKey, .volumeIsLocalKey]),
                  properties.isSymbolicLink != true, properties.volumeIsLocal != false else { return .failure(.unavailable) }
            if properties.isDirectory == true { return .failure(.folder) }
            guard properties.isRegularFile == true, let size = properties.fileSize else { return .failure(.unavailable) }
            var row: [String: Any] = ["path": url.path, "name": url.lastPathComponent, "size": size]
            row["sha256"] = fingerprint(url, size: size)
            if size <= imageLimit, imageTypes.contains(url.pathExtension.lowercased()),
               let source = CGImageSourceCreateWithURL(url as CFURL, nil), validSize(source) {
                let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                    kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: 224]
                if let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary), let data = png(image) {
                    row["thumbnail"] = "data:image/png;base64," + data.base64EncodedString()
                }
            }
            result.append(row)
        }
        return .success(result)
    }

    private func localFile(_ text: String) -> URL? {
        var path = text.trimmingCharacters(in: .whitespaces)
        if path.count >= 2, path.first == path.last, path.first == "'" || path.first == "\"" {
            path = String(path.dropFirst().dropLast())
        }
        if path.lowercased().hasPrefix("file://") { return URL(string: path) }
        if path.hasPrefix("~/") { path = (path as NSString).expandingTildeInPath }
        guard AttachmentReference.validPath(path) else { return nil }
        return URL(fileURLWithPath: path.replacingOccurrences(of: "\\ ", with: " "), isDirectory: false)
    }

    private func validSize(_ source: CGImageSource) -> Bool {
        guard let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = props[kCGImagePropertyPixelWidth] as? Int, let height = props[kCGImagePropertyPixelHeight] as? Int else { return false }
        return width > 0 && height > 0 && width <= 64_000_000 / height
    }

    private func png(_ image: CGImage) -> Data? {
        let data = NSMutableData()
        guard let output = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(output, image, nil)
        return CGImageDestinationFinalize(output) ? data as Data : nil
    }
}
