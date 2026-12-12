import { homedir } from "node:os"
import { join } from "node:path"
export const root = join(homedir(), ".local", "state", "opencode-observer")
