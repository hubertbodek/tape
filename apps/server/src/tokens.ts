// Named bearer tokens, stored hashed in <data>/tokens.json (mode 0600). One owner token sends, deletes and manages
// tokens; read tokens, one per remote device, read recordings and call MCP. A token's secret is shown once, when it is
// minted: the file holds only its SHA-256.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ServerToken, TokenKind } from "../../daemon/src/core/types.ts";

export type { ServerToken, TokenKind };

interface TokenRecord extends ServerToken {
  /** SHA-256 of the secret, hex. */
  hash: string;
  revokedAt?: string;
}

/**
 * `tape-` and 64 hex digits (256 bits). The shape keeps it out of diagnostics: the redaction rules take any run of 32+
 * hex digits, and `Bearer …` and `token=…` whole.
 */
export function newSecret(): string {
  return `tape-${randomBytes(32).toString("hex")}`;
}

const hashOf = (secret: string) => createHash("sha256").update(secret).digest("hex");

/** Writes no more often than this per token just to move its "last used" time. */
const LAST_USED_EVERY_MS = 60_000;

export class TokenStore {
  private records: TokenRecord[] = [];
  private writes: Promise<void> = Promise.resolve();

  readonly file: string;

  private constructor(file: string) {
    this.file = file;
  }

  static async open(file: string): Promise<TokenStore> {
    const store = new TokenStore(file);
    try {
      const parsed = JSON.parse(await readFile(file, "utf8")) as unknown;
      if (Array.isArray(parsed)) store.records = parsed as TokenRecord[];
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`${file} is unreadable: ${(err as Error).message}`);
    }
    return store;
  }

  private save(): Promise<void> {
    const data = `${JSON.stringify(this.records, null, 2)}\n`;
    const run = this.writes.then(async () => {
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      await writeFile(tmp, data, { mode: 0o600 });
      await chmod(tmp, 0o600);
      await rename(tmp, this.file);
    });
    this.writes = run.catch(() => {});
    return run;
  }

  list(): ServerToken[] {
    return this.records.filter((r) => !r.revokedAt).map(view);
  }

  hasOwner(): boolean {
    return this.records.some((r) => !r.revokedAt && r.kind === "owner");
  }

  async mint(name: string, kind: TokenKind): Promise<ServerToken & { secret: string }> {
    const secret = newSecret();
    const record: TokenRecord = {
      id: randomBytes(6).toString("hex"),
      name: name.trim().slice(0, 80) || (kind === "owner" ? "Owner" : "Read"),
      kind,
      createdAt: new Date().toISOString(),
      hash: hashOf(secret),
    };
    this.records.push(record);
    await this.save();
    return { ...view(record), secret };
  }

  /** The live token a secret belongs to; null for an unknown or revoked one. Compares every hash in constant time. */
  check(secret: string): ServerToken | null {
    const presented = Buffer.from(hashOf(secret), "hex");
    let found: TokenRecord | null = null;
    for (const r of this.records) {
      const stored = Buffer.from(r.hash, "hex");
      if (stored.length === presented.length && timingSafeEqual(stored, presented) && !r.revokedAt) found = r;
    }
    if (!found) return null;
    const now = Date.now();
    if (!found.lastUsedAt || now - Date.parse(found.lastUsedAt) > LAST_USED_EVERY_MS) {
      found.lastUsedAt = new Date(now).toISOString();
      void this.save().catch(() => {});
    }
    return view(found);
  }

  /** Revokes a token. The last owner token stays: without it nothing could send or manage tokens again. */
  async revoke(id: string): Promise<"revoked" | "missing" | "last-owner"> {
    const r = this.records.find((t) => t.id === id && !t.revokedAt);
    if (!r) return "missing";
    if (r.kind === "owner" && this.records.filter((t) => t.kind === "owner" && !t.revokedAt).length === 1) return "last-owner";
    r.revokedAt = new Date().toISOString();
    await this.save();
    return "revoked";
  }
}

function view(r: TokenRecord): ServerToken {
  return { id: r.id, name: r.name, kind: r.kind, createdAt: r.createdAt, ...(r.lastUsedAt && { lastUsedAt: r.lastUsedAt }) };
}
