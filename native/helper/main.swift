// pokepets-helper: the small native part of Agent PokePets.
//
// It does only what Electron can't:
//   - reports and (only when asked) requests the Input Monitoring and Screen Recording permissions,
//   - watches for the Command+Command gesture with a listen-only event tap on modifier changes,
//   - captures one window as a PNG, in memory.
//
// Protocol: one JSON object per line. Requests on stdin: {"id": n, "cmd": "...", ...}. Replies on
// stdout: {"id": n, "ok": true, ...} or {"id": n, "ok": false, "error": "..."}; events without
// an id: {"event": "...", ...}. Nothing is written to disk and nothing is logged except errors on
// stderr. The helper exits when stdin closes, so it never outlives the app.
//
// Privacy: the event tap is listen-only and asks only for modifier-key changes (flagsChanged).
// It never sees which letters are typed; a key pressed during the gesture is noticed only through
// the system's "seconds since the last key press" counter, which carries no key. Captures are
// returned to the app and dropped; the helper keeps no copy.

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

let VERSION = 1 // protocol version; BUILD comes from build-info.swift, written by scripts/build-helper.mjs

// MARK: - Output

let out = FileHandle.standardOutput
let outQueue = DispatchQueue(label: "out")

func send(_ obj: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: obj, options: []) else { return }
  outQueue.sync {
    out.write(data)
    out.write("\n".data(using: .utf8)!)
  }
}

func reply(_ id: Any?, _ fields: [String: Any] = [:]) {
  var o = fields
  o["id"] = id ?? NSNull()
  o["ok"] = true
  send(o)
}

func fail(_ id: Any?, _ message: String, code: String = "error") {
  send(["id": id ?? NSNull(), "ok": false, "error": message, "code": code])
}

// MARK: - Permissions

func permissions() -> [String: Any] {
  return [
    "inputMonitoring": CGPreflightListenEventAccess(),
    "screenRecording": CGPreflightScreenCaptureAccess(),
  ]
}

// MARK: - Frontmost app and window

/// The parent app's pid, so the app's own windows (the pet, Quick Chat) are never the target.
let parentPid = getppid()
var lastOtherApp: NSRunningApplication? = nil

/// True for our own processes and for anything that isn't a normal app with windows (the login
/// window, menu-bar agents), which are never targets.
func isOwn(_ app: NSRunningApplication?) -> Bool {
  guard let app = app else { return true }
  return app.processIdentifier == parentPid || app.processIdentifier == getpid() || app.activationPolicy != .regular
}

/// Tracks the last app that isn't ours, so a gesture made while Quick Chat is open still
/// targets the app you were in before.
final class ActivationObserver {
  var token: NSObjectProtocol?
  func start() {
    let front = NSWorkspace.shared.frontmostApplication
    if !isOwn(front) { lastOtherApp = front }
    token = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { note in
      let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
      if !isOwn(app) { lastOtherApp = app }
    }
  }
}

/// The app an Appshot is of: the frontmost app, or, when ours is in front (Quick Chat is open),
/// the app you were in before. `prefer` is the bundle id the app recorded when Quick Chat opened,
/// used when ours is in front; the helper may have started after that, so it can't know.
func targetApp(prefer: String? = nil) -> NSRunningApplication? {
  let front = NSWorkspace.shared.frontmostApplication
  if !isOwn(front) { return front }
  if let id = prefer, let app = NSRunningApplication.runningApplications(withBundleIdentifier: id).first(where: { !isOwn($0) && !$0.isTerminated }) { return app }
  if let last = lastOtherApp, !last.isTerminated { return last }
  return nil
}

/// The frontmost normal window of a process: on screen, layer 0, visible, not tiny.
/// Window ids, owners and bounds need no permission; titles need Screen Recording.
func frontWindow(pid: pid_t) -> [String: Any]? {
  guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
  for w in list {
    guard (w[kCGWindowOwnerPID as String] as? pid_t) == pid,
          (w[kCGWindowLayer as String] as? Int) == 0,
          ((w[kCGWindowAlpha as String] as? Double) ?? 1) > 0.01,
          let id = w[kCGWindowNumber as String] as? UInt32,
          let b = w[kCGWindowBounds as String] as? [String: Double],
          (b["Width"] ?? 0) >= 40, (b["Height"] ?? 0) >= 40 else { continue }
    var info: [String: Any] = ["windowId": id, "bounds": b]
    if let title = w[kCGWindowName as String] as? String, !title.isEmpty { info["title"] = String(title.prefix(200)) }
    return info
  }
  return nil
}

func describeTarget(prefer: String? = nil) -> [String: Any]? {
  guard let app = targetApp(prefer: prefer) else { return nil }
  var t: [String: Any] = ["pid": app.processIdentifier, "app": app.localizedName ?? "App"]
  if let b = app.bundleIdentifier { t["bundleId"] = b }
  if let w = frontWindow(pid: app.processIdentifier) { t.merge(w) { a, _ in a } }
  return t
}

// MARK: - Command+Command

/// The gesture: hold one Command key, press the other, then let go of both (left and right
/// Command together). It is cancelled by any other modifier, by any key press, click or scroll in
/// between, or by holding too long, so ⌘C, ⌘-click and the like never count.
final class GestureWatcher {
  var maxHold: Double = 0.8 // seconds the whole press may last

  private var tap: CFMachPort?
  private var source: CFRunLoopSource?

  // State for the current press.
  private var down = Set<Int64>() // Command keycodes held: 55 left, 54 right
  private var started: CFAbsoluteTime = 0
  private var sawBoth = false
  private var tainted = false

  var running: Bool { tap != nil }

  func start() -> String? {
    if tap != nil { return nil }
    if !CGPreflightListenEventAccess() { return "input-monitoring" }
    let mask = CGEventMask(1 << CGEventType.flagsChanged.rawValue)
    let me = Unmanaged.passUnretained(self).toOpaque()
    guard let t = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .tailAppendEventTap, options: .listenOnly, eventsOfInterest: mask, callback: { _, type, event, refcon in
      let w = Unmanaged<GestureWatcher>.fromOpaque(refcon!).takeUnretainedValue()
      if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        if let t = w.tap { CGEvent.tapEnable(tap: t, enable: true) }
      } else if type == .flagsChanged {
        w.handle(event)
      }
      return Unmanaged.passUnretained(event)
    }, userInfo: me) else { return "tap-failed" }
    tap = t
    source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, t, 0)
    CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
    CGEvent.tapEnable(tap: t, enable: true)
    reset()
    return nil
  }

  func stop() {
    if let t = tap { CGEvent.tapEnable(tap: t, enable: false); CFMachPortInvalidate(t) }
    if let s = source { CFRunLoopRemoveSource(CFRunLoopGetMain(), s, .commonModes) }
    tap = nil
    source = nil
    reset()
  }

  private func reset() {
    down.removeAll()
    sawBoth = false
    tainted = false
  }

  /// True if a key, click or scroll happened since `t`. Only "seconds since the last event of
  /// this type" is read, so no key codes are involved.
  private func otherInputSince(_ t: CFAbsoluteTime) -> Bool {
    let elapsed = CFAbsoluteTimeGetCurrent() - t
    for type in [CGEventType.keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel] {
      if CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: type) < elapsed - 0.005 { return true }
    }
    return false
  }

  private func handle(_ event: CGEvent) {
    let code = event.getIntegerValueField(.keyboardEventKeycode)
    let flags = event.flags
    let now = CFAbsoluteTimeGetCurrent()
    let others: CGEventFlags = [.maskShift, .maskControl, .maskAlternate, .maskSecondaryFn]
    guard code == 54 || code == 55 else {
      // Another modifier changed: whatever was in progress doesn't count.
      if !down.isEmpty { tainted = true }
      return
    }
    let wasEmpty = down.isEmpty
    if !flags.contains(.maskCommand) {
      down.removeAll()
    } else {
      // The device-side bits say which Command keys are down. Some keyboards and remote tools
      // leave them out; then trust the keycode of the key that changed.
      let left = flags.rawValue & 0x08 != 0 // NX_DEVICELCMDKEYMASK
      let right = flags.rawValue & 0x10 != 0 // NX_DEVICERCMDKEYMASK
      if left || right {
        down.removeAll()
        if left { down.insert(55) }
        if right { down.insert(54) }
      } else if down.contains(code) {
        down.remove(code)
      } else {
        down.insert(code)
      }
    }
    if !flags.intersection(others).isEmpty { tainted = true }

    if wasEmpty && !down.isEmpty {
      // A new press.
      started = now
      tainted = !flags.intersection(others).isEmpty
      sawBoth = down.count == 2
      return
    }
    if down.count == 2 { sawBoth = true }
    if !down.isEmpty { return }

    // Both released: judge the press.
    if sawBoth && !tainted && now - started <= maxHold && !otherInputSince(started) { fire() }
    sawBoth = false
    tainted = false
  }

  private func fire() {
    var e: [String: Any] = ["event": "gesture"]
    if let t = describeTarget() { e["target"] = t }
    send(e)
  }
}

// MARK: - Capture

enum CaptureError: Error { case permission, notFound, failed(String) }

/// Captures one window by id: just that window's own pixels, without its shadow, other windows
/// or the cursor, at the display's resolution. Long edges are capped so the PNG stays small.
@available(macOS 14.0, *)
func captureWindow(_ windowId: UInt32, maxEdge: Int) async throws -> (Data, Int, Int) {
  if !CGPreflightScreenCaptureAccess() { throw CaptureError.permission }
  let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
  guard let window = content.windows.first(where: { $0.windowID == windowId }) else { throw CaptureError.notFound }
  if let pid = window.owningApplication?.processID, pid == parentPid || pid == getpid() { throw CaptureError.notFound }
  let filter = SCContentFilter(desktopIndependentWindow: window)
  let cfg = SCStreamConfiguration()
  let scale = CGFloat(filter.pointPixelScale)
  var w = Int(filter.contentRect.width * scale)
  var h = Int(filter.contentRect.height * scale)
  let longest = max(w, h)
  if longest > maxEdge {
    let f = Double(maxEdge) / Double(longest)
    w = Int(Double(w) * f)
    h = Int(Double(h) * f)
  }
  cfg.width = max(w, 1)
  cfg.height = max(h, 1)
  cfg.showsCursor = false
  cfg.ignoreShadowsSingleWindow = true
  cfg.capturesAudio = false
  let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
  let data = NSMutableData()
  guard let dest = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else { throw CaptureError.failed("encoder") }
  CGImageDestinationAddImage(dest, image, nil)
  guard CGImageDestinationFinalize(dest) else { throw CaptureError.failed("encode") }
  return (data as Data, image.width, image.height)
}

// MARK: - Commands

let watcher = GestureWatcher()
let activations = ActivationObserver()

func handle(_ msg: [String: Any]) {
  let id = msg["id"]
  switch msg["cmd"] as? String {
  case "hello":
    reply(id, ["version": VERSION, "build": BUILD, "pid": getpid(), "os": ProcessInfo.processInfo.operatingSystemVersionString, "permissions": permissions()])
  case "status":
    reply(id, ["permissions": permissions(), "watching": watcher.running])
  case "request":
    // Only ever sent after you turn a feature on. Each shows macOS's own prompt at most once;
    // after that, macOS only changes in System Settings.
    switch msg["permission"] as? String {
    case "inputMonitoring": reply(id, ["granted": CGRequestListenEventAccess(), "permissions": permissions()])
    case "screenRecording": reply(id, ["granted": CGRequestScreenCaptureAccess(), "permissions": permissions()])
    default: fail(id, "Unknown permission.")
    }
  case "watch":
    if let s = msg["maxHoldMs"] as? Double { watcher.maxHold = min(max(s, 150), 2000) / 1000 }
    if let problem = watcher.start() {
      fail(id, problem == "input-monitoring" ? "Input Monitoring isn't allowed." : "Couldn't watch the Command keys.", code: problem)
    } else {
      reply(id, ["watching": true])
    }
  case "unwatch":
    watcher.stop()
    reply(id, ["watching": false])
  case "target":
    let prefer = (msg["prefer"] as? String).flatMap { $0.count <= 255 ? $0 : nil }
    reply(id, ["target": describeTarget(prefer: prefer) ?? NSNull()])
  case "capture":
    guard let wid = (msg["windowId"] as? NSNumber)?.uint32Value else { return fail(id, "Missing window.") }
    let maxEdge = min(max((msg["maxEdge"] as? Int) ?? 4096, 256), 8192)
    guard #available(macOS 14.0, *) else { return fail(id, "Appshots need macOS 14 or later.", code: "unsupported") }
    Task {
      do {
        let (png, w, h) = try await captureWindow(wid, maxEdge: maxEdge)
        reply(id, ["png": png.base64EncodedString(), "width": w, "height": h])
      } catch CaptureError.permission {
        fail(id, "Screen Recording isn't allowed.", code: "screen-recording")
      } catch CaptureError.notFound {
        fail(id, "That window isn't on screen anymore.", code: "not-found")
      } catch {
        fail(id, "Couldn't capture the window.", code: "capture-failed")
      }
    }
  case "quit":
    reply(id)
    exit(0)
  default:
    fail(id, "Unknown command.")
  }
}

// MARK: - Main

signal(SIGPIPE, SIG_IGN)
activations.start()

// stdin on a background thread; commands run on the main thread, where the event tap lives.
Thread.detachNewThread {
  while let line = readLine(strippingNewline: true) {
    guard line.utf8.count <= 64 * 1024,
          let data = line.data(using: .utf8),
          let msg = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
      send(["id": NSNull(), "ok": false, "error": "Bad request.", "code": "bad-request"])
      continue
    }
    DispatchQueue.main.async { handle(msg) }
  }
  // The app went away (or closed the pipe): so does the helper.
  exit(0)
}

// A plain run loop: no timers, no polling. The process sleeps until a request or gesture.
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
app.run()
