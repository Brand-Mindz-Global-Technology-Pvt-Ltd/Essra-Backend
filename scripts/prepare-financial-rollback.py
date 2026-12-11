"""Local-only source rollback packages. Never includes environment files or DB data."""
import argparse
import hashlib
import io
import json
import subprocess
import uuid
import zipfile
from pathlib import Path

BASE = Path(__file__).resolve().parents[1]

def sha(data):
    return hashlib.sha256(data).hexdigest()

def git(repo, *args):
    return subprocess.check_output(["git", "-c", "safe.directory=" + repo.as_posix(), "-C", str(repo), *args])

def archive(repo, ref):
    commit = git(repo, "rev-parse", "--verify", ref + "^{commit}").decode().strip()
    data = io.BytesIO(git(repo, "archive", "--format=zip", commit))
    with zipfile.ZipFile(data) as reader:
        for name in reader.namelist():
            path = Path(name)
            if path.is_absolute() or ".." in path.parts or any(part in {"tmp", "node_modules", ".aws", ".codex", "dist"} for part in path.parts):
                raise ValueError("Non-release archive content")
            if path.name == ".env" or (path.name.startswith(".env.") and path.name != ".env.example"):
                raise ValueError("Private environment file in archive")
    return commit, data

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--backend-ref", required=True)
    parser.add_argument("--frontend-ref", required=True)
    args = parser.parse_args()
    br, bz = archive(BASE, args.backend_ref)
    fr, fz = archive(BASE.parent / "Essra-Frontend", args.frontend_ref)
    for path in (BASE / "migrations").glob("*.sql"):
        if path.name[:3] <= "016":
            assert path.read_bytes().replace(b"\r\n", b"\n") == git(BASE, "show", br + ":migrations/" + path.name).replace(b"\r\n", b"\n"), path.name
    output = BASE / "tmp" / "section1-financial-rollback" / str(uuid.uuid4())
    output.mkdir(parents=True)
    manifest = {"backendBaseCommit": br, "frontendBaseCommit": fr, "backendArchive": "backend-schema018-rollback.zip", "frontendArchive": "frontend-rollback.zip", "retainedMigrations": ["017_order_channel.sql", "018_order_financial_records.sql"], "instructions": "Retain schema 017/018, ledger and all financial records. Roll frontend back first, then this schema-compatible backend. Pause financial recording/reporting during rollback: legacy reporting is not the new verified ledger. Do not restore the entire database automatically."}
    with zipfile.ZipFile(bz, "a", zipfile.ZIP_DEFLATED) as z:
        for file in manifest["retainedMigrations"]:
            if "migrations/" + file in z.namelist():
                raise ValueError("Choose the reviewed pre-channel/financial backend release")
            data = (BASE / "migrations" / file).read_bytes()
            z.writestr("migrations/" + file, data)
            manifest["migration" + file[:3] + "Checksum"] = sha(data.replace(b"\r\n", b"\n"))
    for label, z in [("backend", bz), ("frontend", fz)]:
        data = z.getvalue()
        (output / manifest[label + "Archive"]).write_bytes(data)
        manifest[label + "ArchiveSha256"] = sha(data)
        with zipfile.ZipFile(io.BytesIO(data)) as reader:
            assert reader.testzip() is None
            reader.extractall(output / (label + "-review"))
    (output / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print(json.dumps({"directory": str(output), **manifest}, indent=2))

if __name__ == "__main__":
    main()
