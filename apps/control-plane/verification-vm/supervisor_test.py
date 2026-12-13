import hashlib
import io
import json
import os
import subprocess
from pathlib import Path
import struct
import tarfile
import tempfile
import unittest

from unittest.mock import patch

from supervisor import extract_bundle, Invalid, read_media, Snapshot


def sha(data):
    return hashlib.sha256(data).hexdigest()


def media(*, bad_offset=False, bad_nonce=False, bad_padding=False, corrupt=False):
    snapshot = b"objects"
    declaration = b'[{"platform":"linux"}]'
    identity = dict(nonce="test-job", occurrenceId="step", entry=0, candidateSha="a" * 40,
                    declarationDigest=sha(declaration), qualificationId="qualification")
    manifest = json.dumps(dict(identity, nonce="other" if bad_nonce else "test-job", segments=[
        dict(offset=1 if bad_offset else 0, length=len(snapshot), digest=sha(snapshot)),
        dict(offset=len(snapshot), length=len(declaration), digest=sha(declaration))
    ])).encode()
    end = 16 + len(manifest) + len(snapshot) + len(declaration)
    padding = ((end + 511) // 512) * 512 - end
    data = struct.pack(">8sII", b"ACVMBLK1", len(manifest), end) + manifest + snapshot + declaration
    data += (b"!" if bad_padding else b"\0") * padding
    expected = dict(length=len(data), digest=sha(data), identity=identity, nonce="test-job", mediaBytes=4096)
    if corrupt:
        data = data[:16 + len(manifest)] + b"!" + data[17 + len(manifest):]
    return io.BytesIO(data), len(data), expected


class MediaTest(unittest.TestCase):
    def test_valid_read_before_extraction(self):
        _, identity, segments = read_media(*media())
        self.assertEqual(identity["occurrenceId"], "step")
        self.assertEqual(len(segments), 2)

    def test_rejects_corruption_and_structural_errors(self):
        for field in ("bad_offset", "bad_nonce", "bad_padding", "corrupt"):
            with self.subTest(field=field), self.assertRaises(Invalid):
                read_media(*media(**{field: True}))

    def test_exact_detached_snapshot_without_commit_history(self):
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory) / "source"
            repo.mkdir()
            root = Path(directory) / "job"
            root.mkdir()
            pack = Path(directory) / "objects.pack"

            def git(*args, **options):
                return subprocess.run(["git", *args], cwd=repo, check=True, stderr=subprocess.DEVNULL,
                                      stdout=options.pop("stdout", subprocess.PIPE), **options).stdout

            git("init", "--quiet", "--template=")
            git("-c", "user.name=Fixture", "-c", "user.email=fixture@localhost",
                "commit", "--quiet", "--allow-empty", "-m", "Ancestor not in snapshot")
            file = repo / "payload"
            file.write_bytes(b"exact payload")
            file.chmod(0o755)
            git("add", "payload")
            git("-c", "user.name=Fixture", "-c", "user.email=fixture@localhost",
                "commit", "--quiet", "-m", "Candidate")
            candidate = git("rev-parse", "HEAD").decode().strip()
            objects = (candidate + "\n").encode() + git("rev-parse", "HEAD^{tree}", "HEAD:payload")
            with pack.open("wb") as data:
                git("pack-objects", "--stdout", input=objects, stdout=data)

            with patch("supervisor.ROOT", root), patch("supervisor.UID", os.getuid()), patch("supervisor.os.chown"):
                snapshot = Snapshot(candidate, pack, lambda *_: None, 4096, 10)
                self.assertTrue(snapshot.unchanged())
                self.assertEqual((root / "git/HEAD").read_text(), candidate + "\n")
                recorded = root / "checkout/payload"
                self.assertEqual(recorded.read_bytes(), b"exact payload")
                recorded.chmod(0o644)
                self.assertFalse(snapshot.unchanged())

    def test_rejects_external_paths_and_links_in_the_staged_bundle(self):
        for name, kind in (("../outside", tarfile.REGTYPE), ("/outside", tarfile.REGTYPE),
                           ("link", tarfile.SYMTYPE), ("hard", tarfile.LNKTYPE), ("device", tarfile.CHRTYPE)):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as directory:
                archive = Path(directory) / "stage.tar"
                with tarfile.open(archive, "w", format=tarfile.USTAR_FORMAT) as writer:
                    member = tarfile.TarInfo(name)
                    member.type = kind
                    writer.addfile(member)
                with self.assertRaises(Invalid):
                    extract_bundle(archive, Path(directory) / "staged", lambda *_: None)


if __name__ == "__main__":
    unittest.main()
