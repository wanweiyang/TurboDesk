"""Compile the Go companion for the host's Tauri target. No external packages."""
from pathlib import Path
import os
import subprocess

root = Path(__file__).resolve().parents[1]
meta = subprocess.check_output(['rustc', '-vV'], text=True)
target = next(line.split(': ')[1] for line in meta.splitlines() if line.startswith('host: '))
arch = {'aarch64': 'arm64', 'x86_64': 'amd64'}[target.split('-')[0]]
system = next(s for s in ['darwin', 'windows', 'linux'] if s in target)
binary = 'turbodesk-gateway-' + target + ('.exe' if system == 'windows' else '')
dest = root / 'src-tauri' / 'binaries' / binary
dest.parent.mkdir(exist_ok=True)
subprocess.run(['go', 'build', '-trimpath', '-ldflags=-s -w', '-o', str(dest), '.'],
               env=dict(os.environ, GOOS=system, GOARCH=arch, CGO_ENABLED='0'), cwd=root, check=True)
