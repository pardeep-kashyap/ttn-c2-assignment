from __future__ import annotations

import hashlib
from dataclasses import dataclass
from enum import Enum
from pathlib import Path

import yaml

from ska.settings import get_settings


@dataclass(frozen=True)
class ApiKeyRecord:
    key_id: str
    team: str
    revoked: bool


class AuthStatus(str, Enum):
    OK = "ok"
    MISSING = "missing"
    INVALID = "invalid"
    REVOKED = "revoked"


@dataclass(frozen=True)
class AuthResult:
    status: AuthStatus
    record: ApiKeyRecord | None = None


class ApiKeyStore:
    def __init__(self, path: Path | None = None) -> None:
        self.path = path or get_settings().ska_api_keys_file
        self._by_hash: dict[str, ApiKeyRecord] = {}
        self._load()

    def _load(self) -> None:
        raw = yaml.safe_load(self.path.read_text(encoding="utf-8"))
        self._by_hash = {}
        for row in raw.get("keys", []):
            rec = ApiKeyRecord(
                key_id=str(row["key_id"]),
                team=str(row["team"]),
                revoked=bool(row.get("revoked", False)),
            )
            self._by_hash[str(row["sha256"]).lower()] = rec

    @staticmethod
    def hash_key(raw_key: str) -> str:
        return hashlib.sha256(raw_key.encode("utf-8")).hexdigest()

    def authenticate(self, raw_key: str | None) -> AuthResult:
        if not raw_key or not raw_key.strip():
            return AuthResult(status=AuthStatus.MISSING)
        digest = self.hash_key(raw_key.strip())
        rec = self._by_hash.get(digest)
        if rec is None:
            return AuthResult(status=AuthStatus.INVALID)
        if rec.revoked:
            return AuthResult(status=AuthStatus.REVOKED, record=rec)
        return AuthResult(status=AuthStatus.OK, record=rec)


def extract_bearer_token(authorization: str | None, x_api_key: str | None) -> str | None:
    if x_api_key:
        return x_api_key.strip()
    if not authorization:
        return None
    parts = authorization.split()
    if len(parts) == 2 and parts[0].lower() == "bearer":
        return parts[1].strip()
    return None