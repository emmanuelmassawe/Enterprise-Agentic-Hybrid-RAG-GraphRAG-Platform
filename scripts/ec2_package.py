#!/usr/bin/env python3
"""Create a source-only EC2 handoff artifact. No AWS calls or credentials.

Only tracked, allowlisted build inputs and runbooks enter the archive. Never
archive a whole checkout, runtime environment, DB dump or private key.
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import subprocess
import tarfile

ROOT = Path(__file__).resolve().parents[1]
EXACT = {
    "services/ingest-graph/Dockerfile", "services/ingest-graph/pyproject.toml",
    "infra/ec2/compose.yml", "infra/ec2/nginx.conf", "infra/ec2/.env.example",
    "infra/ec2/README.md", ".dockerignore", "LICENSE",
    "docs/project-status.md", "docs/remaining-phases.md", "docs/api/openapi.json",
    "docs/adr/0022-ec2-python-and-neo4j.md",
}
PREFIXES = {
    "services/ingest-graph/src/": {".py"},
    "policies/": {".yaml", ".json"},
    "graph/": {".cypher"},
    "docs/diagrams/": {".md", ".mmd"},
}


def allowed(name: str) -> bool:
    path = PurePosixPath(name)
    if path.is_absolute() or ".." in path.parts or "\\" in name:
        return False
    if name in EXACT:
        return True
    if any(p.startswith(".") or p == "__pycache__" for p in path.parts):
        return False
    return any(name.startswith(prefix) and path.suffix in suffixes
               for prefix, suffixes in PREFIXES.items())


def archive(root: Path, names: list[str], revision: str, output: Path) -> dict:
    contents: dict[str, bytes] = {}
    for name in sorted(set(names)):
        if not allowed(name):
            continue
        source = root / name
        if any(p.is_symlink() for p in [source, *source.parents] if p != root.parent):
            raise ValueError("symlinks are not release inputs")
        if not source.is_file() or not source.resolve().is_relative_to(root.resolve()):
            raise ValueError("invalid release input")
        contents[name] = source.read_bytes()
    if not EXACT.issubset(contents):
        raise ValueError("required release input missing")
    manifest = {"revision": revision, "kind": "source-only-not-deployed", "files": {
        name: hashlib.sha256(data).hexdigest() for name, data in contents.items()
    }}
    contents["release-manifest.json"] = (json.dumps(manifest, indent=2) + "\n").encode()
    output.parent.mkdir(parents=True, exist_ok=True)
    with tarfile.open(output, "w:gz") as tar:
        for name, data in contents.items():
            entry = tarfile.TarInfo(name)
            entry.size = len(data)
            entry.mode = 0o644
            entry.mtime = 0
            tar.addfile(entry, io.BytesIO(data))
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    names = subprocess.check_output(["git", "ls-files", "-z"], cwd=ROOT).decode().split("\0")
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    manifest = archive(ROOT, names, revision, args.output)
    print(f"Source-only archive: {len(manifest['files'])} inputs; no deployment performed")


if __name__ == "__main__":
    main()
