import { connect } from "node:net";
import { win32 } from "node:path";
import { openEndpoint } from "../packages/app/src/main/open-endpoint.mjs";

const appData = process.env.APPDATA;
const installedWindows = process.platform === "win32" && appData;
const endpoint = process.env.GANDER_APP_SOCKET
  ?? (installedWindows ? openEndpoint(win32.join(appData, "Gander")) : undefined);

if (!endpoint) {
  console.error("No app socket allocated. Run bin/setup and use bin/gander.");
  process.exit(1);
}

// A checkout's origin supplies the repository identity when Gander registers it.
const request = { argv: process.argv.slice(2), from: process.cwd() };
const socket = connect(endpoint, () => socket.write(JSON.stringify(request) + "\n"));
let out = "";
socket.setEncoding("utf8");
socket.on("data", (chunk) => { out += chunk; });
socket.on("end", () => {
  let reply;
  try {
    reply = JSON.parse(out);
  } catch {
    console.error("The app sent a reply this version does not understand.");
    process.exitCode = 1;
    return;
  }
  if (reply.error) {
    console.error(reply.error);
    process.exitCode = 1;
    return;
  }
  const { repoId, prNumber } = reply.target;
  console.log(prNumber === null ? "Opened " + repoId : "Opened " + repoId + "#" + prNumber);
});
socket.on("error", () => {
  console.error(process.platform === "win32"
    ? "Could not reach Gander. Open Gander and try again."
    : "Gander is not running in this checkout. Start it with ‘bin/dev -D’, then try again.");
  process.exitCode = 1;
});
