// Headless media probe; Photos writes are exclusive to the explicit import mode.
import Foundation
import AVFoundation
import Photos

enum MediaError: LocalizedError {
    case message(String)
    var errorDescription: String? { if case let .message(s) = self { return s }; return nil }
}

func json(_ data: Any) throws {
    let body = try JSONSerialization.data(withJSONObject: data, options: [.sortedKeys])
    print(String(data: body, encoding: .utf8)!)
}

func importPairs(_ pairs: [[String: String]]) throws {
    guard !pairs.isEmpty else { throw MediaError.message("没有可导入的实况照片") }
    for pair in pairs {
        guard let photo = pair["photo"], let movie = pair["movie"],
              FileManager.default.fileExists(atPath: photo), FileManager.default.fileExists(atPath: movie)
        else { throw MediaError.message("实况照片配对文件缺失") }
    }
    var status = PHPhotoLibrary.authorizationStatus(for: .addOnly)
    if status == .notDetermined {
        let signal = DispatchSemaphore(value: 0)
        PHPhotoLibrary.requestAuthorization(for: .addOnly) { value in status = value; signal.signal() }
        guard signal.wait(timeout: .now() + 120) != .timedOut else {
            throw MediaError.message("照片图库授权等待超时，请重试并允许添加照片")
        }
    }
    guard status == .authorized || status == .limited else {
        throw MediaError.message("未获添加照片权限，请在系统设置中允许后重试")
    }
    let signal = DispatchSemaphore(value: 0)
    var failure: Error?
    var completed = false
    var ids: [String] = []
    PHPhotoLibrary.shared().performChanges({
        for pair in pairs {
            let creation = PHAssetCreationRequest.forAsset()
            let options = PHAssetResourceCreationOptions()
            options.shouldMoveFile = false
            creation.addResource(with: .photo, fileURL: URL(fileURLWithPath: pair["photo"]!), options: options)
            creation.addResource(with: .pairedVideo, fileURL: URL(fileURLWithPath: pair["movie"]!), options: options)
            if let id = creation.placeholderForCreatedAsset?.localIdentifier { ids.append(id) }
        }
    }, completionHandler: { success, error in completed = success; failure = error; signal.signal() })
    guard signal.wait(timeout: .now() + 120) != .timedOut else { throw MediaError.message("图库导入超时，请先在照片中核对结果，避免重复导入") }
    if let error = failure { throw error }
    guard completed else { throw MediaError.message("照片图库未完成导入") }
    try json(["imported": ids.count, "asset_ids": ids])
}

do {
    let args = CommandLine.arguments
    if args.count == 3 && args[1] == "probe" {
        let asset = AVURLAsset(url: URL(fileURLWithPath: args[2]))
        let duration = CMTimeGetSeconds(asset.duration)
        let video = !asset.tracks(withMediaType: .video).isEmpty
        let audio = !asset.tracks(withMediaType: .audio).isEmpty
        guard video || audio else { throw MediaError.message("无法读取媒体轨道") }
        try json(["duration": duration.isFinite ? duration as Any : NSNull(),
                  "has_audio": audio, "has_video": video])
    } else if args.count == 2 && args[1] == "import" {
        let data = FileHandle.standardInput.readDataToEndOfFile()
        guard let pairs = try JSONSerialization.jsonObject(with: data) as? [[String: String]] else {
            throw MediaError.message("导入配对清单格式无效")
        }
        try importPairs(pairs)
    } else {
        throw MediaError.message("用法: media_native probe <file> 或 import < pairs.json")
    }
} catch {
    fputs("\(error.localizedDescription)\n", stderr)
    exit(1)
}
