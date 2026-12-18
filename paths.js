import { homedir } from "node:os"
import { join } from "node:path"
// The plugin writes its inbox here. Kept as a plain constant so index.js can import
// it without touching the backend configuration.
export const root = join(homedir(), ".local", "state", "opencode-observer")
