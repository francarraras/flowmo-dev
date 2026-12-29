import Foundation
import XCTest

@testable import FlowmoCore

/// Runs the scenarios the browser engine must also pass, so the two cannot drift.
final class SessionContractTests: XCTestCase {
    private let base = Date(timeIntervalSince1970: 1_700_000_000)
    private let errors: [String: EngineError] = [
        "alreadyRunning": .alreadyRunning,
        "nothingRunning": .nothingRunning,
        "notFocus": .notFocus,
        "notPaused": .notPaused,
        "recoveryPaused": .recoveryPaused,
        "cannotCapture": .cannotCapture,
        "emptyCapture": .emptyCapture,
        "cannotSetRecallText": .cannotSetRecallText,
    ]

    func testSharedSessionScenarios() throws {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("web/contract/session-loop.json")
        let root = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        let scenarios = try XCTUnwrap(root["scenarios"] as? [[String: Any]])
        XCTAssertFalse(scenarios.isEmpty)

        for scenario in scenarios {
            let name = try XCTUnwrap(scenario["name"] as? String)
            let steps = try XCTUnwrap(scenario["steps"] as? [[String: Any]])
            var engine = Engine()
            for (index, step) in steps.enumerated() {
                let label = "\(name), step \(index + 1)"
                let now = base.addingTimeInterval(try XCTUnwrap(step["at"] as? Double))
                var failure: EngineError?
                do {
                    if let event = try event(for: step) {
                        try engine.apply(event, now: now)
                    } else {
                        engine.sync(now: now)
                    }
                } catch let error as EngineError {
                    failure = error
                }
                let expected = try (step["error"] as? String).map { try XCTUnwrap(errors[$0], label) }
                XCTAssertEqual(failure, expected, label)
                check(step, engine: engine, now: now, label: label)
            }
        }
    }

    private func event(for step: [String: Any]) throws -> Event? {
        let text = step["text"] as? String ?? ""
        let name = try XCTUnwrap(step["event"] as? String)
        switch name {
        case "sync": return nil
        case "start": return .start(intention: text)
        case "skip": return .skip
        case "stopFocus": return .stopFocus
        case "capture": return .capture(text)
        case "setRecallText": return .setRecallText(text)
        case "pauseForRecovery": return .pauseForRecovery
        case "continue": return .`continue`
        case "restart": return .restart
        case "cancel": return .cancel
        default: throw UnknownEvent(name: name)
        }
    }

    private func check(_ step: [String: Any], engine: Engine, now: Date, label: String) {
        let view = engine.status(now: now)
        let last = engine.world.history.last
        let numbers: [String: Double?] = [
            "elapsed": view.elapsed,
            "remaining": view.remaining,
            "focus": view.focusSeconds,
            "earned": view.earnedBreakSeconds,
            "captures": Double(view.captures.count),
            "completed": Double(engine.world.history.count),
            "lastFocus": last?.focusSeconds,
            "lastBreak": last?.breakSeconds,
        ]
        for (fact, value) in numbers {
            guard let expected = step[fact] as? Double else { continue }
            XCTAssertEqual(value ?? .nan, expected, accuracy: 0.001, "\(label) \(fact)")
        }
        let texts: [String: String?] = [
            "phase": view.phase?.rawValue,
            "intention": view.intention,
            "lastNextStep": last?.recallText,
        ]
        for (fact, value) in texts where step.keys.contains(fact) {
            XCTAssertEqual(value, step[fact] as? String, "\(label) \(fact)")
        }
        if let paused = step["paused"] as? Bool {
            XCTAssertEqual(view.isPaused, paused, "\(label) paused")
        }
    }

    private struct UnknownEvent: Error {
        let name: String
    }
}
