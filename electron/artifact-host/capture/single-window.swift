import AppKit
import ScreenCaptureKit
import CoreImage

// The OS owns the selection. No desktop rectangles, numeric window lookup or audio outputs.
@available(macOS 15.0, *)
final class WindowPicker: NSObject, SCContentSharingPickerObserver, SCStreamDelegate, SCStreamOutput {
    let picker = SCContentSharingPicker.shared
    let queue = DispatchQueue(label: "preview")
    let context = CIContext()
    var active: SCStream?
    var ready = false
    var geometry: [CGFloat]?
    var selected = false
    let excluded = CommandLine.arguments.dropFirst().compactMap(UInt32.init)
    func present() {
        var config = SCContentSharingPickerConfiguration()
        config.allowedPickerModes = [.singleWindow]
        config.excludedWindowIDs = excluded.map { Int($0) }
        config.allowsChangingSelectedContent = false
        picker.defaultConfiguration = config
        picker.add(self)
        picker.isActive = true
        picker.present(using: .window)
    }
    func contentSharingPicker(_ picker: SCContentSharingPicker, didCancelFor stream: SCStream?) { exit(2) }
    func contentSharingPickerStartDidFailWithError(_ error: Error) { exit(3) }
    func stream(_ stream: SCStream, didStopWithError error: Error) { exit(4) }
    func contentSharingPicker(_ picker: SCContentSharingPicker, didUpdateWith filter: SCContentFilter, for stream: SCStream?) {
        guard !selected, stream == nil, filter.style == .window, filter.includedWindows.count == 1,
              let window = filter.includedWindows.first, !excluded.contains(window.windowID) else { exit(5) }
        selected = true
        guard let title=window.title, !title.isEmpty else { exit(11) }
        FileHandle.standardOutput.write(Data(("selected:"+Data(title.utf8).base64EncodedString()+"\n").utf8))
        DispatchQueue.global().async {
            guard readLine() == "start" else { exit(6) }
            let config = SCStreamConfiguration()
            let size = filter.contentRect.size
            guard size.width > 0 && size.height > 0 else { exit(7) }
            let factor = min(CGFloat(filter.pointPixelScale), 1600 / size.width, 1200 / size.height)
            config.width = max(1,Int(size.width * factor))
            config.height = max(1,Int(size.height * factor))
            config.capturesAudio = false
            config.captureMicrophone = false
            config.showsCursor = false
            config.minimumFrameInterval = CMTime(value:1,timescale:15)
            config.queueDepth = 3
            let capture = SCStream(filter: filter, configuration: config, delegate: self)
            self.active = capture
            do { try capture.addStreamOutput(self, type:.screen, sampleHandlerQueue:self.queue) }
            catch { exit(8) }
            self.queue.async { self.ready = true }
            capture.startCapture { if $0 != nil { exit(9) } }
            while let input = readLine(), input == "next" { self.queue.async { self.ready = true } }
            exit(0)
        }
    }
    func stream(_ stream: SCStream, didOutputSampleBuffer buffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, buffer.isValid, let pixel = buffer.imageBuffer,
              let attachments = CMSampleBufferGetSampleAttachmentsArray(buffer, createIfNecessary:false) as? [[SCStreamFrameInfo:Any]],
              let status = attachments.first?[.status] as? Int, status == SCFrameStatus.complete.rawValue else { return }
        if let rect = attachments.first?[.contentRect] as? CGRect {
            let current = [rect.width, rect.height, attachments.first?[.scaleFactor] as? CGFloat ?? 1,
                           attachments.first?[.contentScale] as? CGFloat ?? 1]
            if let previous = geometry, previous != current { exit(7) }
            geometry = current
        }
        guard ready else { return }
        let image=CIImage(cvPixelBuffer:pixel)
        guard let data=context.pngRepresentation(of:image,format:.RGBA8,colorSpace:CGColorSpaceCreateDeviceRGB()) else { exit(10) }
        ready=false
        FileHandle.standardOutput.write(Data((data.base64EncodedString()+"\n").utf8))
    }
}

if #available(macOS 15.0, *) {
    let app=NSApplication.shared
    app.setActivationPolicy(.accessory)
    let picker=WindowPicker()
    DispatchQueue.main.async { picker.present() }
    withExtendedLifetime(picker) { app.run() }
} else { exit(1) }
