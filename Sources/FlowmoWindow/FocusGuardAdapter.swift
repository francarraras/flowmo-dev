import AppKit
import Combine
import Darwin
import FlowmoCore

/// macOS gives no `launchDate` for some apps, such as Finder. The kernel start
/// time exists for every process and stays the same for its whole lifetime.
func kernelStartDate(processIdentifier: pid_t) -> Date? {
    var info = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.stride
    var name: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, processIdentifier]
    guard sysctl(&name, u_int(name.count), &info, &size, nil, 0) == 0, size > 0 else {
        return nil
    }
    let start = info.kp_proc.p_un.__p_starttime
    return Date(
        timeIntervalSince1970: TimeInterval(start.tv_sec) + TimeInterval(start.tv_usec) / 1_000_000
    )
}

private func processIdentity(
    for application: NSRunningApplication
) -> FocusGuardProcessIdentity? {
    guard let bundleIdentifier = application.bundleIdentifier,
        let launchDate = kernelStartDate(processIdentifier: application.processIdentifier)
            ?? application.launchDate
    else { return nil }
    return FocusGuardProcessIdentity(
        processIdentifier: application.processIdentifier,
        bundleIdentifier: bundleIdentifier,
        launchDate: launchDate
    )
}

@MainActor
protocol FocusGuardApplication: AnyObject {
    var focusGuardProcessIdentity: FocusGuardProcessIdentity? { get }
    var focusGuardIsHidden: Bool { get }
    var focusGuardIsFinishedLaunching: Bool { get }
    func focusGuardHide() -> Bool
    func focusGuardUnhide() -> Bool
    func focusGuardActivate() -> Bool
}

extension NSRunningApplication: FocusGuardApplication {
    var focusGuardProcessIdentity: FocusGuardProcessIdentity? { processIdentity(for: self) }

    var focusGuardIsHidden: Bool { isHidden }

    var focusGuardIsFinishedLaunching: Bool { isFinishedLaunching }

    func focusGuardHide() -> Bool { hide() }

    func focusGuardUnhide() -> Bool { unhide() }

    func focusGuardActivate() -> Bool {
        activate(options: [])
    }
}

@MainActor
public final class FocusGuardAdapter: ObservableObject {
    static let resumptionConfirmationTimeout: TimeInterval = 1
    static let hideRetryInterval: TimeInterval = 0.08
    static let hideRetryLimit = 15
    static let launchRetryLimit = 125
    static let settleInterval: TimeInterval = 0.1
    static let settleChecks = 12
    static let settleRepresentationCheck = 2

    @Published public private(set) var runtime = FocusGuardRuntime()
    @Published public private(set) var observing = false
    @Published public private(set) var resumptionTreatmentEnabled = true

    nonisolated(unsafe) private var observers: [NSObjectProtocol] = []
    private var bringForward: () -> Void = {}
    private var observeEvidence: (FocusGuardEvidenceEvent) -> Void = { _ in }
    private var ownBundleIDs: Set<String> = []
    private let resolveApplication: (FocusGuardProcessIdentity) -> (any FocusGuardApplication)?
    private var pendingResumption: PendingResumption?
    private var resumptionTimeoutTask: Task<Void, Never>?
    private var settleTask: Task<Void, Never>?

    private struct PendingResumption {
        let id: UUID
        let processIdentity: FocusGuardProcessIdentity
    }

    public init() {
        self.resolveApplication = { identity in
            NSRunningApplication(processIdentifier: identity.processIdentifier)
        }
    }

    init(
        resolveApplication: @escaping (FocusGuardProcessIdentity) -> (any FocusGuardApplication)?
    ) {
        self.resolveApplication = resolveApplication
    }

    public func attach(
        bringForward: @escaping () -> Void,
        observeEvidence: @escaping (FocusGuardEvidenceEvent) -> Void = { _ in }
    ) {
        self.bringForward = bringForward
        self.observeEvidence = observeEvidence
        var ids = FocusGuard.forbiddenBundleIdentifiers
        // Finder can never be guarded, but it is a real place to return to.
        ids.remove("com.apple.finder")
        if let mine = Bundle.main.bundleIdentifier {
            ids.insert(mine)
        }
        ownBundleIDs = ids
    }

    public func reconcile(world: World) {
        let previousGeneration = runtime.demandGeneration
        var next = runtime
        next.setDemand(FocusGuard.demand(world: world))
        runtime = next
        switch runtime.demand {
        case .inactive:
            stopObservingIfIdle()
        case .active:
            startObserving()
            if runtime.demandGeneration != previousGeneration {
                evaluateFrontmostApplication()
            }
        }
    }

    public func stayFocused() {
        guard let work = runtime.currentWork else { return }
        var next = runtime
        next.stayFocused()
        runtime = next

        guard resumptionTreatmentEnabled else {
            observeEvidence(.stayFocusedResumptionTreatmentDisabled)
            return
        }
        guard let identity = work.resumptionProcessIdentity else {
            observeEvidence(.stayFocusedResumptionIneligible)
            return
        }
        guard let application = resolveApplication(identity) else {
            observeEvidence(.stayFocusedResumptionIneligible)
            return
        }
        guard application.focusGuardProcessIdentity == identity else {
            resumptionTreatmentEnabled = false
            observeEvidence(.stayFocusedResumptionResolutionMismatch)
            return
        }

        let attempt = PendingResumption(id: UUID(), processIdentity: identity)
        pendingResumption = attempt
        guard application.focusGuardActivate() else {
            pendingResumption = nil
            observeEvidence(.stayFocusedResumptionRejected)
            stopObservingIfIdle()
            return
        }

        scheduleResumptionTimeout(for: attempt)
        observeEvidence(.stayFocusedResumptionAttemptAccepted)
    }

    public func openOnce() {
        guard let work = runtime.currentWork else { return }
        settleTask?.cancel()
        settleTask = nil
        guard exactApplication(for: work.processIdentity) != nil else {
            failOpen(work, recording: .openOnceNotAccepted)
            return
        }

        var next = runtime
        next.allowOnce()
        runtime = next

        guard let app = exactApplication(for: work.processIdentity) else {
            failOpenAllowedProcess(
                work.processIdentity,
                recording: .openOnceNotAccepted
            )
            return
        }
        _ = app.focusGuardUnhide()
        guard let app = exactApplication(for: work.processIdentity),
            app.focusGuardActivate()
        else {
            failOpenAllowedProcess(
                work.processIdentity,
                recording: .openOnceNotAccepted
            )
            return
        }
        runtime.degraded = false
        observeEvidence(.openOnceActivationAccepted)
    }

    private func startObserving() {
        guard observers.isEmpty else { return }
        let workspace = NSWorkspace.shared.notificationCenter
        observers.append(
            workspace.addObserver(
                forName: NSWorkspace.didActivateApplicationNotification,
                object: nil,
                queue: .main
            ) { [weak self] note in
                let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
                let identity = app.flatMap(processIdentity(for:))
                let name = app?.localizedName ?? identity?.bundleIdentifier ?? "App"
                let isSelf = app == .current
                Task { @MainActor in
                    guard let identity else { return }
                    self?.handleActivation(
                        processIdentity: identity,
                        displayName: name,
                        isSelf: isSelf
                    )
                }
            }
        )
        observers.append(
            workspace.addObserver(
                forName: NSWorkspace.didDeactivateApplicationNotification,
                object: nil,
                queue: .main
            ) { [weak self] note in
                let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
                let identity = app.flatMap(processIdentity(for:))
                Task { @MainActor in
                    guard let identity else { return }
                    self?.handleDeactivation(processIdentity: identity)
                }
            }
        )
        observing = true
    }

    private func evaluateFrontmostApplication() {
        if let app = NSWorkspace.shared.frontmostApplication,
            let identity = processIdentity(for: app)
        {
            handleActivation(
                processIdentity: identity,
                displayName: app.localizedName ?? identity.bundleIdentifier,
                isSelf: app == .current
            )
        }
    }

    private func stopObserving() {
        let workspace = NSWorkspace.shared.notificationCenter
        for observer in observers {
            workspace.removeObserver(observer)
        }
        observers.removeAll()
        observing = false
    }

    func handleActivation(
        processIdentity: FocusGuardProcessIdentity,
        displayName: String,
        isSelf: Bool
    ) {
        let selfID = ownBundleIDs.contains(processIdentity.bundleIdentifier)
        resolvePendingResumption(
            activatedProcessIdentity: processIdentity,
            isSelf: isSelf || selfID
        )
        var next = runtime
        let decision = next.activated(
            processIdentity: processIdentity,
            displayName: displayName,
            isSelf: isSelf || selfID
        )
        switch decision {
        case .ignore, .allowedOnce:
            runtime = next
        case .intercept:
            runtime = next
            guard let work = runtime.currentWork else { return }
            hideGuardedApp(work)
        }
    }

    /// A launching app can ignore hide requests until it finishes launching, so
    /// those attempts have their own, longer limit.
    private func hideGuardedApp(
        _ work: FocusGuardWork,
        attempt: Int = 0,
        launchAttempt: Int = 0
    ) {
        guard runtime.isCurrent(work) else { return }
        guard let app = exactApplication(for: work.processIdentity) else {
            failOpen(work)
            return
        }
        _ = app.focusGuardHide()

        guard runtime.isCurrent(work) else { return }
        guard let app = exactApplication(for: work.processIdentity) else {
            failOpen(work)
            return
        }
        if app.focusGuardIsHidden {
            runtime.degraded = false
            bringForward()
            observeEvidence(.promptOfferedAfterConfirmedHide)
            keepHiddenWhileSettling(work)
            return
        }
        let stillLaunching =
            !app.focusGuardIsFinishedLaunching && launchAttempt < Self.launchRetryLimit
        if stillLaunching || attempt < Self.hideRetryLimit {
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.hideRetryInterval) {
                [weak self] in
                self?.hideGuardedApp(
                    work,
                    attempt: stillLaunching ? attempt : attempt + 1,
                    launchAttempt: stillLaunching ? launchAttempt + 1 : launchAttempt
                )
            }
            return
        }
        failOpen(work)
    }

    /// macOS can report a reopened app as still hidden when it activates, then
    /// show it. Keep checking briefly so that early answer is not trusted.
    private func keepHiddenWhileSettling(_ work: FocusGuardWork) {
        settleTask?.cancel()
        settleTask = Task { @MainActor [weak self] in
            var check = 0
            var visibleChecks = 0
            while check < Self.settleChecks || visibleChecks > 0 {
                try? await Task.sleep(for: .seconds(Self.settleInterval))
                guard !Task.isCancelled, let self else { return }
                check += 1
                guard let hidden = self.settle(work, check: check) else { return }
                visibleChecks = hidden ? 0 : visibleChecks + 1
                if visibleChecks >= Self.hideRetryLimit {
                    self.failOpenAfterPrompt(work)
                    return
                }
            }
        }
    }

    /// Returns whether the app was still hidden, or nil once this work is obsolete.
    private func settle(_ work: FocusGuardWork, check: Int) -> Bool? {
        guard runtime.demand == work.demand,
            runtime.demandGeneration == work.demandGeneration,
            runtime.allowedProcessIdentity != work.processIdentity,
            let app = exactApplication(for: work.processIdentity)
        else { return nil }

        let hidden = app.focusGuardIsHidden
        if !hidden {
            _ = app.focusGuardHide()
        }
        // Hiding the active app makes macOS activate another one, which can cover
        // the first presentation. Present again only while the choice is pending.
        if runtime.isCurrent(work), !hidden || check == Self.settleRepresentationCheck {
            bringForward()
        }
        return hidden
    }

    /// The prompt was already recorded, so this adds no second evidence outcome.
    private func failOpenAfterPrompt(_ work: FocusGuardWork) {
        var next = runtime
        next.degraded = true
        if next.isCurrent(work) {
            next.interception = nil
        }
        runtime = next
    }

    private func failOpen(
        _ work: FocusGuardWork,
        recording event: FocusGuardEvidenceEvent = .interceptionFailedBeforePrompt
    ) {
        guard runtime.isCurrent(work) else { return }
        var next = runtime
        next.degraded = true
        next.interception = nil
        runtime = next
        observeEvidence(event)
    }

    private func failOpenAllowedProcess(
        _ identity: FocusGuardProcessIdentity,
        recording event: FocusGuardEvidenceEvent
    ) {
        guard runtime.allowedProcessIdentity == identity else { return }
        var next = runtime
        next.allowedProcessIdentity = nil
        next.degraded = true
        runtime = next
        observeEvidence(event)
    }

    func handleDeactivation(processIdentity: FocusGuardProcessIdentity) {
        var next = runtime
        next.deactivated(processIdentity: processIdentity)
        runtime = next
    }

    private func exactApplication(
        for identity: FocusGuardProcessIdentity
    ) -> (any FocusGuardApplication)? {
        guard let application = resolveApplication(identity),
            application.focusGuardProcessIdentity == identity
        else { return nil }
        return application
    }

    private func scheduleResumptionTimeout(for attempt: PendingResumption) {
        resumptionTimeoutTask?.cancel()
        resumptionTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(
                for: .seconds(Self.resumptionConfirmationTimeout)
            )
            guard !Task.isCancelled else { return }
            self?.handleResumptionTimeout(attemptID: attempt.id)
        }
    }

    private func resolvePendingResumption(
        activatedProcessIdentity: FocusGuardProcessIdentity,
        isSelf: Bool
    ) {
        guard !isSelf, let pendingResumption else { return }
        self.pendingResumption = nil
        resumptionTimeoutTask?.cancel()
        resumptionTimeoutTask = nil

        if activatedProcessIdentity == pendingResumption.processIdentity {
            observeEvidence(.resumptionConfirmed)
        } else {
            resumptionTreatmentEnabled = false
            observeEvidence(.resumptionActivationMismatch)
        }
        stopObservingIfIdle()
    }

    func expirePendingResumptionForTesting() {
        guard let pendingResumption else { return }
        handleResumptionTimeout(attemptID: pendingResumption.id)
    }

    private func handleResumptionTimeout(attemptID: UUID) {
        guard pendingResumption?.id == attemptID else { return }
        pendingResumption = nil
        resumptionTimeoutTask?.cancel()
        resumptionTimeoutTask = nil
        observeEvidence(.resumptionTimedOut)
        stopObservingIfIdle()
    }

    private func stopObservingIfIdle() {
        guard case .inactive = runtime.demand, pendingResumption == nil else { return }
        stopObserving()
    }
}
