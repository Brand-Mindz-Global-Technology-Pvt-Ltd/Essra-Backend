"""Build local rollback packages without staging, modifying Git or contacting hosting.
Requires only Python's standard library and Git. Output is under ignored tmp/.
"""
import hashlib
import io
import json
import subprocess
import uuid
import zipfile
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]
FRONTEND = BACKEND.parent / "Essra-Frontend"
OUTPUT = BACKEND / "tmp" / "section1-rollback" / str(uuid.uuid4())


def git(repo, *args):
    return subprocess.check_output(
        ["git", "-c", "safe.directory=" + repo.as_posix(), "-C", str(repo), *args]
    )


def sha(data):
    return hashlib.sha256(data).hexdigest()


def checked_archive(repo):
    base = git(repo, "rev-parse", "HEAD").decode().strip()
    archive = io.BytesIO(git(repo, "archive", "--format=zip", "HEAD"))
    with zipfile.ZipFile(archive) as reader:
        for name in reader.namelist():
            path = Path(name)
            if path.is_absolute() or ".." in path.parts:
                raise ValueError("Unsafe archive entry")
            if any(part in {"tmp", "node_modules", ".aws", ".codex", "dist"} for part in path.parts):
                raise ValueError("Non-release content in archive")
            if path.name == ".env" or (path.name.startswith(".env.") and path.name != ".env.example"):
                raise ValueError("Private environment file in archive")
    return base, archive


def main():
    # Historical migrations must be identical to the base Git content under Git's
    # line-ending normalization. Do not patch checksums or migration ledgers.
    for path in sorted((BACKEND / "migrations").glob("*.sql")):
        if path.name[:3] <= "016":
            expected = git(BACKEND, "show", "HEAD:migrations/" + path.name)
            if path.read_bytes().replace(b"\r\n", b"\n") != expected.replace(b"\r\n", b"\n"):
                raise ValueError("Historical migration drift: " + path.name)
    migration = BACKEND / "migrations" / "017_order_channel.sql"
    sql = migration.read_bytes()
    backend_ref, backend_zip = checked_archive(BACKEND)
    frontend_ref, frontend_zip = checked_archive(FRONTEND)
    with zipfile.ZipFile(backend_zip, "a", zipfile.ZIP_DEFLATED) as archive:
        if "migrations/017_order_channel.sql" in archive.namelist():
            raise ValueError("Base already includes 017; review rollback selection")
        archive.writestr("migrations/017_order_channel.sql", sql)
    OUTPUT.mkdir(parents=True, exist_ok=False)
    manifest = {
        "backendBaseCommit": backend_ref,
        "frontendBaseCommit": frontend_ref,
        "migration017Checksum": sha(sql.replace(b"\r\n", b"\n")),
        "migration017RawSha256": sha(sql),
        "backendArchive": "backend-schema017-rollback.zip",
        "frontendArchive": "frontend-rollback.zip",
        "rollbackProcedure": "Restore frontend first if necessary, then the reviewed backend package. Retain schema 017 and its ledger. Never drop channel data, delete linked identities or restore the full database automatically.",
        "limitations": "Previous code has no channel display and inserts Unverified by default. This is an application rollback, not a financial-data recovery. Target ALTER/INDEX/TRIGGER privileges require separately approved verification.",
    }
    for label, archive in [("backend", backend_zip), ("frontend", frontend_zip)]:
        data = archive.getvalue()
        destination = OUTPUT / manifest[label + "Archive"]
        destination.write_bytes(data)
        manifest[label + "ArchiveSha256"] = sha(data)
        # Review copies stay ignored and never include private .env or dependencies.
        with zipfile.ZipFile(io.BytesIO(data)) as reader:
            if reader.testzip() is not None:
                raise ValueError("Corrupt rollback archive")
            reader.extractall(OUTPUT / (label + "-review"))
    (OUTPUT / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print(json.dumps({"directory": str(OUTPUT), **manifest}, indent=2))


if __name__ == "__main__":
    main()
