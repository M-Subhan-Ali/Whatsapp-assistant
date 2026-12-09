import type { KnowledgeInput } from "./knowledge.ts";

/** Demo business used for development, evals and sales demos. Prices in paisa (PKR x 100). */
export const DEMO_CLIENT = {
  name: "Karachi Bites",
  slug: "karachi-bites",
  businessType: "restaurant",
  timezone: "Asia/Karachi",
  defaultLanguage: "ur",
  currency: "PKR",
} as const;

const rs = (rupees: number) => rupees * 100;

export const DEMO_KNOWLEDGE: KnowledgeInput[] = [
  {
    kind: "menu_item",
    name: "Chicken Biryani",
    description: "Single plate, with raita",
    priceMinor: rs(450),
    data: { category: "rice", aliases: ["biryani", "murghi biryani"] },
  },
  {
    kind: "menu_item",
    name: "Beef Biryani",
    description: "Single plate, with raita",
    priceMinor: rs(550),
    data: { category: "rice", aliases: ["gosht biryani"] },
  },
  {
    kind: "menu_item",
    name: "Chicken Karahi (Half)",
    description: "Serves 2, with 2 naan",
    priceMinor: rs(1400),
    data: { category: "mains", aliases: ["karahi"] },
  },
  {
    kind: "menu_item",
    name: "Chicken Karahi (Full)",
    description: "Serves 4, with 4 naan",
    priceMinor: rs(2600),
    data: { category: "mains", aliases: ["karahi"] },
  },
  {
    kind: "menu_item",
    name: "Seekh Kabab (4 pcs)",
    description: "Beef seekh kabab with chutney",
    priceMinor: rs(700),
    data: { category: "bbq", aliases: ["seekh", "kabab"] },
  },
  {
    kind: "menu_item",
    name: "Chicken Tikka (Leg)",
    description: "Charcoal grilled",
    priceMinor: rs(450),
    data: { category: "bbq", aliases: ["tikka"] },
  },
  {
    kind: "menu_item",
    name: "Naan",
    priceMinor: rs(40),
    data: { category: "bread", aliases: ["roti naan"] },
  },
  { kind: "menu_item", name: "Raita", priceMinor: rs(80), data: { category: "sides" } },
  {
    kind: "menu_item",
    name: "Soft Drink (345ml)",
    description: "Coke, Sprite or Fanta",
    priceMinor: rs(100),
    data: { category: "drinks", aliases: ["coke", "sprite", "fanta", "cold drink"] },
  },
  {
    kind: "menu_item",
    name: "Mineral Water",
    priceMinor: rs(80),
    data: { category: "drinks", aliases: ["pani", "water"] },
  },
  {
    kind: "menu_item",
    name: "Gulab Jamun (2 pcs)",
    priceMinor: rs(200),
    data: { category: "dessert" },
  },
  { kind: "menu_item", name: "Kheer", priceMinor: rs(220), data: { category: "dessert" } },

  {
    kind: "hours",
    name: "Opening hours",
    description: "Open every day from 12:00 to 23:30. Friday opens at 14:30 after Jumma.",
    data: {
      week: {
        mon: ["12:00", "23:30"],
        tue: ["12:00", "23:30"],
        wed: ["12:00", "23:30"],
        thu: ["12:00", "23:30"],
        fri: ["14:30", "23:30"],
        sat: ["12:00", "23:30"],
        sun: ["12:00", "23:30"],
      },
    },
  },

  {
    kind: "policy",
    name: "Delivery",
    description:
      "Delivery within 6 km of Clifton Block 5. Delivery fee Rs 150. Free delivery above Rs 2,500. Usually 40 to 60 minutes.",
  },
  {
    kind: "policy",
    name: "Payment",
    description: "Cash on delivery or bank transfer. We do not take card payments on delivery.",
  },
  {
    kind: "policy",
    name: "Refunds and complaints",
    description:
      "If an order is wrong or late, the owner handles it personally. The assistant must not promise refunds.",
  },
  { kind: "policy", name: "Minimum order", description: "Minimum order for delivery is Rs 800." },

  { kind: "faq", name: "Halal", description: "All meat is halal." },
  {
    kind: "faq",
    name: "Location",
    description: "Shop 12, Block 5, Clifton, Karachi. Dine-in and takeaway are also available.",
  },
  {
    kind: "faq",
    name: "Bulk and event orders",
    description: "Orders for 20 or more people need 24 hours notice and are handled by the owner.",
  },
];
