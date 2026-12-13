#!/usr/bin/python3
"""Trusted Ubuntu 24.04 ARM64 verification supervisor. Never imports project code."""

import array
import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import platform
import queue
import re
import resource
import stat
import struct
import subprocess
import tarfile
import threading
import time
import tty

FRAME_LIMIT = 65536
MANIFEST_LIMIT = 32768
LOG_LIMIT = 32 * 1024 * 1024
UID = 61120
ROOT = Path("/var/lib/autocatalyst-verification/job")
SAFE_ENV = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_OPTIONAL_LOCKS": "0", "GIT_TERMINAL_PROMPT": "0"}
GIT = ["/usr/bin/git", "--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"]


class Invalid(Exception):
    pass


def require(test):
    if not test:
        raise Invalid()


def read_exact(file, size):
    data = bytearray()
    while len(data) < size:
        chunk = file.read(size - len(data))
        require(chunk)
        data.extend(chunk)
    return bytes(data)


def unique_object(pairs):
    value = dict(pairs)
    require(len(value) == len(pairs))
    return value


def decode(data):
    return json.loads(data.decode("utf-8", errors="strict"), object_pairs_hook=unique_object)


def digest_matches(file, start, length, expected):
    file.seek(start)
    h = hashlib.sha256()
    while length:
        data = read_exact(file, min(length, 1024 * 1024))
        h.update(data)
        length -= len(data)
    return h.hexdigest() == expected


def hex_string(value, sizes):
    return isinstance(value, str) and len(value) in sizes and bool(re.fullmatch("[a-f0-9]+", value))


def bounded_int(value, lower, upper):
    return type(value) is int and lower <= value <= upper


def read_media(file, size, bootstrap):
    require(bounded_int(bootstrap["mediaBytes"], 512, 1024 ** 3))
    require(bounded_int(size, 512, bootstrap["mediaBytes"]) and size % 512 == 0)
    require(bootstrap["length"] == size and digest_matches(file, 0, size, bootstrap["digest"]))
    file.seek(0)
    magic, manifest_length, end = struct.unpack(">8sII", read_exact(file, 16))
    require(magic == b"ACVMBLK1" and bounded_int(manifest_length, 1, MANIFEST_LIMIT))
    cursor = 16 + manifest_length
    require(cursor < end <= size and size == ((end + 511) // 512) * 512)
    manifest = decode(read_exact(file, manifest_length))
    segments = manifest.pop("segments")
    require(manifest == bootstrap["identity"] and manifest["nonce"] == bootstrap["nonce"])
    require(set(manifest) == {"occurrenceId", "entry", "nonce", "candidateSha", "declarationDigest", "qualificationId"})
    require(hex_string(manifest["candidateSha"], (40, 64)) and hex_string(manifest["declarationDigest"], (64,)))
    require(isinstance(segments, list) and len(segments) in (2, 3))
    require(segments[1]["digest"] == manifest["declarationDigest"])
    offset = 0
    for item in segments:
        require(set(item) == {"offset", "length", "digest"})
        require(bounded_int(item["offset"], offset, offset))
        length = item["length"]
        require(bounded_int(length, 1, end - cursor - offset))
        require(hex_string(item["digest"], (64,)) and digest_matches(file, cursor + offset, length, item["digest"]))
        offset += length
    require(cursor + offset == end)
    file.seek(end)
    require(read_exact(file, size - end) == bytes(size - end))
    return cursor, manifest, segments


class Wire:
    def __init__(self, serial):
        self.serial = serial
        self.incoming = queue.Queue(maxsize=1)
        self.rx = 0
        self.tx = 0
        self.nonce = None
        threading.Thread(target=self.read_worker, daemon=True).start()

    def read_worker(self):
        try:
            while True:
                length, = struct.unpack(">I", read_exact(self.serial, 4))
                require(0 < length <= FRAME_LIMIT)
                self.incoming.put(decode(read_exact(self.serial, length)))
        except Exception:
            self.incoming.put(None)

    def receive(self, types, timeout=None):
        frame = self.incoming.get(timeout=timeout)
        require(isinstance(frame, dict) and frame.get("version") == 1 and frame.get("seq") == self.rx)
        if self.nonce is None:
            require(isinstance(frame["nonce"], str) and re.fullmatch("[0-9a-f-]{36}", frame["nonce"]))
            self.nonce = frame["nonce"]
        require(frame["nonce"] == self.nonce and frame["type"] in types)
        expected = {"version", "seq", "nonce", "type"}
        if frame["type"] == "bootstrap":
            expected |= {"identity", "length", "digest", "mediaBytes", "expandedBytes", "fileCount", "guestKernel"}
        if frame["type"] == "grant":
            expected.add("phase")
        require(set(frame) == expected)
        self.rx += 1
        return frame

    @staticmethod
    def write(serial, data):
        output = memoryview(data)
        while output:
            size = serial.write(output)
            require(size > 0)
            output = output[size:]

    def send(self, kind, **extra):
        data = json.dumps(dict(version=1, seq=self.tx, nonce=self.nonce, type=kind, **extra),
                          separators=(",", ":")).encode()
        require(0 < len(data) <= FRAME_LIMIT)
        self.write(self.serial, struct.pack(">I", len(data)) + data)
        self.tx += 1


def run(args, **options):
    return subprocess.run(args, env=SAFE_ENV, timeout=60, check=True, stderr=subprocess.DEVNULL, **options).stdout


def copy_segment(file, cursor, segment, dest):
    file.seek(cursor + segment["offset"])
    remaining = segment["length"]
    with dest.open("xb") as out:
        while remaining:
            data = read_exact(file, min(remaining, 1024 * 1024))
            out.write(data)
            remaining -= len(data)


def safe_path(path):
    require(len(os.fsencode(path)) <= 4096)
    require(not path.startswith("/") and "\\" not in path and "\x00" not in path)
    parts = path.split("/")
    require(len(parts) <= 64 and all(part not in ("", ".", "..") and part.lower() != ".git" for part in parts))
    return parts


def make_parents(base, parts, allocate):
    for part in parts:
        base /= part
        if not base.exists():
            allocate(0, 1)
            base.mkdir(mode=0o755)
        require(base.is_dir() and not base.is_symlink())


def extract_bundle(archive, destination, allocate):
    destination.mkdir(mode=0o755)
    # Streaming, plain tar, with only regular files and directories. No
    # ownership, links, modes beyond executable, xattrs, or device metadata.
    with tarfile.open(archive, mode="r|") as tar:
        for member in tar:
            require(member.type in (tarfile.REGTYPE, tarfile.DIRTYPE) and not member.pax_headers)
            parts = safe_path(member.name)
            path = destination.joinpath(*parts)
            if member.isdir():
                make_parents(destination, parts, allocate)
            else:
                allocate(member.size, 1)
                make_parents(destination, parts[:-1], allocate)
                with path.open("xb") as out, tar.extractfile(member) as src:
                    remaining = member.size
                    while remaining:
                        data = read_exact(src, min(remaining, 1024 * 1024))
                        out.write(data)
                        remaining -= len(data)
                path.chmod(0o555 if member.mode & 0o100 else 0o444)


class Snapshot:
    def __init__(self, candidate, pack, allocate, max_bytes, max_files):
        self.checkout = ROOT / "checkout"
        self.admin = ROOT / "git"
        self.checkout.mkdir(mode=0o755)
        self.admin.mkdir(mode=0o755)
        self.candidate = candidate
        self.algorithm = "sha1" if len(candidate) == 40 else "sha256"
        self.args = GIT + ["--git-dir=" + str(self.admin), "--work-tree=" + str(self.checkout)]
        self.git("init", "-q", "--template=", "--object-format=" + self.algorithm)
        with pack.open("rb") as data:
            run(self.args + ["index-pack", "--stdin"], stdin=data, stdout=subprocess.DEVNULL)
        packed, = (self.admin / "objects/pack").glob("*.idx")
        objects = 0
        total = 0
        with subprocess.Popen(self.args + ["verify-pack", "-v", str(packed)], env=SAFE_ENV, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL) as listing:
            try:
                for row in listing.stdout:
                    fields = row.split()
                    if fields and len(fields[0]) == len(candidate) and hex_string(fields[0].decode(), (len(candidate),)):
                        require(len(fields) >= 5 and fields[1] in (b"commit", b"tree", b"blob"))
                        total += int(fields[2])
                        objects += 1
                        require(total <= max_bytes and objects <= max_files + 2)
                require(listing.wait(timeout=60) == 0)
            finally:
                if listing.poll() is None:
                    listing.kill()
        # Load the index without filters; materialize blobs ourselves, never
        # through candidate-supplied attributes or a checkout hook.
        require(self.git("cat-file", "-t", candidate).strip() == b"commit")
        (self.admin / "HEAD").write_text(candidate + "\n")
        self.git("read-tree", candidate)
        self.index = self.git("ls-files", "--stage", "-z")
        self.files = []
        records = self.index.decode("utf-8", errors="strict").split("\0")
        require(records.pop() == "" and len(records) <= max_files)
        for record in records:
            identity, path = record.split("\t", 1)
            mode, blob, stage = identity.split()
            require(mode in ("100644", "100755", "120000") and stage == "0")
            parts = safe_path(path)
            absolute = self.checkout.joinpath(*parts)
            make_parents(self.checkout, parts[:-1], allocate)
            length = int(self.git("cat-file", "-s", blob))
            allocate(length, 1)
            if mode == "120000":
                require(length <= 4096)
                target = self.git("cat-file", "blob", blob).decode()
                safe_path(target)  # Relative, non-traversing links only.
                absolute.symlink_to(target)
            else:
                with absolute.open("xb") as out:
                    run(self.args + ["cat-file", "blob", blob], stdout=out)
                absolute.chmod(0o755 if mode == "100755" else 0o644)
            self.files.append((parts, mode, blob, length))
        for directory, subdirs, files in os.walk(self.checkout, followlinks=False):
            os.chown(directory, UID, UID)
            for path in subdirs + files:
                os.chown(Path(directory) / path, UID, UID, follow_symlinks=False)
        require(self.unchanged())

    def git(self, *arguments):
        return run(self.args + list(arguments), stdout=subprocess.PIPE)

    def unchanged(self):
        try:
            require(self.checkout.is_dir() and not self.checkout.is_symlink())
            require(not os.path.lexists(self.checkout / ".git"))
            require((self.admin / "HEAD").read_text() == self.candidate + "\n")
            require(self.git("ls-files", "--stage", "-z") == self.index)
            visited = set()
            for parts, mode, blob, length in self.files:
                parent = self.checkout
                for part in parts[:-1]:
                    parent /= part
                    if parent not in visited:
                        require(stat.S_ISDIR(parent.lstat().st_mode))
                        visited.add(parent)
                path = parent / parts[-1]
                info = path.lstat()
                h = hashlib.new(self.algorithm, f"blob {length}\0".encode())
                if mode == "120000":
                    require(stat.S_ISLNK(info.st_mode))
                    h.update(os.fsencode(os.readlink(path)))
                else:
                    require(stat.S_ISREG(info.st_mode) and info.st_size == length and
                            bool(info.st_mode & stat.S_IXUSR) == (mode == "100755"))
                    with path.open("rb") as stream:
                        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                            h.update(chunk)
                require(h.hexdigest() == blob)
            return True
        except (Invalid, OSError, subprocess.SubprocessError):
            return False


def properties_bootstrap(expected_kernel):
    release = Path("/etc/os-release").read_text()
    require('VERSION_ID="24.04"' in release and re.search(r"^ID=ubuntu$", release, flags=re.M))
    require(platform.machine() == "aarch64" and platform.release() == expected_kernel)
    require({path.name for path in Path("/sys/class/net").iterdir()} == {"lo"})
    require(Path("/sys/fs/cgroup/cgroup.controllers").is_file() and Path("/bin/sh").is_file())
    require(Path("/sys/block/vdb/ro").read_text().strip() == "1")


def phase_run(wire, phase, declared, snapshot):
    require(snapshot.unchanged())
    unit = "ac-verify-" + phase + ".service"
    output = ROOT / (phase + ".log")
    output.touch(mode=0o600, exist_ok=False)
    writable = [snapshot.checkout, ROOT / "home", ROOT / "tmp", ROOT / "cache"]
    properties = [
        f"User={UID}", f"Group={UID}", "NoNewPrivileges=yes", "CapabilityBoundingSet=", "AmbientCapabilities=",
        "PrivateNetwork=yes", "PrivateDevices=yes", "ProtectSystem=strict", "ProtectHome=yes", "PrivateMounts=yes",
        "ProtectKernelTunables=yes", "ProtectKernelModules=yes", "ProtectKernelLogs=yes", "ProtectControlGroups=yes",
        "ProtectClock=yes", "ProtectProc=invisible", "RestrictSUIDSGID=yes", "RestrictNamespaces=yes",
        "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6", "SystemCallFilter=~@mount @reboot @swap @raw-io @debug",
        "TemporaryFileSystem=/run:ro", "InaccessiblePaths=-/dev/shm -/dev/mqueue -/dev/pts",
        "ReadWritePaths=" + " ".join(map(str, writable)), "ExitType=cgroup", "RemainAfterExit=yes", "KillMode=control-group",
        "TimeoutStopSec=4s", "TasksMax=512", f"LimitFSIZE={LOG_LIMIT + 1}",
        "WorkingDirectory=" + str(snapshot.checkout), "StandardInput=null",
        "StandardOutput=file:" + str(output), "StandardError=inherit"
    ]
    env = dict(SAFE_ENV, PATH="/opt/verification/bin:/usr/bin:/bin", HOME=str(writable[1]), TMPDIR=str(writable[2]),
               XDG_CACHE_HOME=str(writable[3]), GIT_DIR=str(snapshot.admin), GIT_WORK_TREE=str(snapshot.checkout),
               GIT_CONFIG_COUNT="1", GIT_CONFIG_KEY_0="safe.directory", GIT_CONFIG_VALUE_0=str(snapshot.checkout),
               VERIFICATION_STAGED_INPUTS=str(ROOT / "staged"))
    canceled = False
    result = None
    try:
        run(["systemd-run", "--quiet", "--unit=" + unit, "--service-type=exec",
             *("--property=" + arg for arg in properties), "--", "/usr/bin/env", "-i",
             *(k + "=" + v for k, v in env.items()), "/bin/sh", "-c", declared["command"]])
        wire.send("started", phase=phase)
        with output.open("rb") as logs:
            while True:
                try:
                    wire.receive(("stop",), timeout=0.03)
                    canceled = True
                    break
                except queue.Empty:
                    pass
                chunk = logs.read(24 * 1024)
                if chunk:
                    wire.send("output", phase=phase, data=base64.b64encode(chunk).decode())
                    continue
                details = run(["systemctl", "show", unit, "--property=MainPID,ExecMainCode,ExecMainStatus,ControlGroup"],
                              stdout=subprocess.PIPE)
                fields = dict(line.split("=", 1) for line in details.decode().splitlines() if "=" in line)
                if fields["MainPID"] != "0" or fields["ExecMainCode"] == "0":
                    continue
                group = fields["ControlGroup"]
                require(not group or group == "/system.slice/" + unit)
                events = Path("/sys/fs/cgroup" + (group or "/system.slice/" + unit) + "/cgroup.events")
                try:
                    empty = "populated 0" in events.read_text().splitlines()
                except FileNotFoundError:
                    empty = True
                # ExitType=cgroup does not mistake a vanished shell for a
                # clean result. If descendants outlive it, fail cleanup.
                if empty:
                    while chunk := logs.read(24 * 1024):
                        wire.send("output", phase=phase, data=base64.b64encode(chunk).decode())
                code = int(fields["ExecMainCode"])
                status = int(fields["ExecMainStatus"])
                require(code in (1, 2, 3) and 0 <= status <= 255)
                result = (status if code == 1 else min(255, 128 + status), empty)
                break
    finally:
        run(["systemctl", "stop", unit])
    if canceled:
        return None
    exit_code, empty = result
    wire.send("result", phase=phase, exitCode=exit_code, empty=empty, intact=snapshot.unchanged())
    return exit_code == 0 and empty


def supervise(wire, bootstrap):
    try:
        properties_bootstrap(bootstrap["guestKernel"])
    except Exception:
        wire.send("reject", code="guest_unhealthy")
        return
    try:
        max_bytes, max_files = bootstrap["expandedBytes"], bootstrap["fileCount"]
        require(bounded_int(max_bytes, 1, 4 * 1024 ** 3) and bounded_int(max_files, 1, 250_000))
        used = files = 0

        def allocate(size, count):
            nonlocal used, files
            used += size
            files += count
            require(0 <= used <= max_bytes and files <= max_files)

        ROOT.mkdir(mode=0o755)
        with open("/dev/vdb", "rb") as block:
            size = array.array("Q", [0])
            fcntl.ioctl(block, 0x80081272, size, True)  # Linux ARM64 BLKGETSIZE64
            cursor, identity, segments = read_media(block, size[0], bootstrap)
            require(segments[1]["length"] <= 256 * 1024)
            block.seek(cursor + segments[1]["offset"])
            declarations = decode(read_exact(block, segments[1]["length"]))
            require(isinstance(declarations, list) and 1 <= len(declarations) <= 20 and
                    bounded_int(identity["entry"], 0, len(declarations) - 1))
            require(all(entry["platform"] == "linux" for entry in declarations))
            entry = declarations[identity["entry"]]
            pack = ROOT / "snapshot.pack"
            copy_segment(block, cursor, segments[0], pack)
            snapshot = Snapshot(identity["candidateSha"], pack, allocate, max_bytes, max_files)
            pack.unlink()
            if len(segments) == 3:
                archive = ROOT / "bundle.tar"
                copy_segment(block, cursor, segments[2], archive)
                extract_bundle(archive, ROOT / "staged", allocate)
                archive.unlink()
        for private in ("home", "tmp", "cache"):
            path = ROOT / private
            path.mkdir(mode=0o700)
            os.chown(path, UID, UID)
    except Exception:
        wire.send("reject", code="guest_input_invalid")
        return

    wire.send("ready")
    phases = [("setup", entry["setup"])] if "setup" in entry else []
    phases.append(("check", entry))
    for phase, declared in phases:
        grant = wire.receive(("grant", "stop"))
        if grant["type"] == "stop":
            return
        require(grant["phase"] == phase)
        result = phase_run(wire, phase, declared, snapshot)
        if result is None:
            return
        if not result:
            break
    end = wire.receive(("finish", "stop"))
    if end["type"] == "finish":
        wire.send("stopped")


def main():
    os.umask(0o022)
    resource.setrlimit(resource.RLIMIT_AS, (768 * 1024 ** 2, 768 * 1024 ** 2))
    try:
        deadline = time.monotonic() + 30
        while not (Path("/dev/hvc0").exists() and Path("/dev/vdb").exists()):
            require(time.monotonic() < deadline)
            time.sleep(0.1)
        fd = os.open("/dev/hvc0", os.O_RDWR | os.O_NOCTTY)
        tty.setraw(fd)
        with os.fdopen(fd, "r+b", buffering=0) as serial:
            Wire.write(serial, b"ACVMHEL1")
            wire = Wire(serial)
            supervise(wire, wire.receive(("bootstrap", "stop")))
    finally:
        subprocess.run(["/usr/bin/systemctl", "--no-block", "poweroff"], env=SAFE_ENV, timeout=5, check=False)


if __name__ == "__main__":
    main()
