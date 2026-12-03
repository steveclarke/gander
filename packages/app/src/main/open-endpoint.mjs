import { createHash } from "node:crypto";
import { join, win32 } from "node:path";

export function openEndpoint(userData, platform = process.platform) {
  if (platform !== "win32") return join(userData, "app.sock");
  // Pipes use one machine-wide namespace. Derive the name from Electron's per-user
  // data directory so installations for different users and test profiles don't collide.
  const profile = win32.normalize(userData).toLowerCase();
  const id = createHash("sha256").update(profile).digest("hex");
  return "\\\\.\\pipe\\gander-" + id;
}
