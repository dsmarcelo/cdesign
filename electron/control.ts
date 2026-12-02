import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { isTrustedUrl } from "./security.js";

export interface ControlOptions {
  daemonPort: () => number;
  /** Shows and focuses the window on `url`, which has already been checked against the daemon's origins. */
  show: (url: string) => void;
}

export interface ControlServer {
  port: number;
  token: string;
  close: () => Promise<void>;
}

const MAX_BODY = 8 * 1024;

function tokenMatches(header: string | undefined, token: string): boolean {
  const given = Buffer.from((header ?? "").replace(/^Bearer /, ""));
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

/**
 * Loopback endpoint `cdesign open` uses to hand a project to the running app. Requests need the
 * token from the 0600 `desktop.json`, a loopback Host (DNS-rebinding guard) and a daemon-origin URL.
 */
export async function startControlServer(options: ControlOptions): Promise<ControlServer> {
  const token = randomBytes(24).toString("hex");
  const server = http.createServer((req, res) => {
    const reply = (status: number) => {
      res.writeHead(status, { "content-type": "text/plain" }).end(status === 200 ? "ok" : "refused");
    };
    const host = (req.headers.host ?? "").replace(/:\d+$/, "");
    if (req.method !== "POST" || req.url !== "/focus") return reply(404);
    if (host !== "127.0.0.1" && host !== "localhost") return reply(403);
    if (!tokenMatches(req.headers.authorization, token)) return reply(401);

    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk;
      if (body.length > MAX_BODY) req.destroy();
    });
    req.on("end", () => {
      let url: unknown;
      try {
        url = (JSON.parse(body) as { url?: unknown }).url;
      } catch {
        return reply(400);
      }
      if (typeof url !== "string" || !isTrustedUrl(url, options.daemonPort())) return reply(400);
      options.show(url);
      reply(200);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    token,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
