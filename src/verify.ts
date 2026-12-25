import { JUSTONECX_PUBLIC_KEYS } from "./keys";

/** A request older or newer than this is refused. */
export const WINDOW_SECONDS = 60;

export type Refusal = "unsigned" | "unknown_key" | "stale" | "bad_signature" | "wrong_workspace";

export interface Verified {
  workspaceId: string;
  nonce: string;
}

const encoder = new TextEncoder();

function fromBase64Url(value: string): Uint8Array {
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

const hex = (buffer: ArrayBuffer) => [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/**
 * The signed text: version, method, path, workspace id, key id, timestamp (Unix seconds), nonce and the SHA-256 of
 * the exact body bytes, one per line.
 */
export async function verifyRequest(request: Request, path: string, body: ArrayBuffer, connectionCode: string): Promise<Verified | Refusal> {
  const header = (name: string) => request.headers.get(`x-jcx-${name}`) ?? "";
  const workspaceId = header("workspace");
  const keyId = header("key-id");
  const timestamp = header("timestamp");
  const nonce = header("nonce");
  const signature = header("signature");
  if (!workspaceId || !keyId || !/^\d{1,12}$/.test(timestamp) || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce) || !/^[A-Za-z0-9_-]{86}$/.test(signature)) {
    return "unsigned";
  }
  const publicKey = Object.hasOwn(JUSTONECX_PUBLIC_KEYS, keyId) ? JUSTONECX_PUBLIC_KEYS[keyId] : undefined;
  if (!publicKey) return "unknown_key";
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > WINDOW_SECONDS) return "stale";

  const signed = ["jcx1", request.method, path, workspaceId, keyId, timestamp, nonce, hex(await crypto.subtle.digest("SHA-256", body))].join("\n");
  let valid = false;
  try {
    const key = await crypto.subtle.importKey("raw", fromBase64Url(publicKey), { name: "Ed25519" }, false, ["verify"]);
    valid = await crypto.subtle.verify({ name: "Ed25519" }, key, fromBase64Url(signature), encoder.encode(signed));
  } catch {
    valid = false;
  }
  if (!valid) return "bad_signature";
  // Checked after the signature, so only JustOneCX can learn whether an id matches.
  if (workspaceId.toLowerCase() !== connectionCode.trim().toLowerCase()) return "wrong_workspace";
  return { workspaceId, nonce };
}
