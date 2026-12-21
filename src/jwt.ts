import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Tiny HS256 JWT helper. Every token type (client registration, auth code,
 * access, refresh) is a signed JWT, so the server needs no database and
 * survives redeploys. Each token carries a `typ` claim so one kind can never
 * be used as another.
 */

export type TokenType = "client" | "code" | "access" | "refresh";

export interface Claims {
  typ: TokenType;
  iat: number;
  exp?: number;
  [key: string]: unknown;
}

const b64 = (data: string | Buffer) => Buffer.from(data).toString("base64url");
const HEADER = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }));

export class Jwt {
  constructor(private readonly secret: string) {
    if (secret.length < 32) throw new Error("JWT_SECRET must be at least 32 characters");
  }

  private sig(input: string): Buffer {
    return createHmac("sha256", this.secret).update(input).digest();
  }

  sign(typ: TokenType, claims: Record<string, unknown>, ttlSeconds?: number): string {
    const now = Math.floor(Date.now() / 1000);
    const payload: Claims = { ...claims, typ, iat: now };
    if (ttlSeconds !== undefined) payload.exp = now + ttlSeconds;
    const body = `${HEADER}.${b64(JSON.stringify(payload))}`;
    return `${body}.${b64(this.sig(body))}`;
  }

  /** Returns the claims if the signature, type and expiry are valid, otherwise null. */
  verify<T extends Claims = Claims>(token: string | null | undefined, typ: TokenType): T | null {
    if (!token) return null;
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== HEADER) return null;
    const expected = this.sig(`${parts[0]}.${parts[1]}`);
    const given = Buffer.from(parts[2]!, "base64url");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    let claims: T;
    try {
      claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    } catch {
      return null;
    }
    if (claims.typ !== typ) return null;
    if (claims.exp !== undefined && claims.exp <= Math.floor(Date.now() / 1000)) return null;
    return claims;
  }
}
