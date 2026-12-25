/**
 * The only JustOneCX value in this project: the public halves of the keys JustOneCX signs its requests with.
 * Public keys are not secrets. The connector accepts a request only when one of these verifies it.
 *
 * Format: "key id": "raw 32-byte Ed25519 public key, base64url".
 */
export const JUSTONECX_PUBLIC_KEYS: Readonly<Record<string, string>> = {
  // Current key.
  "jcx-2026-12-25": "fNU1LpwO8QuWQJsn8QehQE86P4AIKzN6gDsKsTbZ_6Q",

  // Rotation: add the next key here as a second entry, publish, wait until connectors are updated, switch the
  // server to the new private key, then remove the old entry.
  // "next-key-id": "next-public-key",
};
