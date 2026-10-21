// swift-tools-version: 6.0
//
//  Package.swift
//  AppleMailMCP
//
//  Created by Michel Storms on 21/10/2026.
//

import PackageDescription

let package = Package(
    name: "AppleMailMCPBar",
    platforms: [.macOS(.v14)],
    dependencies: [
        .package(url: "https://github.com/sparkle-project/Sparkle", from: "2.6.0"),
    ],
    targets: [
        .executableTarget(
            name: "AppleMailMCPBar",
            dependencies: [.product(name: "Sparkle", package: "Sparkle")],
            path: "Sources/AppleMailMCPBar"
        ),
        .testTarget(
            name: "AppleMailMCPBarTests",
            dependencies: ["AppleMailMCPBar"],
            path: "Tests/AppleMailMCPBarTests"
        ),
    ]
)
