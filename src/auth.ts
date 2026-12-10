import { createHash } from "node:crypto";
import fs from "node:fs";
import yaml from "js-yaml";
import { getSettings } from "./settings.js";

export type AuthStatus = "ok" | "missing" | "invalid" | "revoked";

export interface ApiKeyRecord {
  keyId: string;
  team: string;
  revoked: boolean;
}

export interface AuthResult {
  status: AuthStatus;
  record: ApiKeyRecord | null;
}

export class ApiKeyStore {
  private byHash = new Map<string, ApiKeyRecord>();
  private readonly path: string;

  constructor(path?: string) {
    this.path = path ?? getSettings().skaApiKeysFile;
    this.load();
  }

  private load(): void {
    const raw = yaml.load(fs.readFileSync(this.path, "utf8")) as {
      keys?: Array<{ key_id: string; team: string; revoked?: boolean; sha256: string }>;
    };
    this.byHash.clear();
    for (const row of raw.keys ?? []) {
      this.byHash.set(String(row.sha256).toLowerCase(), {
        keyId: String(row.key_id),
        team: String(row.team),
        revoked: Boolean(row.revoked),
      });
    }
  }

  static hashKey(rawKey: string): string {
    return createHash("sha256").update(rawKey, "utf8").digest("hex");
  }

  authenticate(rawKey: string | null | undefined): AuthResult {
    if (!rawKey?.trim()) {
      return { status: "missing", record: null };
    }
    const digest = ApiKeyStore.hashKey(rawKey.trim());
    const rec = this.byHash.get(digest);
    if (!rec) {
      return { status: "invalid", record: null };
    }
    if (rec.revoked) {
      return { status: "revoked", record: rec };
    }
    return { status: "ok", record: rec };
  }
}

export function extractBearerToken(
  authorization: string | null | undefined,
  xApiKey: string | null | undefined,
): string | null {
  if (xApiKey?.trim()) return xApiKey.trim();
  if (!authorization) return null;
  const parts = authorization.split(/\s+/);
  if (parts.length === 2 && parts[0]!.toLowerCase() === "bearer") {
    return parts[1]!.trim();
  }
  return null;
}