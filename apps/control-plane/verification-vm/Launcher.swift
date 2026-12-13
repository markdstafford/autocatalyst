import Darwin
import Foundation
import Virtualization

// Stdout is exclusively raw virtio serial. The exit status, not the serial
// stream, is the host's evidence that Virtualization.framework stopped.
final class Launcher: NSObject, VZVirtualMachineDelegate {
    let machine: VZVirtualMachine
    let receipt: String
    let nonce: String
    var parentWatch: DispatchSourceTimer?
    var term: DispatchSourceSignal?

    init(arguments: [String]) throws {
        guard arguments.count == 10, let cpu = Int(arguments[6]), (1...8).contains(cpu),
              let memory = UInt64(arguments[7]), (1024...16384).contains(memory) else {
            throw NSError(domain: "VerificationLauncher", code: 1)
        }
        // An APFS clone has private COW writable state. No sharing or disk
        // reuse, and never attach the operator image itself as writable.
        guard clonefile(arguments[1], arguments[2], 0) == 0, chmod(arguments[2], 0o600) == 0 else {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
        }
        let config = VZVirtualMachineConfiguration()
        let boot = VZLinuxBootLoader(kernelURL: URL(fileURLWithPath: arguments[3]))
        boot.initialRamdiskURL = URL(fileURLWithPath: arguments[4])
        boot.commandLine = "root=/dev/vda ro rootwait quiet systemd.show_status=false"
        config.bootLoader = boot
        config.cpuCount = cpu
        config.memorySize = memory * 1024 * 1024
        let system = try VZDiskImageStorageDeviceAttachment(url: URL(fileURLWithPath: arguments[2]), readOnly: false)
        let input = try VZDiskImageStorageDeviceAttachment(url: URL(fileURLWithPath: arguments[5]), readOnly: true)
        config.storageDevices = [
            VZVirtioBlockDeviceConfiguration(attachment: system),
            VZVirtioBlockDeviceConfiguration(attachment: input)
        ]
        let serial = VZVirtioConsoleDeviceSerialPortConfiguration()
        serial.attachment = VZFileHandleSerialPortAttachment(
            fileHandleForReading: .standardInput, fileHandleForWriting: .standardOutput
        )
        config.serialPorts = [serial]
        try config.validate()
        receipt = arguments[8]
        nonce = arguments[9]
        machine = VZVirtualMachine(configuration: config)
        super.init()
        machine.delegate = self
    }

    func run() {
        let parent = getppid()
        signal(SIGTERM, SIG_IGN)
        term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
        term?.setEventHandler { [weak self] in self?.stop() }
        term?.resume()
        parentWatch = DispatchSource.makeTimerSource(queue: .main)
        parentWatch?.schedule(deadline: .now(), repeating: .milliseconds(250))
        parentWatch?.setEventHandler { [weak self] in
            if parent == 1 || getppid() != parent { self?.stop() }
        }
        parentWatch?.resume()
        machine.start { result in
            if case .failure = result {
                self.finish()
            }
        }
    }

    func stop() {
        if machine.state == .stopped { finish() }
        if machine.canStop {
            machine.stop { _ in self.finish() }
        }
    }

    func finish() {
        guard machine.state == .stopped else { exit(3) }
        let file = open(receipt, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
        guard file >= 0 else { exit(3) }
        let bytes = Array("\(getpid()):\(nonce)\n".utf8)
        let count = bytes.withUnsafeBytes { Darwin.write(file, $0.baseAddress, bytes.count) }
        guard count == bytes.count, fsync(file) == 0 else { exit(3) }
        close(file)
        let directory = open((receipt as NSString).deletingLastPathComponent, O_RDONLY)
        guard directory >= 0, fsync(directory) == 0 else { exit(3) }
        close(directory)
        exit(0)
    }

    func guestDidStop(_ virtualMachine: VZVirtualMachine) {
        finish()
    }

    func virtualMachine(_ virtualMachine: VZVirtualMachine, didStopWithError error: Error) {
        finish()
    }
}

do {
    let launcher = try Launcher(arguments: CommandLine.arguments)
    launcher.run()
    withExtendedLifetime(launcher) { dispatchMain() }
} catch {
    exit(2) // No VM was started.
}
