//
//  make-icon.swift
//  AppleMailMCP
//
//  Created by Michel Storms on 21/10/2026.
//
//  Regenerates Resources/AppIcon.icns: swift make-icon.swift <out.png>, then
//  sips into an .iconset and iconutil -c icns (#101).
//

import AppKit
// Draws the app icon: the panel's blue-to-cyan tile with the tray symbol, on Apple's
// icon grid (an 824 pt rounded square inside 1024, with a soft shadow).
let out = CommandLine.arguments[1]
let size: CGFloat = 1024
let image = NSImage(size: NSSize(width: size, height: size))
image.lockFocus()
let tile = NSRect(x: 100, y: 100, width: 824, height: 824)
let path = NSBezierPath(roundedRect: tile, xRadius: 185, yRadius: 185)
let shadow = NSShadow()
shadow.shadowColor = NSColor.black.withAlphaComponent(0.28)
shadow.shadowBlurRadius = 28
shadow.shadowOffset = NSSize(width: 0, height: -12)
NSGraphicsContext.saveGraphicsState()
shadow.set()
NSColor.systemBlue.setFill()
path.fill()
NSGraphicsContext.restoreGraphicsState()
let gradient = NSGradient(colors: [
    NSColor(srgbRed: 0.16, green: 0.42, blue: 0.98, alpha: 1),
    NSColor(srgbRed: 0.27, green: 0.78, blue: 0.96, alpha: 1),
])!
gradient.draw(in: path, angle: -45)
let config = NSImage.SymbolConfiguration(pointSize: 420, weight: .semibold)
    .applying(.init(paletteColors: [.white]))
let symbol = NSImage(systemSymbolName: "tray.full.fill", accessibilityDescription: nil)!.withSymbolConfiguration(config)!
let s = symbol.size
symbol.draw(in: NSRect(x: (size - s.width) / 2, y: (size - s.height) / 2 - 10, width: s.width, height: s.height))
image.unlockFocus()
let rep = NSBitmapImageRep(data: image.tiffRepresentation!)!
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: out))
