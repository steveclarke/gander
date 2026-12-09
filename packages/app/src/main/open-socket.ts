import { connect, createServer, type Server, type Socket } from "node:net";
import { unlinkSync } from "node:fs";
import type { OpenTarget } from "@gander/shared";
import { parseOpenTarget } from "./cli.js";

/**
 * The channel `bin/gander` uses to hand a running app a review to open.
 *
 * One socket per checkout, so a command run in a worktree reaches that worktree's
 * window — the same pairing the port, token, and database already have. Electron's
 * single-instance lock cannot do this: it is keyed on the user data directory, which
 * every checkout deliberately shares so they can reuse each other's clones.
 *
 * The client stays dumb and sends its raw argv; the parsing, and any complaint about
 * it, happens here, where `parseOpenTarget` already lives.
 */

interface OpenServerOptions {
  socketPath: string;
  /**
   * `from` is the working directory the client ran in. Registration takes its identity
   * from a checkout's origin, and `bin/gander` always runs inside one, so a request can
   * carry the checkout that names the repository it is asking for.
   */
  onTarget(target: OpenTarget, from: string | null): Promise<void> | void;
}

interface OpenRequest {
  argv: string[];
  from: string | null;
}

function readRequest(raw: string): OpenRequest {
  const body: unknown = JSON.parse(raw);
  if (typeof body !== "object" || body === null) throw new Error("expected a JSON object");
  const argv = (body as { argv?: unknown }).argv;
  if (!Array.isArray(argv) || argv.some((a) => typeof a !== "string")) {
    throw new Error("expected an argv array of strings");
  }
  const from = (body as { from?: unknown }).from;
  if (from !== undefined && typeof from !== "string") throw new Error("expected from to be a string");
  return { argv: argv as string[], from: from ?? null };
}

function handle(socket: Socket, onTarget: OpenServerOptions["onTarget"]): void {
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    // One request per connection, terminated by a newline: a socket write can arrive in
    // any number of chunks, so the boundary has to be in the message rather than assumed.
    const end = buffer.indexOf("\n");
    if (end === -1) return;
    const line = buffer.slice(0, end);
    buffer = "";
    void (async () => {
      try {
        const request = readRequest(line);
        const target = parseOpenTarget(request.argv);
        if (target === null) throw new Error("no repository named: pass --repo owner/name");
        await onTarget(target, request.from);
        socket.end(`${JSON.stringify({ ok: true, target })}\n`);
      } catch (err) {
        socket.end(`${JSON.stringify({ error: (err as Error).message })}\n`);
      }
    })();
  });
  // A client that dies mid-request must not take the app down with it.
  socket.on("error", () => socket.destroy());
}

/** Starts listening, and returns a function that stops and cleans up. */
/** True when a running app answers on the socket, as opposed to a file a crash left behind. */
function socketIsLive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect(socketPath);
    probe.once("connect", () => { probe.destroy(); resolve(true); });
    probe.once("error", () => resolve(false));
  });
}

export async function startOpenServer(opts: OpenServerOptions): Promise<() => void> {
  // A second copy of the app must not take the channel from the first: removing a live
  // socket sends every later `bin/gander` to whichever copy started last.
  if (await socketIsLive(opts.socketPath)) {
    throw new Error(`another Gander is already listening on ${opts.socketPath}`);
  }
  return new Promise((resolve, reject) => {
    const unlinkSocket = (): void => {
      // Windows closes the named pipe when its last handle closes. Unix can leave a
      // socket file after a crash, which would make the next listen fail with EADDRINUSE.
      if (process.platform === "win32") return;
      try { unlinkSync(opts.socketPath); } catch { /* already gone */ }
    };
    unlinkSocket();

    const server: Server = createServer((socket) => handle(socket, opts.onTarget));
    server.once("error", reject);
    server.listen(opts.socketPath, () => {
      server.removeListener("error", reject);
      server.on("error", () => { /* a failed connection is not worth crashing the app over */ });
      resolve(() => {
        server.close();
        unlinkSocket();
      });
    });
  });
}
