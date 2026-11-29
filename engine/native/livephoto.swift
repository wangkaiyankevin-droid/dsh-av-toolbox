// CLI-only Live Photo pairing. Never creates windows or imports into Photos.
import Foundation
import AVFoundation
import ImageIO
import CoreMedia
import UniformTypeIdentifiers

enum PairError: LocalizedError {
    case message(String)
    var errorDescription: String? {
        switch self { case .message(let text): return text }
    }
}

let contentKey = "com.apple.quicktime.content.identifier"
let stillKey = "com.apple.quicktime.still-image-time"

func failIf(_ condition: Bool, _ message: String) throws {
    if condition { throw PairError.message(message) }
}

func writePhoto(source: URL, destination: URL, identifier: String) throws {
    guard let image = CGImageSourceCreateWithURL(source as CFURL, nil),
          let dest = CGImageDestinationCreateWithURL(destination as CFURL, UTType.jpeg.identifier as CFString, 1, nil)
    else { throw PairError.message("无法读取封面或创建 JPEG") }
    var properties = (CGImageSourceCopyPropertiesAtIndex(image, 0, nil) as? [String: Any]) ?? [:]
    var maker = properties[kCGImagePropertyMakerAppleDictionary as String] as? [String: Any] ?? [:]
    maker["17"] = identifier
    properties[kCGImagePropertyMakerAppleDictionary as String] = maker
    properties[kCGImageDestinationLossyCompressionQuality as String] = 0.96
    CGImageDestinationAddImageFromSource(dest, image, 0, properties as CFDictionary)
    try failIf(!CGImageDestinationFinalize(dest), "写入 Live Photo 封面失败")
}

func metadataInput() throws -> (AVAssetWriterInput, AVAssetWriterInputMetadataAdaptor) {
    let specification: [String: Any] = [
        kCMMetadataFormatDescriptionMetadataSpecificationKey_Identifier as String: "mdta/\(stillKey)",
        kCMMetadataFormatDescriptionMetadataSpecificationKey_DataType as String: kCMMetadataBaseDataType_SInt8 as String
    ]
    var format: CMFormatDescription?
    let result = CMMetadataFormatDescriptionCreateWithMetadataSpecifications(
        allocator: kCFAllocatorDefault,
        metadataType: kCMMetadataFormatType_Boxed,
        metadataSpecifications: [specification] as CFArray,
        formatDescriptionOut: &format
    )
    try failIf(result != noErr || format == nil, "创建实况照片时间标记失败")
    let input = AVAssetWriterInput(mediaType: .metadata, outputSettings: nil, sourceFormatHint: format)
    input.expectsMediaDataInRealTime = false
    return (input, AVAssetWriterInputMetadataAdaptor(assetWriterInput: input))
}

func writeMovie(source: URL, destination: URL, identifier: String, keyTime: Double) throws {
    let asset = AVURLAsset(url: source)
    guard let video = asset.tracks(withMediaType: .video).first else {
        throw PairError.message("文件不包含视频轨")
    }
    let duration = CMTimeGetSeconds(asset.duration)
    try failIf(!duration.isFinite || keyTime < 0 || keyTime >= duration, "封面时间必须位于视频片段内")
    let reader = try AVAssetReader(asset: asset)
    let writer = try AVAssetWriter(outputURL: destination, fileType: .mov)
    let identifierItem = AVMutableMetadataItem()
    identifierItem.key = contentKey as NSString
    identifierItem.keySpace = .quickTimeMetadata
    identifierItem.dataType = kCMMetadataBaseDataType_UTF8 as String
    identifierItem.value = identifier as NSString
    writer.metadata = [identifierItem]

    var streams: [(AVAssetReaderTrackOutput, AVAssetWriterInput)] = []
    for track in [video] + asset.tracks(withMediaType: .audio) {
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: nil)
        output.alwaysCopiesSampleData = false
        guard let firstFormat = track.formatDescriptions.first else {
            throw PairError.message("无法读取媒体编码信息")
        }
        let format = firstFormat as! CMFormatDescription
        let input = AVAssetWriterInput(mediaType: track.mediaType, outputSettings: nil, sourceFormatHint: format)
        input.expectsMediaDataInRealTime = false
        if track.mediaType == .video { input.transform = track.preferredTransform }
        try failIf(!reader.canAdd(output) || !writer.canAdd(input), "视频或音频编码无法写入 MOV")
        reader.add(output)
        writer.add(input)
        streams.append((output, input))
    }
    let (timeInput, timeAdaptor) = try metadataInput()
    try failIf(!writer.canAdd(timeInput), "无法写入实况照片时间轨")
    writer.add(timeInput)
    try failIf(!writer.startWriting(), writer.error?.localizedDescription ?? "无法开始写入 MOV")
    writer.startSession(atSourceTime: .zero)
    try failIf(!reader.startReading(), reader.error?.localizedDescription ?? "无法读取视频")

    let still = AVMutableMetadataItem()
    still.key = stillKey as NSString
    still.keySpace = .quickTimeMetadata
    still.value = NSNumber(value: Int8(0))
    still.dataType = kCMMetadataBaseDataType_SInt8 as String
    let group = AVTimedMetadataGroup(items: [still], timeRange: CMTimeRange(
        start: CMTime(seconds: keyTime, preferredTimescale: 600),
        duration: CMTime(value: 1, timescale: 30)
    ))
    try failIf(!timeAdaptor.append(group), writer.error?.localizedDescription ?? "写入封面时间失败")
    timeInput.markAsFinished()

    let done = DispatchGroup()
    let errorLock = NSLock()
    var appendError: String?
    for (index, pair) in streams.enumerated() {
        done.enter()
        let (output, input) = pair
        var finished = false
        input.requestMediaDataWhenReady(on: DispatchQueue(label: "livephoto.stream.\(index)")) {
            if finished { return }
            while input.isReadyForMoreMediaData {
                if let sample = output.copyNextSampleBuffer() {
                    if !input.append(sample) {
                        errorLock.lock()
                        appendError = writer.error?.localizedDescription ?? "写入媒体数据失败"
                        errorLock.unlock()
                        finished = true
                        input.markAsFinished()
                        done.leave()
                        return
                    }
                } else {
                    finished = true
                    input.markAsFinished()
                    done.leave()
                    return
                }
            }
        }
    }
    try failIf(done.wait(timeout: .now() + 120) == .timedOut, "写入实况照片视频超时")
    if let error = appendError { throw PairError.message(error) }
    try failIf(reader.status == .failed, reader.error?.localizedDescription ?? "读取视频失败")
    let end = DispatchSemaphore(value: 0)
    writer.finishWriting { end.signal() }
    try failIf(end.wait(timeout: .now() + 30) == .timedOut, "完成 MOV 写入超时")
    try failIf(writer.status != .completed, writer.error?.localizedDescription ?? "MOV 写入未完成")
}

func inspectPair(photo: URL, movie: URL) throws -> [String: Any] {
    guard let image = CGImageSourceCreateWithURL(photo as CFURL, nil),
          let properties = CGImageSourceCopyPropertiesAtIndex(image, 0, nil) as? [String: Any]
    else { throw PairError.message("无法读取 JPEG 元数据") }
    let maker = properties[kCGImagePropertyMakerAppleDictionary as String] as? [String: Any] ?? [:]
    let photoID = maker["17"] as? String ?? ""
    let asset = AVURLAsset(url: movie)
    let movieID = asset.metadata(forFormat: .quickTimeMetadata).first {
        ($0.key as? String) == contentKey
    }?.stringValue ?? ""
    var times: [Double] = []
    for track in asset.tracks(withMediaType: .metadata) {
        let reader = try AVAssetReader(asset: asset)
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: nil)
        guard reader.canAdd(output) else { continue }
        reader.add(output)
        let adaptor = AVAssetReaderOutputMetadataAdaptor(assetReaderTrackOutput: output)
        guard reader.startReading() else { continue }
        while let group = adaptor.nextTimedMetadataGroup() {
            if group.items.contains(where: { ($0.key as? String) == stillKey }) {
                times.append(CMTimeGetSeconds(group.timeRange.start))
            }
        }
    }
    let duration = CMTimeGetSeconds(asset.duration)
    return [
        "photo_identifier": photoID,
        "movie_identifier": movieID,
        "identifiers_match": !photoID.isEmpty && photoID == movieID,
        "still_image_times": times,
        "duration": duration.isFinite ? duration : 0,
        "video_tracks": asset.tracks(withMediaType: .video).count,
        "audio_tracks": asset.tracks(withMediaType: .audio).count
    ]
}

func printJSON(_ object: [String: Any]) throws {
    let data = try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
    print(String(data: data, encoding: .utf8)!)
}

do {
    let args = CommandLine.arguments
    if args.count == 4 && args[1] == "inspect" {
        try printJSON(inspectPair(photo: URL(fileURLWithPath: args[2]), movie: URL(fileURLWithPath: args[3])))
    } else if args.count == 8 && args[1] == "create" {
        guard let keyTime = Double(args[7]), keyTime.isFinite else { throw PairError.message("封面时间无效") }
        let photoOut = URL(fileURLWithPath: args[4]), movieOut = URL(fileURLWithPath: args[5])
        try writePhoto(source: URL(fileURLWithPath: args[2]), destination: photoOut, identifier: args[6])
        try writeMovie(source: URL(fileURLWithPath: args[3]), destination: movieOut, identifier: args[6], keyTime: keyTime)
        try printJSON(inspectPair(photo: photoOut, movie: movieOut))
    } else {
        throw PairError.message("用法: livephoto create <JPEG> <video> <out.JPG> <out.MOV> <id> <keyTime> 或 inspect <JPEG> <MOV>")
    }
} catch {
    fputs("\(error.localizedDescription)\n", stderr)
    exit(1)
}
