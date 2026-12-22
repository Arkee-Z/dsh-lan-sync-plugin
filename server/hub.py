#!/usr/bin/env python3
"""DSH LAN Sync SSH hub helper.

Installed by the DSH LAN Sync plugin at ``~/.dsh-lan-sync-hub.py`` and invoked
over SSH. Python 3 standard library only. See DESIGN.md for the wire contract.

Commands:
    state
    upload    (tar stream on stdin: manifest.json + objects/<kind>/<sha256>)
    fetch     (JSON request on stdin: {"objects":["sessions/<sha>", ...]})
    cleanup   [--apply]

Object kinds are ``sessions``, ``files`` and (since 1.1.0) ``attachments``.
Manifests may optionally carry ``attachments: {sha: {size}}`` and the catalog
optional ``attachments: {sha: {size, addedAt}}``; older manifests/catalogs
without those sections remain valid. Attachments are retained conservatively:
upload never removes them and cleanup never suggests or deletes them.

The channel directory is ``<root>/channels/<channel>/``. Mutations are
serialized with an exclusive ``flock`` on ``<channel>/.lock``; reads take a
shared lock so a reader never observes a half-applied mutation.
"""

from __future__ import annotations

import argparse
import datetime
import fcntl
import hashlib
import json
import os
import re
import shutil
import stat
import sys
import tarfile
import tempfile

HELPER_VERSION = "1.1.0"

HUB_SCHEMA = "dsh-lan-sync/hub@1"
CLIENT_SCHEMA = "dsh-lan-sync/client@1"
STATE_SCHEMA = "dsh-lan-sync/state@1"

DEFAULT_ROOT = "~/.dsh-lan-sync-hub"

CHANNEL_RE = re.compile(r"[A-Za-z0-9._-]{1,64}")
SHA_RE = re.compile(r"[0-9a-f]{64}")
CLIENT_ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
OBJECT_KINDS = ("sessions", "files", "attachments")
OBJECT_MEMBER_RE = re.compile(r"objects/(sessions|files|attachments)/([0-9a-f]{64})")
FETCH_REF_RE = re.compile(r"(sessions|files|attachments)/([0-9a-f]{64})")

ALLOWED_TAR_DIRS = frozenset({"objects", "objects/sessions", "objects/files", "objects/attachments"})

MAX_MANIFEST_BYTES = 64 * 1024 * 1024
MAX_REQUEST_BYTES = 8 * 1024 * 1024
MAX_SESSION_KEY_LENGTH = 512
MAX_FILE_KEY_LENGTH = 4096
MAX_SAFE_INTEGER = 2**53 - 1
CHUNK_SIZE = 1024 * 1024


class HubError(Exception):
    """A validation or operation error that is safe to show on stderr."""


def iso_now() -> str:
    """UTC timestamp, millisecond precision, lexicographically sortable."""
    now = datetime.datetime.now(datetime.timezone.utc)
    return now.strftime("%Y-%m-%dT%H:%M:%S.") + f"{now.microsecond // 1000:03d}Z"


# ---------------------------------------------------------------------------
# stdio helpers (binary, explicit UTF-8 so titles survive a C locale)
# ---------------------------------------------------------------------------


def write_stdout_json(value) -> None:
    data = (json.dumps(value, ensure_ascii=False) + "\n").encode("utf-8")
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()


def write_stderr(message: str) -> None:
    try:
        sys.stderr.buffer.write((message.rstrip("\n") + "\n").encode("utf-8", "backslashreplace"))
        sys.stderr.buffer.flush()
    except Exception:
        pass


def read_limited(stream, limit: int, label: str) -> bytes:
    chunks = []
    total = 0
    while True:
        chunk = stream.read(CHUNK_SIZE)
        if not chunk:
            break
        total += len(chunk)
        if total > limit:
            raise HubError(f"{label} is too large (max {limit} bytes)")
        chunks.append(chunk)
    return b"".join(chunks)


def read_stdin_json(stream, limit: int, label: str):
    raw = read_limited(stream, limit, label)
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise HubError(f"{label} is not valid JSON: {exc}") from exc


# ---------------------------------------------------------------------------
# validation
# ---------------------------------------------------------------------------


def has_control_chars(value: str) -> bool:
    return any(ord(ch) < 32 or ord(ch) == 127 for ch in value)


def validate_channel(channel) -> str:
    if not isinstance(channel, str) or not CHANNEL_RE.fullmatch(channel) or channel in (".", ".."):
        raise HubError("invalid channel: expected 1-64 characters from A-Z a-z 0-9 . _ -")
    return channel


def normalize_root(root) -> str:
    if not isinstance(root, str) or root == "":
        raise HubError("--root must not be empty")
    if has_control_chars(root):
        raise HubError("--root must not contain control characters")
    normalized = os.path.abspath(os.path.expanduser(root))
    if normalized == os.path.sep:
        raise HubError("--root must not be the filesystem root")
    return normalized


def validate_key(key, label: str, max_length: int) -> str:
    if not isinstance(key, str) or key == "":
        raise HubError(f"{label} must be a non-empty string")
    if len(key) > max_length:
        raise HubError(f"{label} is too long (max {max_length} characters)")
    if has_control_chars(key):
        raise HubError(f"{label} must not contain control characters")
    return key


def validate_size(value, label: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0 or value > MAX_SAFE_INTEGER:
        raise HubError(f"{label} size must be a non-negative integer")
    return value


def validate_record(entry, label: str, kind: str) -> None:
    if not isinstance(entry, dict):
        raise HubError(f"{label} entry must be an object")
    sha = entry.get("sha256")
    if not isinstance(sha, str) or not SHA_RE.fullmatch(sha):
        raise HubError(f"{label} has an invalid sha256 (expected 64 lowercase hex characters)")
    validate_size(entry.get("size"), label)
    if kind == "sessions" and "title" in entry and not isinstance(entry["title"], str):
        raise HubError(f"{label} title must be a string")


def validate_manifest(manifest, channel: str, where: str = "manifest") -> dict:
    if not isinstance(manifest, dict):
        raise HubError(f"{where} must be a JSON object")
    if manifest.get("schema") != CLIENT_SCHEMA:
        raise HubError(f"{where} has unsupported schema {manifest.get('schema')!r} (expected {CLIENT_SCHEMA!r})")
    client_id = manifest.get("clientId")
    if not isinstance(client_id, str) or not CLIENT_ID_RE.fullmatch(client_id):
        raise HubError(f"{where} has an invalid clientId")
    if manifest.get("channel") != channel:
        raise HubError(f"{where} channel {manifest.get('channel')!r} does not match requested channel {channel!r}")
    for field in ("name", "platform", "workspaceTitle", "updatedAt"):
        if field in manifest and not isinstance(manifest[field], str):
            raise HubError(f"{where} field {field} must be a string")
    sessions = manifest.get("sessions")
    files = manifest.get("files")
    if not isinstance(sessions, dict):
        raise HubError(f"{where} sessions must be an object")
    if not isinstance(files, dict):
        raise HubError(f"{where} files must be an object")
    for session_id, entry in sessions.items():
        validate_key(session_id, "session id", MAX_SESSION_KEY_LENGTH)
        validate_record(entry, f"session {session_id!r}", "sessions")
    for file_path, entry in files.items():
        validate_key(file_path, "file path", MAX_FILE_KEY_LENGTH)
        validate_record(entry, f"file {file_path!r}", "files")
    # Attachments are an optional, additive manifest section. Older clients
    # omit it entirely; such manifests stay valid and are stored as sent.
    if "attachments" in manifest:
        attachments = manifest["attachments"]
        if not isinstance(attachments, dict):
            raise HubError(f"{where} attachments must be an object")
        for sha, entry in attachments.items():
            if not isinstance(sha, str) or not SHA_RE.fullmatch(sha):
                raise HubError(f"{where} attachment key {sha!r} is not a valid sha256")
            if not isinstance(entry, dict):
                raise HubError(f"{where} attachment {sha} entry must be an object")
            validate_size(entry.get("size"), f"{where} attachment {sha}")
    return manifest


def validate_catalog(catalog) -> dict:
    if not isinstance(catalog, dict):
        raise HubError("catalog.json is not a JSON object")
    if catalog.get("schema") != HUB_SCHEMA:
        raise HubError(f"catalog.json has unsupported schema {catalog.get('schema')!r} (expected {HUB_SCHEMA!r})")
    for kind in ("sessions", "files"):
        table = catalog.get(kind)
        if not isinstance(table, dict):
            raise HubError(f"catalog.json {kind} must be an object")
        for key, versions in table.items():
            if not isinstance(key, str) or key == "":
                raise HubError(f"catalog.json {kind} contains an invalid key")
            if not isinstance(versions, dict):
                raise HubError(f"catalog.json {kind} entry {key!r} must be an object")
            for sha, meta in versions.items():
                if not isinstance(sha, str) or not SHA_RE.fullmatch(sha):
                    raise HubError(f"catalog.json {kind} entry {key!r} has an invalid sha256")
                if not isinstance(meta, dict):
                    raise HubError(f"catalog.json {kind}/{key!r} version {sha} must be an object")
                validate_size(meta.get("size"), f"catalog {kind} entry {key!r}")
                if not isinstance(meta.get("addedAt"), str):
                    raise HubError(f"catalog {kind} entry {key!r} version {sha} has an invalid addedAt")
                if "title" in meta and not isinstance(meta["title"], str):
                    raise HubError(f"catalog {kind} entry {key!r} version {sha} has an invalid title")
    # Optional attachment section; catalogs written before helper 1.1.0 lack it.
    if "attachments" in catalog:
        attachments = catalog["attachments"]
        if not isinstance(attachments, dict):
            raise HubError("catalog.json attachments must be an object")
        for sha, meta in attachments.items():
            if not isinstance(sha, str) or not SHA_RE.fullmatch(sha):
                raise HubError(f"catalog.json attachments contains an invalid sha256 {sha!r}")
            if not isinstance(meta, dict):
                raise HubError(f"catalog.json attachment {sha} must be an object")
            validate_size(meta.get("size"), f"catalog attachment {sha}")
            if not isinstance(meta.get("addedAt"), str):
                raise HubError(f"catalog attachment {sha} has an invalid addedAt")
    return catalog


def empty_catalog() -> dict:
    return {"schema": HUB_SCHEMA, "sessions": {}, "files": {}, "attachments": {}}


def record_label(kind: str, record) -> str:
    if kind == "sessions":
        return f"session {record!r}"
    if kind == "files":
        return f"file {record!r}"
    return f"attachment {record!r}"


# ---------------------------------------------------------------------------
# channel layout, locking, atomic IO
# ---------------------------------------------------------------------------


class Layout:
    def __init__(self, root: str, channel: str):
        self.root = root
        self.channel = channel
        self.channels_dir = os.path.join(root, "channels")
        self.dir = os.path.join(self.channels_dir, channel)
        self.catalog_path = os.path.join(self.dir, "catalog.json")
        self.clients_dir = os.path.join(self.dir, "clients")
        self.objects_dir = os.path.join(self.dir, "objects")
        self.sessions_dir = os.path.join(self.objects_dir, "sessions")
        self.files_dir = os.path.join(self.objects_dir, "files")
        self.attachments_dir = os.path.join(self.objects_dir, "attachments")
        self.lock_path = os.path.join(self.dir, ".lock")

    def ensure(self) -> None:
        for path in (
            self.root,
            self.channels_dir,
            self.dir,
            self.clients_dir,
            self.objects_dir,
            self.sessions_dir,
            self.files_dir,
            self.attachments_dir,
        ):
            ensure_dir(path)


def ensure_dir(path: str, mode: int = 0o700) -> None:
    if os.path.isdir(path):
        return
    try:
        os.makedirs(path, mode=mode, exist_ok=True)
        os.chmod(path, mode)
    except OSError as exc:
        raise HubError(f"cannot create directory {path!r}: {exc}") from exc


def locked(layout: Layout, exclusive: bool):
    """Context manager taking the channel flock (shared for reads, exclusive for writes)."""

    class _Lock:
        def __enter__(self):
            layout.ensure()
            try:
                self.fd = os.open(layout.lock_path, os.O_RDWR | os.O_CREAT, 0o600)
            except OSError as exc:
                raise HubError(f"cannot open channel lock: {exc}") from exc
            try:
                fcntl.flock(self.fd, fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH)
            except OSError as exc:
                os.close(self.fd)
                raise HubError(f"cannot lock channel {layout.channel!r}: {exc}") from exc
            return self

        def __exit__(self, exc_type, exc, tb):
            try:
                fcntl.flock(self.fd, fcntl.LOCK_UN)
            except OSError:
                pass
            os.close(self.fd)
            return False

    return _Lock()


def atomic_write(path: str, data: bytes, mode: int = 0o600) -> None:
    directory = os.path.dirname(path) or "."
    try:
        fd, tmp = tempfile.mkstemp(prefix=".tmp-", dir=directory)
    except OSError as exc:
        raise HubError(f"cannot create temporary file for {os.path.basename(path)}: {exc}") from exc
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    except OSError as exc:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise HubError(f"cannot write {os.path.basename(path)}: {exc}") from exc
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def atomic_write_json(path: str, value) -> None:
    atomic_write(path, (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))


def read_json_file(path: str, label: str):
    try:
        with open(path, "rb") as handle:
            raw = handle.read()
    except FileNotFoundError:
        return None
    except OSError as exc:
        raise HubError(f"cannot read {label}: {exc}") from exc
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise HubError(f"{label} is not valid JSON: {exc}") from exc


def load_catalog(layout: Layout) -> dict:
    data = read_json_file(layout.catalog_path, "catalog.json")
    if data is None:
        return empty_catalog()
    validated = validate_catalog(data)
    # Catalogs written by helper <= 1.0.0 have no attachments section.
    validated.setdefault("attachments", {})
    return validated


def load_clients(layout: Layout, channel: str) -> dict:
    clients = {}
    try:
        names = sorted(os.listdir(layout.clients_dir))
    except FileNotFoundError:
        return clients
    except OSError as exc:
        raise HubError(f"cannot list clients directory: {exc}") from exc
    for filename in names:
        if filename.startswith(".") or not filename.endswith(".json"):
            continue
        data = read_json_file(os.path.join(layout.clients_dir, filename), f"clients/{filename}")
        if data is None:
            continue
        try:
            validate_manifest(data, channel, where=f"clients/{filename}")
        except HubError as exc:
            raise HubError(f"stored client manifest is invalid: {exc}") from exc
        if filename != f"{data['clientId']}.json":
            raise HubError(
                f"client manifest filename {filename!r} does not match clientId {data['clientId']!r}"
            )
        clients[data["clientId"]] = data
    return clients


def object_dir(layout: Layout, kind: str) -> str:
    if kind == "sessions":
        return layout.sessions_dir
    if kind == "files":
        return layout.files_dir
    if kind == "attachments":
        return layout.attachments_dir
    raise HubError(f"invalid object kind: {kind!r}")


def object_path(layout: Layout, kind: str, sha: str) -> str:
    if not SHA_RE.fullmatch(sha):
        raise HubError(f"invalid object hash: {sha!r}")
    return os.path.join(object_dir(layout, kind), sha)


def stat_regular(path: str, label: str):
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        return None
    except OSError as exc:
        raise HubError(f"cannot stat {label}: {exc}") from exc
    if not stat.S_ISREG(info.st_mode):
        raise HubError(f"{label} is not a regular file")
    return info


# ---------------------------------------------------------------------------
# state, suggestions, stats
# ---------------------------------------------------------------------------


def build_suggestions(catalog: dict, clients: dict) -> dict:
    ready = len(clients) >= 2
    suggestions = {"ready": ready, "sessions": [], "files": []}
    if not ready:
        return suggestions

    held_sessions = set()
    held_files = set()
    for manifest in clients.values():
        held_sessions.update(manifest.get("sessions", {}).keys())
        held_files.update(manifest.get("files", {}).keys())

    def ordered_versions(versions: dict):
        return sorted(versions.items(), key=lambda item: (str(item[1].get("addedAt", "")), item[0]))

    for session_id in sorted(catalog["sessions"].keys()):
        if session_id in held_sessions:
            continue
        versions = catalog["sessions"][session_id]
        if not versions:
            continue
        ordered = ordered_versions(versions)
        version_list = [
            {"sha256": sha, "size": meta["size"], "addedAt": meta["addedAt"]} for sha, meta in ordered
        ]
        title = None
        for _, meta in reversed(ordered):
            candidate = meta.get("title")
            if isinstance(candidate, str) and candidate:
                title = candidate
                break
        entry = {"id": session_id}
        if title is not None:
            entry["title"] = title
        entry["size"] = ordered[-1][1]["size"]
        entry["versions"] = version_list
        entry["clients"] = []
        suggestions["sessions"].append(entry)

    for file_path in sorted(catalog["files"].keys()):
        if file_path in held_files:
            continue
        versions = catalog["files"][file_path]
        if not versions:
            continue
        ordered = ordered_versions(versions)
        version_list = [
            {"sha256": sha, "size": meta["size"], "addedAt": meta["addedAt"]} for sha, meta in ordered
        ]
        suggestions["files"].append(
            {
                "path": file_path,
                "size": ordered[-1][1]["size"],
                "versions": version_list,
                "clients": [],
            }
        )
    return suggestions


def build_stats(catalog: dict, clients: dict) -> dict:
    unique = {}
    for kind in ("sessions", "files"):
        for versions in catalog[kind].values():
            for sha, meta in versions.items():
                unique.setdefault((kind, sha), meta["size"])
    attachments = catalog.get("attachments", {})
    for sha, meta in attachments.items():
        unique.setdefault(("attachments", sha), meta["size"])
    total_bytes = sum(unique.values())
    return {
        "clients": len(clients),
        "sessions": len(catalog["sessions"]),
        "files": len(catalog["files"]),
        "attachments": len(attachments),
        "sessionVersions": sum(len(versions) for versions in catalog["sessions"].values()),
        "fileVersions": sum(len(versions) for versions in catalog["files"].values()),
        "objects": len(unique),
        "bytes": total_bytes,
        "sessionBytes": sum(size for (kind, _), size in unique.items() if kind == "sessions"),
        "fileBytes": sum(size for (kind, _), size in unique.items() if kind == "files"),
        "attachmentBytes": sum(size for (kind, _), size in unique.items() if kind == "attachments"),
    }


def build_state(layout: Layout, channel: str) -> dict:
    catalog = load_catalog(layout)
    clients = load_clients(layout, channel)
    return {
        "schema": STATE_SCHEMA,
        "helperVersion": HELPER_VERSION,
        "channel": channel,
        "serverTime": iso_now(),
        "clients": clients,
        "catalog": catalog,
        "suggestions": build_suggestions(catalog, clients),
        "stats": build_stats(catalog, clients),
    }


# ---------------------------------------------------------------------------
# upload
# ---------------------------------------------------------------------------


def read_member_bytes(archive, member, limit: int, label: str) -> bytes:
    source = archive.extractfile(member)
    if source is None:
        raise HubError(f"cannot read tar member {label}")
    chunks = []
    total = 0
    try:
        while True:
            chunk = source.read(CHUNK_SIZE)
            if not chunk:
                break
            total += len(chunk)
            if total > limit:
                raise HubError(f"{label} is too large (max {limit} bytes)")
            chunks.append(chunk)
    except (tarfile.TarError, EOFError, OSError) as exc:
        raise HubError(f"cannot read tar member {label}: {exc}") from exc
    if total != member.size:
        raise HubError(f"tar member {label} is truncated")
    return b"".join(chunks)


def stage_upload(layout: Layout, stream):
    """Read and validate the upload tar into a staging directory.

    Returns (staging_dir, manifest_bytes, objects) where objects maps
    (kind, sha) -> {"path", "size", "sha256"}. Nothing in the channel's state
    is touched. The caller owns removing staging_dir.
    """
    layout.ensure()
    try:
        staging = tempfile.mkdtemp(prefix=".incoming-", dir=layout.dir)
    except OSError as exc:
        raise HubError(f"cannot create upload staging directory: {exc}") from exc

    manifest_bytes = None
    objects = {}
    seen = set()
    try:
        try:
            archive = tarfile.open(fileobj=stream, mode="r|*")
        except (tarfile.TarError, OSError) as exc:
            raise HubError(f"invalid upload tar stream: {exc}") from exc
        try:
            with archive:
                for member in archive:
                    name = member.name
                    if not isinstance(name, str) or "\x00" in name:
                        raise HubError("upload tar contains an invalid member name")
                    if "\\" in name:
                        raise HubError(f"unsafe tar member name: {name!r}")
                    if name.startswith("/"):
                        raise HubError(f"unsafe tar member name (absolute path): {name!r}")
                    if member.isdir():
                        if name.rstrip("/") not in ALLOWED_TAR_DIRS:
                            raise HubError(f"unsafe tar directory entry: {name!r}")
                        continue
                    if member.issym() or member.islnk():
                        raise HubError(f"unsafe tar member (link): {name!r}")
                    if not member.isreg():
                        raise HubError(f"unsafe tar member type: {name!r}")
                    parts = name.split("/")
                    if any(part in ("", ".", "..") for part in parts):
                        raise HubError(f"unsafe tar member name: {name!r}")
                    if name == "manifest.json":
                        if name in seen:
                            raise HubError("upload tar contains duplicate manifest.json")
                        seen.add(name)
                        if member.size < 0 or member.size > MAX_MANIFEST_BYTES:
                            raise HubError(f"manifest.json is too large (max {MAX_MANIFEST_BYTES} bytes)")
                        manifest_bytes = read_member_bytes(archive, member, MAX_MANIFEST_BYTES, "manifest.json")
                        continue
                    match = OBJECT_MEMBER_RE.fullmatch(name)
                    if match is None:
                        raise HubError(f"unsafe tar member name: {name!r}")
                    if name in seen:
                        raise HubError(f"upload tar contains duplicate object: {name}")
                    seen.add(name)
                    if member.size < 0:
                        raise HubError(f"upload tar member has an invalid size: {name}")
                    kind, sha = match.group(1), match.group(2)
                    try:
                        os.makedirs(os.path.join(staging, kind), mode=0o700, exist_ok=True)
                    except OSError as exc:
                        raise HubError(f"cannot prepare upload staging: {exc}") from exc
                    dest_path = os.path.join(staging, kind, sha)
                    source = archive.extractfile(member)
                    if source is None:
                        raise HubError(f"cannot read upload tar member: {name}")
                    digest = hashlib.sha256()
                    size = 0
                    try:
                        with open(dest_path, "wb") as sink:
                            while True:
                                chunk = source.read(CHUNK_SIZE)
                                if not chunk:
                                    break
                                size += len(chunk)
                                digest.update(chunk)
                                sink.write(chunk)
                    except OSError as exc:
                        raise HubError(f"cannot stage uploaded object {name}: {exc}") from exc
                    if size != member.size:
                        raise HubError(f"upload tar member {name} is truncated")
                    objects[(kind, sha)] = {"path": dest_path, "size": size, "sha256": digest.hexdigest()}
        except (tarfile.TarError, EOFError, OSError) as exc:
            raise HubError(f"invalid upload tar stream: {exc}") from exc
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise

    if manifest_bytes is None:
        shutil.rmtree(staging, ignore_errors=True)
        raise HubError("upload tar is missing manifest.json")
    return staging, manifest_bytes, objects


def manifest_objects(manifest: dict) -> dict:
    """Map (kind, sha) -> {size, record} for every manifest record."""
    required = {}
    for kind in ("sessions", "files"):
        for record, entry in manifest[kind].items():
            sha = entry["sha256"]
            size = entry["size"]
            slot = required.get((kind, sha))
            if slot is None:
                required[(kind, sha)] = {"size": size, "record": record}
            elif slot["size"] != size:
                raise HubError(f"manifest records for {kind}/{sha} disagree on size")
    # Attachments are keyed by their content hash; the manifest value is
    # {"size": n}. An older manifest without the section needs no objects.
    for sha, entry in (manifest.get("attachments") or {}).items():
        slot = required.get(("attachments", sha))
        if slot is None:
            required[("attachments", sha)] = {"size": entry["size"], "record": sha}
        elif slot["size"] != entry["size"]:
            raise HubError(f"manifest records for attachments/{sha} disagree on size")
    return required


def verify_staged_objects(required: dict, staged: dict) -> None:
    for (kind, sha), info in staged.items():
        if (kind, sha) not in required:
            raise HubError(f"upload contains object {kind}/{sha} that is not referenced by the manifest")
        req = required[(kind, sha)]
        label = record_label(kind, req["record"])
        if info["sha256"] != sha:
            raise HubError(
                f"object {kind}/{sha} failed sha256 verification (content hash is {info['sha256']})"
            )
        if info["size"] != req["size"]:
            raise HubError(f"object {kind}/{sha} has size {info['size']} but the manifest for {label} says {req['size']}")


def verify_store_objects(layout: Layout, required: dict, staged: dict) -> None:
    """Every manifest record not supplied in the tar must already exist in the store."""
    for (kind, sha), req in required.items():
        if (kind, sha) in staged:
            continue
        label = record_label(kind, req["record"])
        info = stat_regular(object_path(layout, kind, sha), f"stored object {kind}/{sha}")
        if info is None:
            raise HubError(f"missing object {kind}/{sha} for {label} (not in upload tar or store)")
        if info.st_size != req["size"]:
            raise HubError(
                f"stored object {kind}/{sha} has size {info.st_size} but the manifest for {label} says {req['size']}"
            )


def commit_objects(layout: Layout, staged: dict) -> None:
    for (kind, sha), info in staged.items():
        dest = object_path(layout, kind, sha)
        try:
            os.chmod(info["path"], 0o600)
            os.replace(info["path"], dest)
        except OSError as exc:
            raise HubError(f"cannot store object {kind}/{sha}: {exc}") from exc


def add_manifest_to_catalog(catalog: dict, manifest: dict) -> dict:
    """Add missing catalog versions; never remove an existing version."""
    now = iso_now()
    for kind in ("sessions", "files"):
        target = catalog[kind]
        for record, entry in manifest[kind].items():
            versions = target.setdefault(record, {})
            sha = entry["sha256"]
            meta = versions.get(sha)
            title = entry.get("title") if kind == "sessions" else None
            if meta is None:
                meta = {"size": entry["size"], "addedAt": now}
                if isinstance(title, str) and title:
                    meta["title"] = title
                versions[sha] = meta
            elif kind == "sessions" and isinstance(title, str) and title and not meta.get("title"):
                meta["title"] = title
    # Attachment records are content-addressed: sha -> {size, addedAt}. They
    # are additive only and never removed by upload (or by cleanup).
    attachments = catalog.setdefault("attachments", {})
    for sha, entry in (manifest.get("attachments") or {}).items():
        if sha not in attachments:
            attachments[sha] = {"size": entry["size"], "addedAt": now}
    return catalog


def parse_manifest_bytes(raw: bytes) -> dict:
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise HubError(f"manifest.json is not valid JSON: {exc}") from exc


def cmd_upload(layout: Layout, channel: str, stream) -> None:
    staging = None
    try:
        staging, manifest_bytes, staged = stage_upload(layout, stream)
        manifest = validate_manifest(parse_manifest_bytes(manifest_bytes), channel)
        required = manifest_objects(manifest)
        verify_staged_objects(required, staged)
        with locked(layout, exclusive=True):
            catalog = load_catalog(layout)
            verify_store_objects(layout, required, staged)
            updated = add_manifest_to_catalog(catalog, manifest)
            commit_objects(layout, staged)
            # Catalog first, then the client manifest: a committed manifest
            # never references an object/version that is absent from catalog.
            atomic_write_json(layout.catalog_path, updated)
            atomic_write_json(os.path.join(layout.clients_dir, f"{manifest['clientId']}.json"), manifest)
            state = build_state(layout, channel)
        write_stdout_json(state)
    finally:
        if staging is not None:
            shutil.rmtree(staging, ignore_errors=True)


# ---------------------------------------------------------------------------
# fetch
# ---------------------------------------------------------------------------


def write_fetch_tar(infos) -> None:
    try:
        archive = tarfile.open(fileobj=sys.stdout.buffer, mode="w|")
    except (tarfile.TarError, OSError) as exc:
        raise HubError(f"cannot write fetch tar: {exc}") from exc
    with archive:
        for ref, path, size in infos:
            info = tarfile.TarInfo(name=ref)
            info.size = size
            info.mode = 0o600
            info.uid = 0
            info.gid = 0
            info.uname = ""
            info.gname = ""
            info.mtime = 0
            try:
                with open(path, "rb") as handle:
                    archive.addfile(info, handle)
            except OSError as exc:
                raise HubError(f"cannot read object {ref}: {exc}") from exc


def cmd_fetch(layout: Layout, stdin) -> None:
    request = read_stdin_json(stdin, MAX_REQUEST_BYTES, "fetch request")
    if not isinstance(request, dict):
        raise HubError("fetch request must be a JSON object")
    raw_refs = request.get("objects")
    if not isinstance(raw_refs, list):
        raise HubError("fetch request objects must be a list")
    refs = []
    seen = set()
    for item in raw_refs:
        if not isinstance(item, str) or not FETCH_REF_RE.fullmatch(item):
            raise HubError(f"invalid fetch ref: {item!r}")
        if item not in seen:
            seen.add(item)
            refs.append(item)
    with locked(layout, exclusive=False):
        # Validate every requested object before writing any tar bytes.
        infos = []
        for ref in refs:
            kind, sha = ref.split("/", 1)
            path = object_path(layout, kind, sha)
            info = stat_regular(path, f"object {ref}")
            if info is None:
                raise HubError(f"object not found: {ref}")
            infos.append((ref, path, info.st_size))
        write_fetch_tar(infos)


# ---------------------------------------------------------------------------
# cleanup
# ---------------------------------------------------------------------------


def cmd_cleanup(layout: Layout, channel: str, apply: bool) -> None:
    if not apply:
        with locked(layout, exclusive=False):
            state = build_state(layout, channel)
        write_stdout_json({"ok": True, "suggestions": state["suggestions"]})
        return

    with locked(layout, exclusive=True):
        catalog = load_catalog(layout)
        clients = load_clients(layout, channel)
        suggestions = build_suggestions(catalog, clients)
        if not suggestions["ready"]:
            raise HubError(f"cleanup requires at least 2 registered clients (currently {len(clients)})")

        cleanup = {"sessions": [], "files": [], "objects": 0, "bytes": 0}

        # Defensive rechecks: never remove a record any stored client manifest
        # still contains (suggestions were computed from these same snapshots
        # under the exclusive lock, so this can only be a no-op).
        for entry in suggestions["sessions"]:
            session_id = entry["id"]
            if any(session_id in manifest["sessions"] for manifest in clients.values()):
                continue
            if session_id in catalog["sessions"]:
                del catalog["sessions"][session_id]
                cleanup["sessions"].append(session_id)
        for entry in suggestions["files"]:
            file_path = entry["path"]
            if any(file_path in manifest["files"] for manifest in clients.values()):
                continue
            if file_path in catalog["files"]:
                del catalog["files"][file_path]
                cleanup["files"].append(file_path)

        # Write the reduced catalog before deleting any object: a crash between
        # the two can only leave unreferenced objects, never a catalog entry
        # pointing at a deleted object.
        atomic_write_json(layout.catalog_path, catalog)

        referenced = set()
        for kind in ("sessions", "files"):
            for versions in catalog[kind].values():
                for sha in versions:
                    referenced.add((kind, sha))
            # Be conservative even if a manifest somehow references an object
            # missing from the catalog: never delete an object a manifest names.
            for manifest in clients.values():
                for entry in manifest[kind].values():
                    referenced.add((kind, entry["sha256"]))

        # Attachment catalog entries and objects are retained conservatively:
        # they are never suggested and this loop only walks sessions/files, so
        # objects/attachments/* is never deleted even when unreferenced.
        for kind in ("sessions", "files"):
            directory = object_dir(layout, kind)
            try:
                names = os.listdir(directory)
            except FileNotFoundError:
                continue
            except OSError as exc:
                raise HubError(f"cannot list objects/{kind}: {exc}") from exc
            for name in names:
                if not SHA_RE.fullmatch(name) or (kind, name) in referenced:
                    continue
                path = os.path.join(directory, name)
                try:
                    info = os.lstat(path)
                except FileNotFoundError:
                    continue
                except OSError as exc:
                    raise HubError(f"cannot stat object {kind}/{name}: {exc}") from exc
                if not stat.S_ISREG(info.st_mode):
                    continue
                try:
                    os.unlink(path)
                except OSError as exc:
                    raise HubError(f"cannot delete object {kind}/{name}: {exc}") from exc
                cleanup["objects"] += 1
                cleanup["bytes"] += info.st_size

        state = build_state(layout, channel)
        write_stdout_json({"ok": True, "cleanup": cleanup, "state": state})


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def cmd_state(layout: Layout, channel: str) -> None:
    with locked(layout, exclusive=False):
        state = build_state(layout, channel)
    write_stdout_json(state)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="dsh-lan-sync-hub",
        description="DSH LAN Sync SSH hub helper (channel backup store).",
        allow_abbrev=False,
    )
    parser.add_argument("--root", default=DEFAULT_ROOT, help="server root (default: ~/.dsh-lan-sync-hub)")
    parser.add_argument("--channel", default=None, help="channel name (1-64 chars A-Z a-z 0-9 . _ -)")
    parser.add_argument("--version", action="store_true", help="print the helper version and exit")
    parser.add_argument("--apply", action="store_true", help="cleanup: actually apply the suggestions")
    parser.add_argument("command", nargs="?", choices=("state", "upload", "fetch", "cleanup"), help="operation")
    return parser


def run(argv=None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.version:
        sys.stdout.buffer.write((HELPER_VERSION + "\n").encode("ascii"))
        sys.stdout.buffer.flush()
        return 0
    if args.command is None:
        parser.error("a command is required: state, upload, fetch, or cleanup")
    if args.channel is None:
        parser.error("--channel is required")
    if args.apply and args.command != "cleanup":
        parser.error("--apply is only valid with cleanup")

    root = normalize_root(args.root)
    channel = validate_channel(args.channel)
    layout = Layout(root, channel)

    if args.command == "state":
        cmd_state(layout, channel)
    elif args.command == "upload":
        cmd_upload(layout, channel, sys.stdin.buffer)
    elif args.command == "fetch":
        cmd_fetch(layout, sys.stdin.buffer)
    elif args.command == "cleanup":
        cmd_cleanup(layout, channel, args.apply)
    return 0


def main(argv=None) -> int:
    os.umask(0o077)
    try:
        return run(argv)
    except HubError as exc:
        write_stderr(f"error: {exc}")
        return 2
    except BrokenPipeError:
        return 1
    except KeyboardInterrupt:
        write_stderr("error: interrupted")
        return 130
    except Exception as exc:  # pragma: no cover - defensive top-level guard
        write_stderr(f"error: unexpected helper failure: {type(exc).__name__}: {exc}")
        if os.environ.get("DSH_HUB_DEBUG"):
            import traceback

            traceback.print_exc(file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
