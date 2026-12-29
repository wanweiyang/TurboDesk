#!/usr/bin/env python3
"""Build the four portable TurboDesk archives offline with Python 3 and Go 1.23+."""

import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
import zipfile


ROOT = Path(__file__).resolve().parents[1]
BUILD = ROOT / "build"
VERSION = "0.3.0"


def package(system, arch):
    windows = system == "windows"
    target = f"TurboDesk-{VERSION}-{system}-{arch}"
    assets = ROOT / "scripts" / "portable" / system
    script = ".cmd" if windows else ".sh"
    helpers = ["README.txt", "install-autostart" + script, "uninstall-autostart" + script]
    env = dict(os.environ, GOOS=system, GOARCH=arch, CGO_ENABLED="0",
               GOTOOLCHAIN="local", GOPROXY="off", GOWORK="off", GOFLAGS="")
    flags = "-s -w -H=windowsgui" if windows else "-s -w"

    with tempfile.TemporaryDirectory(dir=BUILD) as tmp:
        binary = Path(tmp) / ("TurboDesk.exe" if windows else "TurboDesk")
        subprocess.run(["go", "build", "-trimpath", "-buildvcs=false", "-ldflags", flags,
                        "-o", str(binary), "."], cwd=ROOT, env=env, check=True)

        # Only include the explicitly listed files, never Mac metadata or local config.
        if windows:
            archive = Path(tmp) / (target + ".zip")
            with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as out:
                out.write(binary, binary.name)
                for name in helpers:
                    text = (assets / name).read_text(encoding="utf-8")
                    encoding = "utf-8-sig" if name == "README.txt" else "ascii"
                    out.writestr(name, text.replace("\n", "\r\n").encode(encoding))
        else:
            archive = Path(tmp) / (target + ".tar.gz")
            with tarfile.open(archive, "w:gz") as out:
                for path in [binary] + [assets / name for name in helpers]:
                    info = tarfile.TarInfo(path.name)
                    info.size = path.stat().st_size
                    info.mode = 0o644 if path.name == "README.txt" else 0o755
                    with path.open("rb") as content:
                        out.addfile(info, content)

        dest = BUILD / archive.name
        archive.replace(dest)
        print(f"Built {dest}", flush=True)


def main():
    BUILD.mkdir(exist_ok=True)
    for system in ("windows", "linux"):
        for arch in ("amd64", "arm64"):
            package(system, arch)


if __name__ == "__main__":
    main()
