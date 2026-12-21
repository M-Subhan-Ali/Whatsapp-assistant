import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import type { InboundMessage, StatusUpdate, TenantRef } from "@app/db";
import { createAdminRoutes, type AdminDeps } from "./admin/routes.ts";
import { createOwnerRoutes, type OwnerDeps } from "./owner/routes.ts";
import { verifySignature } from "./signature.ts";
import { extractInboundMessages, extractStatusUpdates, parseWebhook } from "./webhook.ts";

export type AppDeps = {
  /** The owner dashboard. Leave out to run the webhook alone (as the webhook tests do). */
  owner?: OwnerDeps;
  /** The platform admin site (/admin). Leave out to run without it. */
  admin?: AdminDeps;
  verifyToken: string;
  appSecret: string;
  resolveTenant: (waPhoneNumberId: string) => Promise<TenantRef | null>;
  ingest: (tenant: TenantRef, messages: InboundMessage[]) => Promise<unknown>;
  ingestStatuses: (tenant: TenantRef, updates: StatusUpdate[]) => Promise<unknown>;
  log?: {
    warn: (obj: object, msg: string) => void;
    error?: (obj: object, msg: string) => void;
  };
};

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function createApp(deps: AppDeps) {
  const app = new Hono();

  app.get("/health", (c) => c.json({ status: "ok" }));

  if (deps.owner) app.route("/owner", createOwnerRoutes(deps.owner));
  if (deps.admin) app.route("/admin", createAdminRoutes(deps.admin));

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

  // Meta posts messages and status updates here. The signature is checked on the
  // raw body before anything is parsed.
  app.post("/webhook", async (c) => {
    const raw = await c.req.text();
    if (!verifySignature(raw, c.req.header("x-hub-signature-256"), deps.appSecret)) {
      return c.text("Invalid signature", 401);
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      return c.text("Bad request", 400);
    }
    const changes = parseWebhook(payload);
    if (!changes) return c.text("Unsupported payload", 400);

    // Route each change to its tenant. Numbers we do not know are rejected.
    const routed = [];
    for (const change of changes) {
      const tenant = await deps.resolveTenant(change.waPhoneNumberId);
      if (!tenant) {
        deps.log?.warn({ waPhoneNumberId: change.waPhoneNumberId }, "unknown phone_number_id");
        continue;
      }
      routed.push({ tenant, change });
    }
    if (changes.length > 0 && routed.length === 0) return c.text("Unknown number", 404);

    // Store and queue the customer messages, then answer Meta right away.
    try {
      for (const { tenant, change } of routed) {
        const inbound = extractInboundMessages(change.value);
        if (inbound.length > 0) await deps.ingest(tenant, inbound);
        const statuses = extractStatusUpdates(change.value);
        if (statuses.length > 0) await deps.ingestStatuses(tenant, statuses);
      }
    } catch (err) {
      deps.log?.error?.({ err }, "failed to store webhook events");
      return c.text("Try again", 500); // Meta retries on non-2xx
    }
    return c.text("ok", 200);
  });

  return app;
}
