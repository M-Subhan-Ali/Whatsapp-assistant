import {
  addDays,
  can,
  cleanText,
  describeWeeklyHours,
  hashPassword,
  hashSessionToken,
  isCalendarDate,
  isWithinServiceWindow,
  localDate,
  parseAlertPrefs,
  parseWeeklyHours,
  validateAlertForm,
  validateBusinessForm,
  validateHoursForm,
  validateItemForm,
  validateNewStaffForm,
  validatePassword,
  weekStart,
  zonedTime,
} from "@app/core";
import {
  addStaff,
  changeOrderStatus,
  changeStaffRole,
  countChats,
  createItem,
  createSupportGrant,
  getActiveSupportGrant,
  listPhoneConnections,
  listSupportActivity,
  revokeSupportGrant,
  countHandoffs,
  countOrders,
  getChat,
  getChangeMarker,
  getClientProfile,
  getHours,
  getResults,
  markBookingDone,
  ownerCancelBooking,
  getItem,
  getTodaySummary,
  listBookingsInRange,
  listChats,
  listHandoffs,
  listKnowledge,
  listOrders,
  listStaff,
  removeStaff,
  resolveHandoff,
  resumeConversation,
  saveAlertPreferences,
  saveHours,
  sendOwnerReply,
  setItemAvailable,
  setStaffPassword,
  takeOverChat,
  updateBusiness,
  updateItem,
  withTenant,
  type ChatFilter,
  type HandoffStatus,
  type OrderFilter,
  type OrderStatus,
  type OutboundJob,
} from "@app/db";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { connectWhatsApp, resumeConnection, type ConnectDeps } from "../onboarding/connect.ts";
import { LIVE_SCRIPT } from "./live.ts";
import {
  EMBEDDED_SIGNUP_SCRIPT,
  SIGNUP_PAGE_CSP,
  isWhatsappNotice,
  whatsappBody,
  type SignupConfig,
} from "./whatsapp.ts";
import { bookingsBody, isBookingNotice } from "./bookings.ts";
import { parseRange, resultsBody } from "./results.ts";
import { checkCurrentPassword, login, logout, staffForToken, type AuthDeps } from "./auth.ts";
import {
  requireCan,
  requireStaff,
  sameOriginOnly,
  securityHeaders,
  setPageCsp,
  SESSION_COOKIE,
  type OwnerEnv,
} from "./middleware.ts";
import {
  chatBody,
  chatsBody,
  decodeChatCursor,
  isChatFilter,
  isChatNotice,
  type ChatNoticeCode,
} from "./chats.ts";
import {
  decodeCursor,
  isFilter,
  isNoticeCode,
  isOrderStatus,
  ordersBody,
  type NoticeCode,
} from "./orders.ts";
import {
  decodeHandoffCursor,
  handoffsBody,
  isHandoffNotice,
  isHandoffStatus,
  type HandoffNoticeCode,
} from "./handoffs.ts";
import {
  emptyItemForm,
  formValuesFor,
  hoursFormBody,
  hoursFormValues,
  isEditableKind,
  isMenuKind,
  isMenuNotice,
  itemFormBody,
  menuBody,
  type ItemFormValues,
  type MenuNoticeCode,
} from "./menu.ts";
import { layout, loginPage } from "./pages.ts";
import {
  accountBody,
  isAccountNotice,
  isSettingsNotice,
  settingsBody,
  type AccountNoticeCode,
  type SettingsNoticeCode,
  type SettingsRedo,
} from "./settings.ts";
import { todayBody } from "./today.ts";

export type OwnerDeps = AuthDeps & {
  /** Send the login cookie only over HTTPS. True in production. */
  secureCookies: boolean;
  /** Starts the job that sends a queued message. Without it, owner replies are unavailable. */
  enqueueOutbound?: (job: OutboundJob) => Promise<unknown>;
  /**
   * Connecting a business's own WhatsApp number through Meta's Embedded Signup. Leave out and the
   * WhatsApp settings page says it is not switched on. `signup` (the Meta app's ids) shows the
   * button; `connect` is what does the work once the sign-in finishes.
   */
  whatsappSetup?: { signup?: SignupConfig; connect: ConnectDeps };
};

// Same message for a wrong password and an unknown email: never say which one was wrong.
const INVALID = "That email or password is not right.";
const LOCKED = "Too many wrong tries. Please wait a few minutes and try again.";

const MAX_EMAIL = 254;
const MAX_PASSWORD = 128;

/** The owner dashboard, mounted at /owner. */
export function createOwnerRoutes(deps: OwnerDeps) {
  const app = new Hono<OwnerEnv>();
  const clockNow = () => (deps.now ?? (() => new Date()))();
  app.use("*", securityHeaders);
  app.use("*", sameOriginOnly);

  /** The business's change marker, which live screens compare against to know when to refresh. */
  const liveMarker = (clientId: string) =>
    withTenant(deps.db, clientId, (tx) => getChangeMarker(tx));

  app.get("/live.js", (c) => {
    c.header("Content-Type", "text/javascript; charset=utf-8");
    return c.body(LIVE_SCRIPT);
  });

  app.get("/pulse", requireStaff(deps), async (c) =>
    c.json({ marker: await liveMarker(c.get("staff").clientId) }),
  );

  app.get("/login", async (c) => {
    // Someone already logged in has no reason to see the login form.
    if (await staffForToken(deps, getCookie(c, SESSION_COOKIE))) return c.redirect("/owner", 302);
    return c.html(loginPage({}));
  });

  app.post("/login", async (c) => {
    const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
    const email = typeof form.email === "string" ? form.email.trim() : "";
    const password = typeof form.password === "string" ? form.password : "";
    if (!email || !password || email.length > MAX_EMAIL || password.length > MAX_PASSWORD) {
      return c.html(loginPage({ error: INVALID, email: email.slice(0, MAX_EMAIL) }), 401);
    }

    const result = await login(deps, { email, password });
    if (!result.ok) {
      return result.reason === "locked"
        ? c.html(loginPage({ error: LOCKED, email }), 429)
        : c.html(loginPage({ error: INVALID, email }), 401);
    }

    setCookie(c, SESSION_COOKIE, result.token, {
      httpOnly: true, // not readable by page scripts
      secure: deps.secureCookies,
      sameSite: "Lax",
      path: "/owner", // sent to the dashboard only, never to the webhook
      expires: result.expiresAt,
    });
    return c.redirect("/owner", 303);
  });

  app.post("/logout", async (c) => {
    await logout(deps, getCookie(c, SESSION_COOKIE));
    deleteCookie(c, SESSION_COOKIE, { path: "/owner", secure: deps.secureCookies });
    return c.redirect("/owner/login", 303);
  });

  app.get("/", requireStaff(deps), requireCan("view_today"), async (c) => {
    const staff = c.get("staff");
    // Read before the page's data, so a change in between shows up at the next check.
    const live = await liveMarker(staff.clientId);
    const now = (deps.now ?? (() => new Date()))();
    // Everything below runs as this person's business only (row-level security).
    const { client, summary } = await withTenant(deps.db, staff.clientId, async (tx) => {
      const client = await getClientProfile(tx, staff.clientId);
      const summary = await getTodaySummary(tx, { timeZone: client.timezone, now });
      return { client, summary };
    });
    return c.html(
      layout({
        title: "Today",
        live,
        role: staff.role,
        email: staff.email,
        current: "/owner",
        body: todayBody(summary, { now, timeZone: client.timezone, currency: client.currency }),
      }),
    );
  });

  // ---------------------------------------------------------------- bookings

  app.get("/bookings", requireStaff(deps), requireCan("view_bookings"), async (c) => {
    const staff = c.get("staff");
    const live = await liveMarker(staff.clientId);
    const now = clockNow();
    const { client, bookings } = await withTenant(deps.db, staff.clientId, async (tx) => {
      const client = await getClientProfile(tx, staff.clientId);
      const asked = c.req.query("week");
      const thisWeek = weekStart(localDate(now, client.timezone));
      const week = isCalendarDate(asked) ? weekStart(asked) : thisWeek;
      return {
        client,
        bookings: {
          week,
          thisWeek,
          rows: await listBookingsInRange(tx, {
            from: zonedTime(week, 0, client.timezone),
            to: zonedTime(addDays(week, 7), 0, client.timezone),
          }),
        },
      };
    });
    const msg = c.req.query("msg");
    return c.html(
      layout({
        title: "Bookings",
        live,
        role: staff.role,
        email: staff.email,
        current: "/owner/bookings",
        body: bookingsBody({
          weekStart: bookings.week,
          thisWeek: bookings.thisWeek,
          bookings: bookings.rows,
          timeZone: client.timezone,
          now,
          canManage: can(staff.role, "manage_bookings"),
          notice: isBookingNotice(msg) ? msg : undefined,
        }),
      }),
    );
  });

  /** Changes one booking, then goes back to the same week with a fixed message. */
  const changeBooking = (path: "cancel" | "done") =>
    app.post(
      `/bookings/:id/${path}`,
      requireStaff(deps),
      requireCan("manage_bookings"),
      async (c) => {
        const staff = c.get("staff");
        const form = textFields(await c.req.parseBody().catch(() => ({})));
        const week = isCalendarDate(form.week) ? weekStart(form.week) : "";
        const back = (code: string) =>
          c.redirect(`/owner/bookings${week ? `?week=${week}&` : "?"}msg=${code}`, 303);

        const id = c.req.param("id");
        if (!UUID.test(id)) return back("not_found");
        const result = await withTenant(deps.db, staff.clientId, (tx) =>
          path === "cancel" ? ownerCancelBooking(tx, id) : markBookingDone(tx, id, clockNow()),
        );
        return back(result.ok ? (path === "cancel" ? "cancelled" : "done") : result.reason);
      },
    );
  changeBooking("cancel");
  changeBooking("done");

  app.get("/orders", requireStaff(deps), requireCan("view_orders"), async (c) => {
    const staff = c.get("staff");
    // Read before the page's data, so a change in between shows up at the next check.
    const live = await liveMarker(staff.clientId);
    const filter = isFilter(c.req.query("filter"))
      ? (c.req.query("filter") as OrderFilter)
      : "active";
    const before = decodeCursor(c.req.query("before"));
    const msg = c.req.query("msg");

    const { list, counts } = await withTenant(deps.db, staff.clientId, async (tx) => ({
      list: await listOrders(tx, { filter, before }),
      counts: await countOrders(tx),
    }));
    return c.html(
      layout({
        title: "Orders",
        live,
        role: staff.role,
        email: staff.email,
        current: "/owner/orders",
        body: ordersBody({
          list,
          counts,
          filter,
          now: (deps.now ?? (() => new Date()))(),
          notice: isNoticeCode(msg) ? msg : undefined,
        }),
      }),
    );
  });

  app.post(
    "/orders/:id/status",
    requireStaff(deps),
    requireCan("update_order_status"),
    async (c) => {
      const staff = c.get("staff");
      const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
      const filter = isFilter(form.filter) ? form.filter : "active";
      const back = (code: NoticeCode) =>
        c.redirect(`/owner/orders?filter=${filter}&msg=${code}`, 303);

      const id = c.req.param("id");
      if (!UUID.test(id) || !isOrderStatus(form.from) || !isOrderStatus(form.to)) {
        return back("not_allowed");
      }

      const result = await withTenant(deps.db, staff.clientId, (tx) =>
        changeOrderStatus(tx, id, { from: form.from as OrderStatus, to: form.to as OrderStatus }),
      );
      return back(result.ok ? "ok" : result.reason);
    },
  );

  // ---------------------------------------------------------------- chats

  app.get("/chats", requireStaff(deps), requireCan("view_conversations"), async (c) => {
    const staff = c.get("staff");
    // Read before the page's data, so a change in between shows up at the next check.
    const live = await liveMarker(staff.clientId);
    const requested = c.req.query("filter");
    const filter: ChatFilter = isChatFilter(requested) ? requested : "waiting";
    const before = decodeChatCursor(c.req.query("before"));

    const { list, counts } = await withTenant(deps.db, staff.clientId, async (tx) => ({
      list: await listChats(tx, { filter, before }),
      counts: await countChats(tx),
    }));
    return c.html(
      layout({
        title: "Chats",
        live,
        role: staff.role,
        email: staff.email,
        current: "/owner/chats",
        body: chatsBody({ list, counts, filter, now: clockNow() }),
      }),
    );
  });

  app.get("/chats/:id", requireStaff(deps), requireCan("view_conversations"), async (c) => {
    const staff = c.get("staff");
    // Read before the page's data, so a change in between shows up at the next check.
    const live = await liveMarker(staff.clientId);
    const id = c.req.param("id");
    if (!UUID.test(id)) return c.text("Not found", 404);

    const canShare = can(staff.role, "edit_settings"); // only an owner can let support in
    const { chat, client, grant } = await withTenant(deps.db, staff.clientId, async (tx) => ({
      chat: await getChat(tx, id),
      client: await getClientProfile(tx, staff.clientId),
      grant: canShare ? await getActiveSupportGrant(tx, id) : undefined,
    }));
    if (!chat) return c.text("Not found", 404);

    const msg = c.req.query("msg");
    const now = clockNow();
    return c.html(
      layout({
        title: "Chat",
        live,
        role: staff.role,
        email: staff.email,
        current: "/owner/chats",
        body: chatBody({
          chat,
          now,
          timeZone: client.timezone,
          canReply: isWithinServiceWindow(chat.lastInboundAt, now),
          notice: isChatNotice(msg) ? msg : undefined,
          support: grant === undefined ? undefined : { active: grant },
        }),
      }),
    );
  });

  /** Where to go after an action on a chat, with a fixed message. */
  const backToChat = (c: Context, id: string, code: ChatNoticeCode, anchor = "") =>
    c.redirect(`/owner/chats/${id}?msg=${code}${anchor}`, 303);

  app.post("/chats/:id/take-over", requireStaff(deps), requireCan("take_over_chat"), async (c) => {
    const staff = c.get("staff");
    const id = c.req.param("id");
    if (!UUID.test(id)) return c.text("Not found", 404);
    const result = await withTenant(deps.db, staff.clientId, (tx) =>
      takeOverChat(tx, id, staff.email),
    );
    if (!result.ok) return c.text("Not found", 404);
    return backToChat(c, id, result.alreadyWithOwner ? "already" : "taken", "#latest");
  });

  // Letting platform support see one chat. Only an owner can, and only for a few fixed lengths.
  const SUPPORT_HOURS = new Set([1, 24, 72]);

  app.post(
    "/chats/:id/support/grant",
    requireStaff(deps),
    requireCan("edit_settings"),
    async (c) => {
      const staff = c.get("staff");
      const id = c.req.param("id");
      if (!UUID.test(id)) return c.text("Not found", 404);
      const form = textFields(await c.req.parseBody().catch(() => ({})));
      const hours = Number(form.hours);
      if (!SUPPORT_HOURS.has(hours)) return backToChat(c, id, "support_failed", "#support");
      const result = await withTenant(deps.db, staff.clientId, (tx) =>
        createSupportGrant(tx, {
          clientId: staff.clientId,
          conversationId: id,
          staffId: staff.staffId,
          staffEmail: staff.email,
          reason: cleanText(form.reason),
          hours,
        }),
      );
      if (!result.ok && result.error === "chat_not_found") return c.text("Not found", 404);
      return backToChat(c, id, result.ok ? "support_granted" : "support_failed", "#support");
    },
  );

  app.post(
    "/chats/:id/support/:grantId/revoke",
    requireStaff(deps),
    requireCan("edit_settings"),
    async (c) => {
      const staff = c.get("staff");
      const id = c.req.param("id");
      const grantId = c.req.param("grantId");
      if (!UUID.test(id) || !UUID.test(grantId)) return c.text("Not found", 404);
      const ended = await withTenant(deps.db, staff.clientId, (tx) =>
        revokeSupportGrant(tx, {
          clientId: staff.clientId,
          grantId,
          staffId: staff.staffId,
          staffEmail: staff.email,
        }),
      );
      return backToChat(c, id, ended ? "support_revoked" : "support_failed", "#support");
    },
  );

  app.post("/chats/:id/return", requireStaff(deps), requireCan("take_over_chat"), async (c) => {
    const staff = c.get("staff");
    const id = c.req.param("id");
    if (!UUID.test(id)) return c.text("Not found", 404);
    const returned = await withTenant(deps.db, staff.clientId, (tx) => resumeConversation(tx, id));
    return backToChat(c, id, returned ? "returned" : "not_taken_over");
  });

  app.post("/chats/:id/reply", requireStaff(deps), requireCan("take_over_chat"), async (c) => {
    const staff = c.get("staff");
    const id = c.req.param("id");
    if (!UUID.test(id)) return c.text("Not found", 404);
    if (!deps.enqueueOutbound) return backToChat(c, id, "unavailable");

    const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
    const text = typeof form.text === "string" ? form.text : "";
    const now = clockNow();

    const result = await withTenant(deps.db, staff.clientId, (tx) =>
      sendOwnerReply(tx, {
        clientId: staff.clientId,
        conversationId: id,
        text,
        withinWindow: (lastInboundAt) => isWithinServiceWindow(lastInboundAt, now),
      }),
    );
    if (!result.ok) {
      return result.reason === "not_found"
        ? c.text("Not found", 404)
        : backToChat(c, id, result.reason);
    }

    // Start the send only after the message is safely saved, so the worker can always find it.
    try {
      await deps.enqueueOutbound({ clientId: staff.clientId, messageId: result.messageId });
    } catch {
      return backToChat(c, id, "unavailable", "#latest");
    }
    return backToChat(c, id, "sent", "#latest");
  });

  // ---------------------------------------------------------------- handoffs

  app.get("/handoffs", requireStaff(deps), requireCan("resolve_handoff"), async (c) => {
    const staff = c.get("staff");
    // Read before the page's data, so a change in between shows up at the next check.
    const live = await liveMarker(staff.clientId);
    const requested = c.req.query("status");
    const status: HandoffStatus = isHandoffStatus(requested) ? requested : "open";
    const before = decodeHandoffCursor(c.req.query("before"));
    const msg = c.req.query("msg");

    const { list, counts } = await withTenant(deps.db, staff.clientId, async (tx) => ({
      list: await listHandoffs(tx, { status, before }),
      counts: await countHandoffs(tx),
    }));
    return c.html(
      layout({
        title: "Handoffs",
        live,
        role: staff.role,
        email: staff.email,
        current: "/owner/handoffs",
        body: handoffsBody({
          list,
          counts,
          status,
          now: clockNow(),
          notice: isHandoffNotice(msg) ? msg : undefined,
        }),
      }),
    );
  });

  app.post(
    "/handoffs/:id/resolve",
    requireStaff(deps),
    requireCan("resolve_handoff"),
    async (c) => {
      const staff = c.get("staff");
      const id = c.req.param("id");
      const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
      const back = (code: HandoffNoticeCode) =>
        c.redirect(`/owner/handoffs?status=open&msg=${code}`, 303);
      if (!UUID.test(id) || (form.how !== "return" && form.how !== "keep"))
        return back("not_found");

      const result = await withTenant(deps.db, staff.clientId, (tx) =>
        resolveHandoff(tx, id, { returnToAssistant: form.how === "return" }),
      );
      if (!result.ok) return back(result.reason);
      return back(form.how === "return" ? "returned" : "kept");
    },
  );

  // ---------------------------------------------------------------- menu and knowledge

  const backToMenu = (c: Context, kind: string, code: MenuNoticeCode) =>
    c.redirect(`/owner/menu?kind=${kind}&msg=${code}`, 303);

  /** Pulls the text fields out of a submitted form; anything that is not text is ignored. */
  const textFields = (form: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(form).filter((e): e is [string, string] => typeof e[1] === "string"),
    );

  app.get("/results", requireStaff(deps), requireCan("view_results"), async (c) => {
    const staff = c.get("staff");
    const days = parseRange(c.req.query("range"));
    const now = clockNow();
    const { client, results } = await withTenant(deps.db, staff.clientId, async (tx) => {
      const client = await getClientProfile(tx, staff.clientId);
      const results = await getResults(tx, { timeZone: client.timezone, now, days });
      return { client, results };
    });
    return c.html(
      layout({
        title: "Results",
        role: staff.role,
        email: staff.email,
        current: "/owner/results",
        body: resultsBody(results, { currency: client.currency }),
      }),
    );
  });

  app.get("/menu", requireStaff(deps), requireCan("toggle_availability"), async (c) => {
    const staff = c.get("staff");
    const requested = c.req.query("kind");
    const kind = isMenuKind(requested) ? requested : "menu_item";
    const msg = c.req.query("msg");

    const { items, hours, client } = await withTenant(deps.db, staff.clientId, async (tx) => ({
      items: kind === "hours" ? [] : await listKnowledge(tx, { kind, includeUnavailable: true }),
      hours: kind === "hours" ? await getHours(tx) : null,
      client: await getClientProfile(tx, staff.clientId),
    }));
    return c.html(
      layout({
        title: "Menu",
        role: staff.role,
        email: staff.email,
        current: "/owner/menu",
        body: menuBody({
          kind,
          items,
          hours,
          role: staff.role,
          currency: client.currency,
          notice: isMenuNotice(msg) ? msg : undefined,
        }),
      }),
    );
  });

  app.post(
    "/menu/:id/availability",
    requireStaff(deps),
    requireCan("toggle_availability"),
    async (c) => {
      const staff = c.get("staff");
      const id = c.req.param("id");
      const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
      const kind = isMenuKind(form.kind) ? form.kind : "menu_item";
      if (!UUID.test(id) || (form.available !== "true" && form.available !== "false")) {
        return backToMenu(c, kind, "not_found");
      }
      const available = form.available === "true";

      const done = await withTenant(deps.db, staff.clientId, async (tx) => {
        const item = await getItem(tx, id);
        // Only things that are sold can be sold out; FAQs, policies and hours are not.
        if (!item || (item.kind !== "menu_item" && item.kind !== "service")) return false;
        return (await setItemAvailable(tx, id, available)).ok;
      });
      return backToMenu(c, kind, done ? (available ? "shown" : "hidden") : "not_found");
    },
  );

  app.get("/menu/new", requireStaff(deps), requireCan("edit_menu"), async (c) => {
    const staff = c.get("staff");
    const kind = c.req.query("kind");
    if (!isEditableKind(kind)) return c.redirect("/owner/menu", 303);
    const client = await withTenant(deps.db, staff.clientId, (tx) =>
      getClientProfile(tx, staff.clientId),
    );
    return c.html(
      layout({
        title: "Add",
        role: staff.role,
        email: staff.email,
        current: "/owner/menu",
        body: itemFormBody({
          kind,
          values: emptyItemForm(),
          errors: {},
          action: `/owner/menu/new?kind=${kind}`,
          editing: false,
          currency: client.currency,
        }),
      }),
    );
  });

  app.post("/menu/new", requireStaff(deps), requireCan("edit_menu"), async (c) => {
    const staff = c.get("staff");
    const kind = c.req.query("kind");
    if (!isEditableKind(kind)) return c.redirect("/owner/menu", 303);
    const form = textFields(await c.req.parseBody().catch(() => ({})));
    const checked = validateItemForm(kind, form);

    const client = await withTenant(deps.db, staff.clientId, (tx) =>
      getClientProfile(tx, staff.clientId),
    );
    const again = (errors: Record<string, string>) =>
      c.html(
        layout({
          title: "Add",
          role: staff.role,
          email: staff.email,
          current: "/owner/menu",
          body: itemFormBody({
            kind,
            values: rawValues(form),
            errors,
            action: `/owner/menu/new?kind=${kind}`,
            editing: false,
            currency: client.currency,
          }),
        }),
        422,
      );
    if (!checked.ok) return again(checked.errors);

    const result = await withTenant(deps.db, staff.clientId, (tx) =>
      createItem(tx, staff.clientId, checked.value),
    );
    if (!result.ok) return again({ name: "You already have one with this name." });
    return backToMenu(c, kind, "created");
  });

  app.get("/menu/hours", requireStaff(deps), requireCan("edit_menu"), async (c) => {
    const staff = c.get("staff");
    const hours = await withTenant(deps.db, staff.clientId, (tx) => getHours(tx));
    return c.html(
      layout({
        title: "Opening hours",
        role: staff.role,
        email: staff.email,
        current: "/owner/menu",
        body: hoursFormBody({
          values: hoursFormValues(parseWeeklyHours(hours?.data)),
          errors: {},
        }),
      }),
    );
  });

  app.post("/menu/hours", requireStaff(deps), requireCan("edit_menu"), async (c) => {
    const staff = c.get("staff");
    const form = textFields(await c.req.parseBody().catch(() => ({})));
    const checked = validateHoursForm(form);
    if (!checked.ok) {
      return c.html(
        layout({
          title: "Opening hours",
          role: staff.role,
          email: staff.email,
          current: "/owner/menu",
          body: hoursFormBody({ values: form, errors: checked.errors }),
        }),
        422,
      );
    }
    await withTenant(deps.db, staff.clientId, (tx) =>
      saveHours(tx, staff.clientId, {
        week: checked.week,
        description: describeWeeklyHours(checked.week),
      }),
    );
    return backToMenu(c, "hours", "hours_saved");
  });

  app.get("/menu/:id/edit", requireStaff(deps), requireCan("edit_menu"), async (c) => {
    const staff = c.get("staff");
    const id = c.req.param("id");
    if (!UUID.test(id)) return c.text("Not found", 404);
    const { item, client } = await withTenant(deps.db, staff.clientId, async (tx) => ({
      item: await getItem(tx, id),
      client: await getClientProfile(tx, staff.clientId),
    }));
    if (!item || !isEditableKind(item.kind)) return c.text("Not found", 404);
    return c.html(
      layout({
        title: "Edit",
        role: staff.role,
        email: staff.email,
        current: "/owner/menu",
        body: itemFormBody({
          kind: item.kind,
          values: formValuesFor(item),
          errors: {},
          action: `/owner/menu/${id}/edit`,
          editing: true,
          currency: client.currency,
        }),
      }),
    );
  });

  app.post("/menu/:id/edit", requireStaff(deps), requireCan("edit_menu"), async (c) => {
    const staff = c.get("staff");
    const id = c.req.param("id");
    if (!UUID.test(id)) return c.text("Not found", 404);
    const form = textFields(await c.req.parseBody().catch(() => ({})));

    const { item, client } = await withTenant(deps.db, staff.clientId, async (tx) => ({
      item: await getItem(tx, id),
      client: await getClientProfile(tx, staff.clientId),
    }));
    if (!item || !isEditableKind(item.kind)) return c.text("Not found", 404);
    const kind = item.kind;

    const again = (errors: Record<string, string>) =>
      c.html(
        layout({
          title: "Edit",
          role: staff.role,
          email: staff.email,
          current: "/owner/menu",
          body: itemFormBody({
            kind,
            values: rawValues(form),
            errors,
            action: `/owner/menu/${id}/edit`,
            editing: true,
            currency: client.currency,
          }),
        }),
        422,
      );

    const checked = validateItemForm(kind, form);
    if (!checked.ok) return again(checked.errors);
    const result = await withTenant(deps.db, staff.clientId, (tx) =>
      updateItem(tx, id, checked.value),
    );
    if (!result.ok) {
      return result.error === "duplicate_name"
        ? again({ name: "You already have one with this name." })
        : c.text("Not found", 404);
    }
    return backToMenu(c, kind, "updated");
  });

  // ---------------------------------------------------------------- settings (owner only)

  const backToSettings = (c: Context, code: SettingsNoticeCode, anchor = "") =>
    c.redirect(`/owner/settings?msg=${code}${anchor}`, 303);

  /** Renders the Settings page, optionally with a form that failed and what was typed in it. */
  const renderSettings = async (
    c: Context<OwnerEnv>,
    opts: { notice?: SettingsNoticeCode; redo?: SettingsRedo } = {},
    status: 200 | 422 = 200,
  ) => {
    const staff = c.get("staff");
    const { client, team, supportLog } = await withTenant(deps.db, staff.clientId, async (tx) => ({
      client: await getClientProfile(tx, staff.clientId),
      team: await listStaff(tx),
      supportLog: await listSupportActivity(tx, 30),
    }));
    return c.html(
      layout({
        title: "Settings",
        role: staff.role,
        email: staff.email,
        current: "/owner/settings",
        body: settingsBody({
          business: {
            name: client.name,
            timezone: client.timezone,
            defaultLanguage: client.defaultLanguage,
            currency: client.currency,
          },
          alerts: parseAlertPrefs(client.settings),
          staff: team,
          supportLog,
          myStaffId: staff.staffId,
          now: clockNow(),
          notice: opts.notice,
          redo: opts.redo,
        }),
      }),
      status,
    );
  };

  // ---------------------------------------------------------------- WhatsApp connection

  app.get("/embedded-signup.js", (c) => {
    c.header("Content-Type", "text/javascript; charset=utf-8");
    return c.body(EMBEDDED_SIGNUP_SCRIPT);
  });

  app.get("/settings/whatsapp", requireStaff(deps), requireCan("edit_settings"), async (c) => {
    const staff = c.get("staff");
    const connections = await withTenant(deps.db, staff.clientId, (tx) => listPhoneConnections(tx));
    const setup = deps.whatsappSetup;
    // Meta's own scripts and windows are allowed on this one page, and only when the button shows.
    if (setup?.signup) setPageCsp(c, SIGNUP_PAGE_CSP);
    const msg = c.req.query("msg");
    return c.html(
      layout({
        title: "WhatsApp",
        role: staff.role,
        email: staff.email,
        current: "/owner/settings",
        body: whatsappBody({
          connections,
          signup: setup?.signup,
          canConnect: !!setup,
          notice: isWhatsappNotice(msg) ? msg : undefined,
        }),
      }),
    );
  });

  /** The business's own alert number, used to send Meta's sample message once connected. */
  const alertNumber = (clientId: string) =>
    withTenant(
      deps.db,
      clientId,
      async (tx) => parseAlertPrefs((await getClientProfile(tx, clientId)).settings).phone,
    );

  // Called by the Embedded Signup script with what Meta returned. Answers with JSON for the script.
  app.post(
    "/settings/whatsapp/connect",
    requireStaff(deps),
    requireCan("edit_settings"),
    async (c) => {
      const staff = c.get("staff");
      const setup = deps.whatsappSetup;
      if (!setup) {
        return c.json({ ok: false, message: "Connecting a number is not switched on yet." }, 501);
      }
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      const text = (v: unknown) => (typeof v === "string" ? v : "");
      const result = await connectWhatsApp(setup.connect, {
        clientId: staff.clientId,
        code: text(body?.code),
        wabaId: text(body?.wabaId),
        phoneNumberId: text(body?.phoneNumberId),
        testRecipient: await alertNumber(staff.clientId),
      });
      if (!result.ok) return c.json({ ok: false, message: result.message }, 422);
      const test =
        result.testMessage === "sent"
          ? " A test message was sent to your alert number."
          : result.testMessage === "failed"
            ? " The test message could not be sent, but the number is connected."
            : "";
      return c.json({
        ok: true,
        message: `${result.displayNumber} is connected.${test}`,
        testMessage: result.testMessage,
      });
    },
  );

  app.post(
    "/settings/whatsapp/:id/retry",
    requireStaff(deps),
    requireCan("edit_settings"),
    async (c) => {
      const staff = c.get("staff");
      const id = c.req.param("id");
      const back = (code: string) => c.redirect(`/owner/settings/whatsapp?msg=${code}`, 303);
      if (!UUID.test(id)) return c.text("Not found", 404);
      if (!deps.whatsappSetup) return back("not_set_up");
      const result = await resumeConnection(deps.whatsappSetup.connect, {
        clientId: staff.clientId,
        connectionId: id,
        testRecipient: await alertNumber(staff.clientId),
      });
      if (result.ok) return back("retried");
      return back(result.connectionId ? "retry_failed" : "retry_unavailable");
    },
  );

  app.get("/settings", requireStaff(deps), requireCan("edit_settings"), (c) => {
    const msg = c.req.query("msg");
    return renderSettings(c, { notice: isSettingsNotice(msg) ? msg : undefined });
  });

  app.post("/settings/business", requireStaff(deps), requireCan("edit_settings"), async (c) => {
    const staff = c.get("staff");
    const form = textFields(await c.req.parseBody().catch(() => ({})));
    const checked = validateBusinessForm(form);
    if (!checked.ok) {
      return renderSettings(
        c,
        { redo: { section: "business", values: form, errors: checked.errors } },
        422,
      );
    }
    await withTenant(deps.db, staff.clientId, (tx) =>
      updateBusiness(tx, staff.clientId, checked.value),
    );
    return backToSettings(c, "business_saved");
  });

  app.post("/settings/alerts", requireStaff(deps), requireCan("edit_settings"), async (c) => {
    const staff = c.get("staff");
    const form = textFields(await c.req.parseBody().catch(() => ({})));
    const checked = validateAlertForm(form);
    if (!checked.ok) {
      return renderSettings(
        c,
        { redo: { section: "alerts", values: form, errors: checked.errors } },
        422,
      );
    }
    await withTenant(deps.db, staff.clientId, (tx) =>
      saveAlertPreferences(tx, staff.clientId, checked.value),
    );
    return backToSettings(c, "alerts_saved");
  });

  app.post("/settings/staff", requireStaff(deps), requireCan("manage_staff"), async (c) => {
    const staff = c.get("staff");
    const form = textFields(await c.req.parseBody().catch(() => ({})));
    const checked = validateNewStaffForm(form);
    const redo = (errors: Record<string, string>): SettingsRedo => ({
      section: "staff",
      // Never send a typed password back into the page.
      values: { ...form, password: "" },
      errors,
    });
    if (!checked.ok) return renderSettings(c, { redo: redo(checked.errors) }, 422);

    const passwordHash = await hashPassword(checked.value.password);
    const result = await withTenant(deps.db, staff.clientId, (tx) =>
      addStaff(tx, staff.clientId, {
        email: checked.value.email,
        role: checked.value.role,
        passwordHash,
      }),
    );
    // The same wording whichever business holds the email, so this cannot be used to find out.
    if (!result.ok) {
      return renderSettings(c, { redo: redo({ email: "That email cannot be used." }) }, 422);
    }
    return backToSettings(c, "staff_added", "#staff");
  });

  app.post(
    "/settings/staff/:id/role",
    requireStaff(deps),
    requireCan("manage_staff"),
    async (c) => {
      const staff = c.get("staff");
      const id = c.req.param("id");
      const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
      if (!UUID.test(id) || (form.role !== "owner" && form.role !== "staff")) {
        return backToSettings(c, "not_found", "#staff");
      }
      const role = form.role;
      const result = await withTenant(deps.db, staff.clientId, (tx) =>
        changeStaffRole(tx, { id, role, actingStaffId: staff.staffId }),
      );
      return backToSettings(c, result.ok ? "role_changed" : result.error, "#staff");
    },
  );

  app.post(
    "/settings/staff/:id/remove",
    requireStaff(deps),
    requireCan("manage_staff"),
    async (c) => {
      const staff = c.get("staff");
      const id = c.req.param("id");
      if (!UUID.test(id)) return backToSettings(c, "not_found", "#staff");
      const result = await withTenant(deps.db, staff.clientId, (tx) =>
        removeStaff(tx, { id, actingStaffId: staff.staffId }),
      );
      return backToSettings(c, result.ok ? "staff_removed" : result.error, "#staff");
    },
  );

  app.post(
    "/settings/staff/:id/password",
    requireStaff(deps),
    requireCan("manage_staff"),
    async (c) => {
      const staff = c.get("staff");
      const id = c.req.param("id");
      const form = textFields(await c.req.parseBody().catch(() => ({})));
      if (!UUID.test(id) || id === staff.staffId) return backToSettings(c, "not_found", "#staff");
      if (validatePassword(form.password ?? ""))
        return backToSettings(c, "weak_password", "#staff");

      const passwordHash = await hashPassword(form.password!);
      const result = await withTenant(deps.db, staff.clientId, (tx) =>
        setStaffPassword(tx, { id, passwordHash }),
      );
      return backToSettings(c, result.ok ? "password_reset" : "not_found", "#staff");
    },
  );

  // ---------------------------------------------------------------- your own account (everyone)

  const backToAccount = (c: Context, code: AccountNoticeCode) =>
    c.redirect(`/owner/account?msg=${code}`, 303);

  app.get("/account", requireStaff(deps), (c) => {
    const staff = c.get("staff");
    const msg = c.req.query("msg");
    return c.html(
      layout({
        title: "Account",
        role: staff.role,
        email: staff.email,
        current: "/owner/account",
        body: accountBody({
          email: staff.email,
          role: staff.role,
          notice: isAccountNotice(msg) ? msg : undefined,
        }),
      }),
    );
  });

  app.post("/account/password", requireStaff(deps), async (c) => {
    const staff = c.get("staff");
    const form = textFields(await c.req.parseBody().catch(() => ({})));
    const next = form.next ?? "";
    if (next !== (form.again ?? "")) return backToAccount(c, "mismatch");
    if (validatePassword(next)) return backToAccount(c, "weak");

    const check = await checkCurrentPassword(deps, {
      email: staff.email,
      password: (form.current ?? "").slice(0, 128),
    });
    if (check !== "ok") return backToAccount(c, "wrong_current");

    const passwordHash = await hashPassword(next);
    // Other devices are logged out; this browser stays logged in.
    await withTenant(deps.db, staff.clientId, (tx) =>
      setStaffPassword(tx, {
        id: staff.staffId,
        passwordHash,
        keepSessionHash: hashSessionToken(getCookie(c, SESSION_COOKIE) ?? ""),
      }),
    );
    return backToAccount(c, "changed");
  });

  return app;
}

/** What the owner typed, handed back to the form so nothing is lost when there is an error. */
function rawValues(form: Record<string, string>): ItemFormValues {
  return {
    name: form.name ?? "",
    description: form.description ?? "",
    price: form.price ?? "",
    duration: form.duration ?? "",
    buffer: form.buffer ?? "",
    aliases: form.aliases ?? "",
    available: form.available === "on" || form.available === "true",
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
