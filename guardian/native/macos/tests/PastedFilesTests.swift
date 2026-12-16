import AppKit
import Foundation
import ImageIO

private extension PastedFiles {
    func previews(_ source: Source) -> [[String: Any]] {
        (try? previewResult(source).get()) ?? []
    }
}

@main
struct PastedFilesTests {
    private static func read(_ files: PastedFiles, _ board: NSPasteboard, _ text: String = "") -> [[String: Any]] {
        var rows: [[String: Any]]?
        files.read(PastedFiles.paste(text, from: board)) { rows = (try? $0.get()) ?? [] }
        let end = Date(timeIntervalSinceNow: 5)
        while rows == nil && Date() < end {
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.01))
        }
        return rows!
    }

    static func main() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        let photo = directory.appendingPathComponent("相册 1.png")
        let note = directory.appendingPathComponent("report #1.txt")
        let bytes = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
        try bytes.write(to: photo)
        try Data("draft".utf8).write(to: note)
        let files = PastedFiles()
        defer { files.clear() }
        for path in [photo.path, photo.absoluteString, "'\(photo.path)'", "\"\(photo.path)\"",
                     photo.path.replacingOccurrences(of: " ", with: "\\ ")] {
            let rows = files.previews(.text(path))
            precondition(rows.count == 1 && rows.first?["path"] as? String == photo.path)
            let thumbnail = rows.first?["thumbnail"] as! String
            let data = Data(base64Encoded: String(thumbnail.split(separator: ",").last!))!
            let source = CGImageSourceCreateWithData(data as CFData, nil)!
            let image = CGImageSourceCreateImageAtIndex(source, 0, nil)!
            precondition(max(image.width, image.height) <= 224 && image.width > 0)
        }
        let group = files.previews(.text("\(note.path)\r\n\(photo.absoluteString)\n"))
        precondition(group.count == 2 && group[0]["name"] as? String == note.lastPathComponent)
        precondition(group[0]["size"] as? Int == 5 && group[0]["thumbnail"] == nil)
        let fingerprint = group[0]["sha256"] as! String
        func verified() -> Bool {
            var valid: Bool?
            files.verify([(note.path, 5, fingerprint)], requireDigest: true) { valid = $0 }
            let deadline = Date().addingTimeInterval(5)
            while valid == nil && Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.01)) }
            return valid!
        }
        precondition(verified())
        try Data("other".utf8).write(to: note)
        precondition(!verified(), "A different file of equal size reused an old reference")
        let fake = directory.appendingPathComponent("not an image.jpg")
        try Data("not an image".utf8).write(to: fake)
        let fallback = files.previews(.files([fake]))
        precondition(fallback.count == 1 && fallback[0]["thumbnail"] == nil)
        for path in ["https://example.com/file", "file://server" + photo.path, "file://localhost:80" + photo.path,
                     "//example.com/path", "see \(photo.path)", directory.path, note.path + "\nmissing",
                     note.path + ".missing", note.path + "\u{0}other", "/dev/null",
                     Array(repeating: note.path, count: 9).joined(separator: "\n")] {
            precondition(files.previews(.text(path)).isEmpty)
        }
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        board.clearContents()
        precondition(board.setString(note.path, forType: .string))
        precondition(read(files, board, photo.path).isEmpty)
        precondition(read(files, board, note.path).first?["size"] as? Int == 5)
        board.clearContents()
        precondition(board.writeObjects([photo as NSURL, note as NSURL]))
        precondition(read(files, board).compactMap { $0["name"] as? String } == [photo.lastPathComponent, note.lastPathComponent])
        precondition(read(files, board, "/tmp/different.txt").isEmpty,
                     "A clipboard change must not replace a pasted path with unrelated files")
        let captured = PastedFiles.paste("", names: [photo.lastPathComponent, note.lastPathComponent], from: board)
        board.clearContents()
        precondition(board.writeObjects([note as NSURL]))
        precondition(files.previews(captured).compactMap { $0["path"] as? String } == [photo.path, note.path])
        guard case .failure(.changed) = PastedFiles.paste("", names: [photo.lastPathComponent], from: board)
        else { preconditionFailure("Never substitute a newly copied file for the selected one") }
        let marker = NSPasteboardItem()
        marker.setString("copy", forType: NSPasteboard.PasteboardType("dev.agrippa.test.copy-marker"))
        board.clearContents()
        precondition(board.writeObjects([photo as NSURL, marker, note as NSURL]))
        precondition(read(files, board).compactMap { $0["path"] as? String } == [photo.path, note.path],
                     "A metadata-only item must not hide selected files")
        let document = directory.appendingPathComponent("实验报告 👩‍💻.txt")
        try Data("OK".utf8).write(to: document)
        board.clearContents()
        precondition(board.writeObjects([document as NSURL, note as NSURL]))
        precondition(read(files, board).compactMap { $0["path"] as? String } == [document.path, note.path],
                     "A joiner in an emoji is part of the filename")
        precondition(files.previews(.text(document.path)).count == 1)
        board.clearContents()
        precondition(board.writeObjects([photo as NSURL, directory as NSURL]))
        precondition(read(files, board).isEmpty, "Never silently attach part of a selection")
        board.clearContents()
        precondition(board.setData(bytes, forType: .png))
        let bitmap = read(files, board)
        precondition(bitmap.count == 1 && bitmap[0]["thumbnail"] != nil)
        let copied = bitmap[0]["path"] as! String
        precondition(FileManager.default.fileExists(atPath: copied))
        files.clear()
        precondition(!FileManager.default.fileExists(atPath: copied))
        precondition(FileManager.default.fileExists(atPath: photo.path))
        print("PASS macOS pasted paths, Finder files, thumbnails, bitmap lifetime and text fallback")
    }
}
