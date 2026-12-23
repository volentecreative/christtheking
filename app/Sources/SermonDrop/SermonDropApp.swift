import AppKit
import Combine
import SwiftUI

// Plain AppKit app with one window whose content is SwiftUI. (A SwiftUI `App` would open its own
// windows on background launches; this way file-open and URL events always land in our window.)

@main
enum SermonDropMain {
    @MainActor static let delegate = AppDelegate()

    @MainActor static func main() {
        let app = NSApplication.shared
        if CommandLine.arguments.contains("--snapshot") {
            // Offscreen test harness: no Dock icon, no windows on screen, no activation.
            app.setActivationPolicy(.prohibited)
            let harness = SnapshotHarness(args: Array(CommandLine.arguments.dropFirst()))
            Task { await harness.run() }
            app.run()
            return
        }
        app.setActivationPolicy(.regular)
        app.delegate = delegate
        app.mainMenu = delegate.makeMenu()
        app.run()
    }
}

/// Receives `open -a "Sermon Drop" job.json`, Finder opens, and sermondrop:// links.
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuItemValidation {
    private var window: NSWindow?
    private var titleSink: AnyCancellable?
    private var store: JobStore { JobStore.shared }

    func applicationDidFinishLaunching(_ note: Notification) {
        showWindow()
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        showWindow()
        if let url = urls.last { store.open(url) }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        showWindow()
        return true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func showWindow() {
        if window == nil {
            let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 980, height: 720),
                             styleMask: [.titled, .closable, .miniaturizable, .resizable],
                             backing: .buffered, defer: false)
            w.contentView = NSHostingView(rootView: RootView().environmentObject(store))
            w.contentMinSize = NSSize(width: 760, height: 560)
            w.isReleasedWhenClosed = false
            w.title = "Sermon Drop"
            w.center()
            w.setFrameAutosaveName("SermonDropMain")
            titleSink = store.$job
                .map { $0?.displayDate ?? "Sermon Drop" }
                .removeDuplicates()
                .sink { [weak w] in w?.title = $0 }
            window = w
        }
        // Never pull focus: launched in the background (`open -g`, a terminal, Claude), the window
        // waits behind whatever the user is doing. Only an app the user brought forward goes front.
        if NSApp.isActive { window?.makeKeyAndOrderFront(nil) } else { window?.orderBack(nil) }
    }

    // MARK: Menu

    @objc func openJob(_ sender: Any?) { showWindow(); store.showOpenPanel() }
    @objc func revealJob(_ sender: Any?) { store.revealFolder() }
    @objc func closeJob(_ sender: Any?) { store.close() }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        switch item.action {
        case #selector(revealJob(_:)), #selector(closeJob(_:)): return store.jobURL != nil
        default: return true
        }
    }

    func makeMenu() -> NSMenu {
        let main = NSMenu()
        func submenu(_ title: String, _ items: [NSMenuItem]) {
            let holder = NSMenuItem(title: title, action: nil, keyEquivalent: "")
            let menu = NSMenu(title: title)
            items.forEach(menu.addItem)
            holder.submenu = menu
            main.addItem(holder)
        }
        func item(_ title: String, _ action: Selector?, _ key: String = "",
                  _ mods: NSEvent.ModifierFlags = .command, target: AnyObject? = nil) -> NSMenuItem {
            let i = NSMenuItem(title: title, action: action, keyEquivalent: key)
            i.keyEquivalentModifierMask = mods
            i.target = target
            return i
        }
        submenu("Sermon Drop", [
            item("About Sermon Drop", #selector(NSApplication.orderFrontStandardAboutPanel(_:))),
            .separator(),
            item("Hide Sermon Drop", #selector(NSApplication.hide(_:)), "h"),
            item("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]),
            item("Show All", #selector(NSApplication.unhideAllApplications(_:))),
            .separator(),
            item("Quit Sermon Drop", #selector(NSApplication.terminate(_:)), "q"),
        ])
        submenu("File", [
            item("Open Job…", #selector(openJob(_:)), "o", target: self),
            item("Reveal Job Folder", #selector(revealJob(_:)), "r", [.command, .shift], target: self),
            .separator(),
            item("Close Job", #selector(closeJob(_:)), "w", [.command, .shift], target: self),
            item("Close Window", #selector(NSWindow.performClose(_:)), "w"),
        ])
        submenu("Edit", [
            item("Undo", Selector(("undo:")), "z"),
            item("Redo", Selector(("redo:")), "z", [.command, .shift]),
            .separator(),
            item("Cut", #selector(NSText.cut(_:)), "x"),
            item("Copy", #selector(NSText.copy(_:)), "c"),
            item("Paste", #selector(NSText.paste(_:)), "v"),
            item("Select All", #selector(NSText.selectAll(_:)), "a"),
        ])
        submenu("Window", [
            item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"),
            item("Zoom", #selector(NSWindow.performZoom(_:))),
        ])
        NSApp.windowsMenu = main.items.last?.submenu
        return main
    }
}
