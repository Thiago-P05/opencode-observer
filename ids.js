import { randomBytes } from "node:crypto"

// A record id carries its creation time in milliseconds plus enough randomness to
// stay unique inside the same millisecond: "r1765670000000-a1b2c3".
export function newId(prefix, now) {
  return prefix + String(now) + "-" + randomBytes(3).toString("hex")
}
