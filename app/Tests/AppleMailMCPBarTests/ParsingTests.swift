//
//  ParsingTests.swift
//  AppleMailMCP
//
//  Created by Michel Storms on 21/10/2026.
//

import Foundation
import Testing
@testable import AppleMailMCPBar

@Suite struct ConfigParsing {
    @Test func onlyLiteralTrueTurnsASwitchOn() {
        let json = #"{"switches": {"A": true, "B": 1, "C": "true", "D": false, "E": null}}"#
        let (switches, problem) = ConfigFile.parse(Data(json.utf8))
        #expect(problem == nil)
        #expect(switches["A"] == true)
        #expect(switches["B"] == false)
        #expect(switches["C"] == false)
        #expect(switches["D"] == false)
        #expect(switches["E"] == false)
    }

    @Test func aFileWithoutSwitchesIsAProblemNotAnError() {
        for json in ["[]", "{}", #"{"switches": [true]}"#, "not json"] {
            let (switches, problem) = ConfigFile.parse(Data(json.utf8))
            #expect(switches.isEmpty, "\(json)")
            #expect(problem != nil, "\(json)")
        }
    }
}

@Suite struct ProcessParsing {
    let ps = """
      101 Tue Oct 21 07:26:46 2026     node /Users/m/.local/share/applemail/current/src/server.ts
      102 Tue Oct  7 09:01:02 2026     /opt/homebrew/bin/node /Users/m/.local/share/applemail/current/src/calendar-server.ts
      103 Tue Oct 21 07:26:46 2026     node src/server.ts
      104 Tue Oct 21 07:26:46 2026     node /Users/m/.local/share/applemail/current/src/server.tsx
      105 Tue Oct 21 07:26:46 2026     /usr/bin/vim /Users/m/.local/share/applemail/notes
    """

    @Test func keepsOnlyDeployedServers() {
        let found = ServerProcess.parse(ps)
        #expect(found.map(\.pid) == [101, 102])
        #expect(found.map(\.kind) == [.mail, .calendar])
    }

    @Test func readsSingleDigitDaysPaddedWithSpaces() throws {
        let calendar = try #require(ServerProcess.parse(ps).first { $0.pid == 102 })
        let parts = Calendar(identifier: .gregorian).dateComponents([.day, .hour, .minute], from: calendar.started)
        #expect(parts.day == 7)
        #expect(parts.hour == 9)
        #expect(parts.minute == 1)
    }
}
