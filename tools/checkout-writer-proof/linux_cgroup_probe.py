#!/usr/bin/env python3
"""Synthetic containment probe for a disposable root-operated cgroup v2 host."""

import json
import os
from pathlib import Path
import pwd
import subprocess
import sys
import tempfile
import time
import uuid

CGROUP = Path("/sys/fs/cgroup")
SCRIPT = Path(__file__).resolve()


def identity(path):
    info = path.stat()
    return [info.st_dev, info.st_ino]


def record(job, state):
    temporary = job / "record.tmp"
    with temporary.open("x") as handle:
        json.dump(state, handle)
        handle.flush()
        os.fsync(handle.fileno())
    temporary.replace(job / "record.json")
    fd = os.open(job, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def populated(group):
    events = dict(line.split() for line in (group / "cgroup.events").read_text().splitlines())
    if events["populated"] not in ("0", "1"):
        raise RuntimeError("unrecognized kernel evidence")
    return events["populated"] == "1"


def wait_for(condition):
    deadline = time.monotonic() + 8
    while not condition():
        if time.monotonic() >= deadline:
            raise TimeoutError("fixture acknowledgment timed out")
        time.sleep(0.02)


def writer(job, gate):
    # No checkout access before the parent releases this barrier.
    if os.read(gate, 1) != b"1":
        raise RuntimeError("writer reservation was not released")
    os.close(gate)
    nobody = pwd.getpwnam("nobody")
    os.setgroups([])
    os.setgid(nobody.pw_gid)
    os.setuid(nobody.pw_uid)
    checkout = job / "checkout"
    with (checkout / "tracked").open("ab", buffering=0) as handle:
        if os.fork() == 0:
            os.setsid()
            (checkout / "ready").touch(exist_ok=False)
            while not (checkout / "release").exists():
                time.sleep(0.02)
            handle.write(b"late write\n")
            os._exit(0)
        wait_for(lambda: (checkout / "ready").exists())


def controller(job, attempt, action):
    state = json.loads((job / "record.json").read_text())
    if state["attempt"] != attempt:
        return 2
    group = CGROUP / ("ac-writer-proof-" + str(uuid.UUID(attempt)))
    checkout = job / "checkout"
    boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
    if state["identity"] != [boot, identity(group), identity(checkout)]:
        return 2
    if action == "seal":
        if state["phase"] not in ("reserved", "sealing"):
            return 2
        state["phase"] = "sealing"
        record(job, state)
        (group / "cgroup.kill").write_text("1")
        wait_for(lambda: not populated(group))
        with (checkout / "tracked").open("rb") as handle:
            os.fsync(handle.fileno())
        state["phase"] = "stopped"
        record(job, state)
        return 0
    if state["phase"] != "stopped" or populated(group):
        return 2
    with (checkout / "tracked").open("ab", buffering=0) as handle:
        handle.write(b"host write\n")
    return 0


def invoke(job, attempt, action):
    # Each decision runs in a new process with no inherited coordinator state.
    return subprocess.run([sys.executable, SCRIPT, action, job, attempt],
                          check=False, timeout=15).returncode


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def probe():
    require(sys.platform == "linux" and os.geteuid() == 0 and
            (CGROUP / "cgroup.controllers").is_file(),
            "requires a disposable Linux host with writable cgroup v2 and root")
    attempt = str(uuid.uuid4())
    group = CGROUP / ("ac-writer-proof-" + attempt)
    with tempfile.TemporaryDirectory(prefix="ac-writer-proof-", dir="/var/tmp") as path:
        job = Path(path)
        group.mkdir()
        try:
            require((group / "cgroup.kill").is_file(), "cgroup.kill unavailable")
            checkout = job / "checkout"
            nobody = pwd.getpwnam("nobody")
            checkout.mkdir(mode=0o700)
            os.chown(checkout, nobody.pw_uid, nobody.pw_gid)
            job.chmod(0o711)
            tracked = checkout / "tracked"
            tracked.write_bytes(b"baseline\n")
            tracked.chmod(0o600)
            os.chown(tracked, nobody.pw_uid, nobody.pw_gid)
            boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
            record(job, {"attempt": attempt, "phase": "reserved",
                         "identity": [boot, identity(group), identity(checkout)]})
            read_gate, write_gate = os.pipe()
            try:
                child = subprocess.Popen([sys.executable, SCRIPT, "writer", job, str(read_gate)],
                                         pass_fds=(read_gate,), stdout=subprocess.DEVNULL,
                                         stderr=subprocess.DEVNULL)
                (group / "cgroup.procs").write_text(str(child.pid))
                os.write(write_gate, b"1")
            finally:
                os.close(read_gate)
                os.close(write_gate)
            require(child.wait(timeout=12) == 0, "fixture writer setup failed")
            require(populated(group), "leader exited without a live descendant in custody")
            require(invoke(job, attempt, "commit") == 2, "commit admitted without exact stop proof")
            require(tracked.read_bytes() == b"baseline\n", "denial changed the checkout")
            require(populated(group), "descendant stopped before seal")
            require(invoke(job, attempt, "seal") == 0, "exact seal did not stop the writer")
            (checkout / "release").touch()
            require(invoke(job, str(uuid.uuid4()), "commit") == 2, "stale proof admitted a host write")
            require(invoke(job, attempt, "commit") == 0, "exact proof did not admit host write")
            require(tracked.read_bytes() == b"baseline\nhost write\n", "unexpected checkout bytes")
        finally:
            if populated(group):
                (group / "cgroup.kill").write_text("1")
                wait_for(lambda: not populated(group))
            group.rmdir()
    print("PASS: exact stop gates a synthetic checkout write across controller replacement")


if __name__ == "__main__":
    if len(sys.argv) == 1:
        probe()
    elif len(sys.argv) == 4 and sys.argv[1] == "writer":
        writer(Path(sys.argv[2]), int(sys.argv[3]))
    elif len(sys.argv) == 4 and sys.argv[1] in ("seal", "commit"):
        sys.exit(controller(Path(sys.argv[2]), sys.argv[3], sys.argv[1]))
    else:
        sys.exit(2)
