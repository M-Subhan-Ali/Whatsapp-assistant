import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";

export type AppDeps = { verifyToken: string };

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function createApp(deps: AppDeps) {
  const app = new Hono();

  app.get("/health", (c) => c.json({ status: "ok" }));

  // Meta calls this once when you register the webhook URL.
  app.get("/webhook", (c) => {
    const mode = c.req.query("hub.mode");
    const token = c.req.query("hub.verify_token");
    const challenge = c.req.query("hub.challenge");
    if (mode === "subscribe" && token && challenge && safeEqual(token, deps.verifyToken)) {
      return c.text(challenge, 200);
    }
    return c.text("Forbidden", 403);
  });

  return app;
}
