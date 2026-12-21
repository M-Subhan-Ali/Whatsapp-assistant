import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

// Money is stored as integer minor units (paisa). Totals are computed in code.

const id = () =>
  uuid("id")
    .primaryKey()
    .default(sql`gen_random_uuid()`);
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());
const clientId = () =>
  uuid("client_id")
    .notNull()
    .references(() => clients.id, { onDelete: "cascade" });

export const clientStatus = pgEnum("client_status", ["active", "paused"]);
export const staffRole = pgEnum("staff_role", ["owner", "staff"]);
export const knowledgeKind = pgEnum("knowledge_kind", [
  "menu_item",
  "service",
  "faq",
  "policy",
  "hours",
]);
export const conversationState = pgEnum("conversation_state", [
  "browsing",
  "building_order",
  "awaiting_confirmation",
  "confirmed",
  "handed_off",
]);
export const messageDirection = pgEnum("message_direction", ["inbound", "outbound"]);
export const messageStatus = pgEnum("message_status", [
  "received",
  "queued",
  "sent",
  "delivered",
  "read",
  "failed",
]);
export const orderStatus = pgEnum("order_status", [
  "new",
  "preparing",
  "ready",
  "completed",
  "cancelled",
]);
export const bookingStatus = pgEnum("booking_status", [
  "pending",
  "confirmed",
  "cancelled",
  "done",
]);
export const handoffReason = pgEnum("handoff_reason", [
  "complaint",
  "refund",
  "requested_person",
  "failed_attempts",
  "tool_error",
  "other",
]);
export const handoffStatus = pgEnum("handoff_status", ["open", "resolved"]);
export const usageKind = pgEnum("usage_kind", [
  "llm_input_tokens",
  "llm_output_tokens",
  "speech_seconds",
  "call_minutes",
  "wa_message",
]);

export const clients = pgTable("clients", {
  id: id(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  businessType: text("business_type").notNull(),
  timezone: text("timezone").notNull().default("Asia/Karachi"),
  defaultLanguage: text("default_language").notNull().default("ur"),
  currency: text("currency").notNull().default("PKR"),
  status: clientStatus("status").notNull().default("active"),
  dailyCostCeilingMinor: integer("daily_cost_ceiling_minor"),
  settings: jsonb("settings").notNull().default({}),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const phoneNumbers = pgTable("phone_numbers", {
  id: id(),
  clientId: clientId(),
  // Meta's phone_number_id: used to resolve the tenant from a webhook.
  waPhoneNumberId: text("wa_phone_number_id").notNull().unique(),
  wabaId: text("waba_id"),
  displayNumber: text("display_number").notNull(),
  accessTokenEncrypted: text("access_token_encrypted"),
  // The 6-digit PIN the number was registered with (encrypted), kept so it can be re-registered.
  registrationPinEncrypted: text("registration_pin_encrypted"),
  // Connecting through Meta's Embedded Signup takes several steps. 'pending' means it started and
  // has not finished, 'failed' that a step was refused (see connectionDetail), 'connected' that
  // it is ready. Numbers that were set up by hand count as connected.
  connectionStatus: text("connection_status").notNull().default("connected"),
  connectionDetail: text("connection_detail"),
  createdAt: createdAt(),
});

export const staffUsers = pgTable(
  "staff_users",
  {
    id: id(),
    clientId: clientId(),
    // A stable id for the login. Our own login fills it with a random id; Supabase Auth would
    // put its user id here instead.
    authUserId: uuid("auth_user_id").notNull().unique(),
    email: text("email").notNull(),
    role: staffRole("role").notNull().default("staff"),
    // Salted scrypt hash. Null means this person cannot log in with a password.
    passwordHash: text("password_hash"),
    // Wrong passwords in a row. At the limit the account is locked for a while.
    failedLogins: integer("failed_logins").notNull().default(0),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    createdAt: createdAt(),
  },
  // The email is the login name, so it is unique across all businesses, ignoring case.
  (t) => [uniqueIndex("staff_users_email_uq").on(sql`lower(${t.email})`)],
);

// A logged-in browser. Only a hash of the cookie's token is stored.
export const staffSessions = pgTable(
  "staff_sessions",
  {
    id: id(),
    clientId: clientId(),
    staffUserId: uuid("staff_user_id")
      .notNull()
      .references(() => staffUsers.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("staff_sessions_staff_idx").on(t.staffUserId)],
);

export const knowledgeItems = pgTable(
  "knowledge_items",
  {
    id: id(),
    clientId: clientId(),
    kind: knowledgeKind("kind").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    priceMinor: integer("price_minor"),
    durationMinutes: integer("duration_minutes"), // services
    // Services: free time kept after each booking (cleaning, travel) before the next can start.
    bufferMinutes: integer("buffer_minutes").notNull().default(0),
    available: boolean("available").notNull().default(true),
    data: jsonb("data").notNull().default({}),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("knowledge_items_client_kind_idx").on(t.clientId, t.kind),
    check("knowledge_items_buffer_chk", sql`${t.bufferMinutes} between 0 and 240`),
  ],
);

export const customers = pgTable(
  "customers",
  {
    id: id(),
    clientId: clientId(),
    waId: text("wa_id").notNull(),
    name: text("name"),
    language: text("language"),
    createdAt: createdAt(),
  },
  (t) => [unique("customers_client_wa_id_uq").on(t.clientId, t.waId)],
);

export const conversations = pgTable(
  "conversations",
  {
    id: id(),
    clientId: clientId(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    phoneNumberId: uuid("phone_number_id")
      .notNull()
      .references(() => phoneNumbers.id),
    state: conversationState("state").notNull().default("browsing"),
    orderDraft: jsonb("order_draft").notNull().default({}),
    // Times in a row the bot could not understand the customer; two means hand off.
    failedAttempts: integer("failed_attempts").notNull().default(0),
    lastInboundAt: timestamp("last_inbound_at", { withTimezone: true }), // 24-hour window
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("conversations_client_customer_idx").on(t.clientId, t.customerId)],
);

export const messages = pgTable(
  "messages",
  {
    id: id(),
    clientId: clientId(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    direction: messageDirection("direction").notNull(),
    waMessageId: text("wa_message_id").unique(), // dedupe key
    type: text("type").notNull().default("text"), // text, audio, interactive, ...
    body: text("body"),
    transcript: text("transcript"),
    raw: jsonb("raw"), // original WhatsApp message object (media ids etc.)
    error: text("error"), // why an outbound send failed
    status: messageStatus("status").notNull().default("received"),
    // Who sent an outbound message: "assistant" (the bot) or "owner" (a person on the dashboard).
    // Null for messages from customers.
    sentBy: text("sent_by"),
    pricingCategory: text("pricing_category"),
    pricingType: text("pricing_type"),
    createdAt: createdAt(),
  },
  (t) => [index("messages_conversation_created_idx").on(t.conversationId, t.createdAt)],
);

export const orders = pgTable(
  "orders",
  {
    id: id(),
    clientId: clientId(),
    conversationId: uuid("conversation_id").references(() => conversations.id),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    status: orderStatus("status").notNull().default("new"),
    totalMinor: integer("total_minor").notNull(),
    currency: text("currency").notNull().default("PKR"),
    notes: text("notes"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("orders_client_status_idx").on(t.clientId, t.status)],
);

export const orderItems = pgTable("order_items", {
  id: id(),
  clientId: clientId(),
  orderId: uuid("order_id")
    .notNull()
    .references(() => orders.id, { onDelete: "cascade" }),
  knowledgeItemId: uuid("knowledge_item_id").references(() => knowledgeItems.id, {
    onDelete: "set null",
  }),
  name: text("name").notNull(), // snapshot at order time
  unitPriceMinor: integer("unit_price_minor").notNull(),
  quantity: integer("quantity").notNull().default(1),
});

export const bookings = pgTable(
  "bookings",
  {
    id: id(),
    clientId: clientId(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    conversationId: uuid("conversation_id").references(() => conversations.id),
    // A removed service leaves its bookings in place, with no service named.
    serviceId: uuid("service_id").references(() => knowledgeItems.id, { onDelete: "set null" }),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    // When the calendar is free again: the end plus the gap kept after this service, as it was
    // when booked. A later change to the service's gap does not move bookings already made.
    blockedUntil: timestamp("blocked_until", { withTimezone: true }).notNull(),
    status: bookingStatus("status").notNull().default("pending"),
    notes: text("notes"),
    createdAt: createdAt(),
  },
  (t) => [
    index("bookings_client_starts_idx").on(t.clientId, t.startsAt),
    check(
      "bookings_span_chk",
      sql`${t.endsAt} > ${t.startsAt} and ${t.blockedUntil} >= ${t.endsAt}`,
    ),
  ],
);

export const handoffs = pgTable(
  "handoffs",
  {
    id: id(),
    clientId: clientId(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    reason: handoffReason("reason").notNull(),
    status: handoffStatus("status").notNull().default("open"),
    note: text("note"),
    createdAt: createdAt(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (t) => [index("handoffs_client_status_idx").on(t.clientId, t.status)],
);

export const usageEvents = pgTable(
  "usage_events",
  {
    id: id(),
    clientId: clientId(),
    conversationId: uuid("conversation_id").references(() => conversations.id, {
      onDelete: "set null",
    }),
    kind: usageKind("kind").notNull(),
    quantity: integer("quantity").notNull(),
    costMicros: integer("cost_micros"), // cost in millionths of USD
    metadata: jsonb("metadata").notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [
    index("usage_events_client_created_idx").on(t.clientId, t.createdAt),
    // A billable WhatsApp message is recorded once, however many status updates mention it.
    uniqueIndex("usage_events_wa_message_uq")
      .on(sql`(${t.metadata}->>'waMessageId')`)
      .where(sql`${t.kind} = 'wa_message'`),
  ],
);

// Things the business owner should know about, such as the AI being down or a budget used up.
// The dashboard shows them later; for now they are recorded and logged.
export const alerts = pgTable(
  "alerts",
  {
    id: id(),
    clientId: clientId(),
    conversationId: uuid("conversation_id").references(() => conversations.id, {
      onDelete: "set null",
    }),
    kind: text("kind").notNull(), // ai_down, cost_ceiling, ...
    message: text("message").notNull(),
    createdAt: createdAt(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (t) => [index("alerts_client_kind_created_idx").on(t.clientId, t.kind, t.createdAt)],
);

// What the owner still has to be told on WhatsApp: one row per new order or handed-off chat.
// The row is written in the same transaction as the order or handoff, so an alert is never
// lost and never doubled (the unique key). The worker sends pending rows and records the result.
export const ownerNotifications = pgTable(
  "owner_notifications",
  {
    id: id(),
    clientId: clientId(),
    kind: text("kind").notNull(), // new_order, handoff
    refId: uuid("ref_id").notNull(), // the order or handoff this is about
    status: text("status").notNull().default("pending"), // pending, sent, skipped, failed
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    detail: text("detail"), // how it was sent, why it was skipped, or the error
    createdAt: createdAt(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
  },
  (t) => [
    unique("owner_notifications_kind_ref_uq").on(t.kind, t.refId),
    index("owner_notifications_due_idx").on(t.status, t.nextAttemptAt),
  ],
);

// A reminder sent to the customer shortly before a confirmed booking. One row per booking (the
// unique key), so a reminder is never sent twice; the worker sends due rows and records the result.
export const bookingReminders = pgTable(
  "booking_reminders",
  {
    id: id(),
    clientId: clientId(),
    bookingId: uuid("booking_id")
      .notNull()
      .unique()
      .references(() => bookings.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("pending"), // pending, sent, skipped, failed
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    detail: text("detail"), // how it was sent, why it was skipped, or the error
    createdAt: createdAt(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
  },
  (t) => [index("booking_reminders_due_idx").on(t.status, t.nextAttemptAt)],
);

// People who run the platform itself. They belong to no business and have their own login. They
// never act as a business: they read usage and health through the app_admin database role, which
// has no access to messages, customers or orders (see migration 0014).
export const adminUsers = pgTable(
  "admin_users",
  {
    id: id(),
    email: text("email").notNull(),
    passwordHash: text("password_hash"),
    failedLogins: integer("failed_logins").notNull().default(0),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("admin_users_email_uq").on(sql`lower(${t.email})`)],
);

export const adminSessions = pgTable(
  "admin_sessions",
  {
    id: id(),
    adminUserId: uuid("admin_user_id")
      .notNull()
      .references(() => adminUsers.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("admin_sessions_admin_idx").on(t.adminUserId)],
);

// A business owner lets platform support see ONE chat for a limited time. Without an active grant
// there is no way for support to read a chat (see migration 0016): the only door is a database
// function that checks the grant and records the look in audit_log in the same call.
export const supportGrants = pgTable(
  "support_grants",
  {
    id: id(),
    clientId: clientId(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    grantedByStaffId: uuid("granted_by_staff_id").references(() => staffUsers.id, {
      onDelete: "set null",
    }),
    // Kept as text so the record still says who it was after that login is removed.
    grantedByEmail: text("granted_by_email").notNull(),
    // Why support is being asked to look, in the owner's own words.
    reason: text("reason"),
    createdAt: createdAt(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [
    index("support_grants_client_idx").on(t.clientId, t.createdAt),
    check("support_grants_span_chk", sql`${t.expiresAt} > ${t.createdAt}`),
  ],
);

// What was done with access to a business: grants, revokes, and every time support looked at a
// chat. Append-only (a trigger refuses changes and deletes). It has no foreign key to clients on
// purpose: the record must outlive the business it is about.
export const auditLog = pgTable(
  "audit_log",
  {
    id: id(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    actorType: text("actor_type").notNull(), // admin, staff
    actorId: uuid("actor_id"),
    // Who it was, as written at the time (an email), so it still reads after the account is gone.
    actorLabel: text("actor_label").notNull(),
    clientId: uuid("client_id"),
    action: text("action").notNull(), // support_grant_created, support_chat_viewed, ...
    subjectType: text("subject_type"),
    subjectId: uuid("subject_id"),
    detail: jsonb("detail").notNull().default({}),
  },
  (t) => [index("audit_log_client_at_idx").on(t.clientId, t.at)],
);
