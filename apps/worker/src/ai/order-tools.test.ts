import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { MockLanguageModelV4 } from "ai/test";
import {
  clients,
  conversations,
  createDb,
  customers,
  DEMO_KNOWLEDGE,
  importKnowledge,
  messages,
  phoneNumbers,
  withTenant,
} from "@app/db";
import { runAiTurn } from "./run-turn.ts";
import { createOrderTools } from "./order-tools.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
let clientId: string;
let conversationId: string;
let tools: ReturnType<typeof createOrderTools>;

before(async () => {
  const [c] = await db
    .insert(clients)
    .values({ name: "Tools", slug: `tools-${run}`, businessType: "test" })
    .returning({ id: clients.id });
  clientId = c!.id;
  const [p] = await db
    .insert(phoneNumbers)
    .values({ clientId, waPhoneNumberId: `wa-tools-${run}`, displayNumber: "+920000000010" })
    .returning({ id: phoneNumbers.id });
  const [cu] = await db
    .insert(customers)
    .values({ clientId, waId: "923001114444" })
    .returning({ id: customers.id });
  const [cv] = await db
    .insert(conversations)
    .values({ clientId, customerId: cu!.id, phoneNumberId: p!.id })
    .returning({ id: conversations.id });
  conversationId = cv!.id;
  await withTenant(db, clientId, (tx) => importKnowledge(tx, clientId, DEMO_KNOWLEDGE));
  tools = createOrderTools({ db, clientId, conversationId, currency: "PKR" });
});

after(async () => {
  await db.delete(clients).where(eq(clients.id, clientId));
  await sql.end();
});

const opts = { toolCallId: "t", messages: [] };
// The SDK types `execute` as optional and possibly streaming; ours always returns one value.
type Reply = {
  ok: boolean;
  error: string;
  confirmed: boolean;
  orderId: string;
  results: { itemId: string; name: string; price: string | null }[];
  order: {
    state: string;
    total: string;
    items: { name: string; qty: number; unitPrice: string; lineTotal: string }[];
  };
};
type Execute = (input: object, options: object) => Promise<Reply>;
const call = (name: keyof typeof tools, input: object): Promise<Reply> =>
  (tools[name].execute as unknown as Execute)(input, opts);

test("search_menu returns prices already formatted", async () => {
  const res = await call("search_menu", { query: "biryani" });
  assert.equal(res.ok, true);
  assert.equal(res.results[0]!.name, "Chicken Biryani");
  assert.equal(res.results[0]!.price, "Rs 450");
  assert.match(res.results[0]!.itemId, /^[0-9a-f-]{36}$/);
});

test("update_order_draft adds items and returns the total from the database", async () => {
  const [biryani] = (await call("search_menu", { query: "chicken biryani" })).results;
  const [naan] = (await call("search_menu", { query: "naan" })).results;
  const res = await call("update_order_draft", {
    changes: [
      { action: "add", itemId: biryani!.itemId, qty: 2 },
      { action: "add", itemId: naan!.itemId, qty: 4 },
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(res.order.total, "Rs 1,060");
  assert.equal(res.order.state, "building_order");
  assert.deepEqual(res.order.items[0], {
    name: "Chicken Biryani",
    qty: 2,
    unitPrice: "Rs 450",
    lineTotal: "Rs 900",
  });
});

test("get_order_summary matches the draft", async () => {
  const res = await call("get_order_summary", {});
  assert.equal(res.order.total, "Rs 1,060");
  assert.equal(res.order.items.length, 2);
});

test("a fixable mistake comes back as a message, not an exception", async () => {
  const res = await call("update_order_draft", {
    changes: [{ action: "add", itemId: "00000000-0000-4000-8000-000000000000", qty: 1 }],
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /not on the menu/);
});

test("the model can drive the tools through a real tool loop", async () => {
  const [karahi] = (await call("search_menu", { query: "karahi half" })).results;
  let step = 0;
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      step += 1;
      const usage = {
        inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 1, text: 1, reasoning: undefined },
      };
      if (step === 1) {
        return {
          content: [
            {
              type: "tool-call" as const,
              toolCallId: "a",
              toolName: "update_order_draft",
              input: JSON.stringify({
                changes: [{ action: "add", itemId: karahi!.itemId, qty: 1 }],
              }),
            },
          ],
          finishReason: { unified: "tool-calls", raw: undefined } as const,
          usage,
          warnings: [],
        };
      }
      return {
        content: [{ type: "text" as const, text: "Added karahi." }],
        finishReason: { unified: "stop", raw: undefined } as const,
        usage,
        warnings: [],
      };
    },
  });

  const res = await runAiTurn({
    model,
    staticBlock: "S",
    dynamicBlock: "D",
    history: [{ role: "user", content: "ek karahi bhi" }],
    tools,
  });
  assert.equal(res.ok && res.text, "Added karahi.");
  const summary = await call("get_order_summary", {});
  assert.ok(summary.order.items.some((i: { name: string }) => i.name === "Chicken Karahi (Half)"));
  assert.equal(summary.order.total, "Rs 2,460");
});

test("the tool schema rejects bad input before it reaches the database", async () => {
  const schema = tools.update_order_draft.inputSchema as unknown as {
    safeParse(v: unknown): { success: boolean };
  };
  const bad = [
    { changes: [] },
    { changes: [{ action: "add", itemId: "not-a-uuid", qty: 1 }] },
    { changes: [{ action: "add", itemId: "00000000-0000-4000-8000-000000000000", qty: 0 }] },
    { changes: [{ action: "delete", itemId: "00000000-0000-4000-8000-000000000000" }] },
  ];
  for (const input of bad) assert.equal(schema.safeParse(input).success, false);
});

let msgNo = 0;
/** Real time moves a little between steps, so message times are strictly increasing. */
const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
const customerSays = async (body: string) => {
  await pause();
  msgNo += 1;
  await db.insert(messages).values({
    clientId,
    conversationId,
    direction: "inbound",
    body,
    waMessageId: `wamid.tools.${run}.${msgNo}`,
    createdAt: new Date(),
  });
};
/** The bot's reply that shows the customer the order summary. */
const botShowsSummary = async () => {
  await pause();
  await db.insert(messages).values({
    clientId,
    conversationId,
    direction: "outbound",
    body: "Total Rs 2,460. Confirm?",
    createdAt: new Date(),
  });
};

test("confirm_order is refused until the summary was requested", async () => {
  await customerSays("yes");
  const res = await call("confirm_order", {});
  assert.equal(res.ok, false);
  assert.match(res.error, /cannot confirm/);
});

test("request_confirmation then a non-yes message does not place the order", async () => {
  await pause();
  const req = await call("request_confirmation", {});
  assert.equal(req.order.state, "awaiting_confirmation");
  await botShowsSummary();
  await customerSays("kitna time lagega?");
  const res = await call("confirm_order", {});
  assert.equal(res.ok, false);
  assert.match(res.error, /explicit yes/);
});

test("an explicit yes places the order, and repeating it is harmless", async () => {
  await customerSays("ji haan");
  const first = await call("confirm_order", {});
  assert.equal(first.ok, true);
  assert.equal(first.confirmed, true);
  assert.equal(first.order.total, "Rs 2,460");
  const again = await call("confirm_order", {});
  assert.equal(again.orderId, first.orderId);
});
