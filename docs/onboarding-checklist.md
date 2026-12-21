# Onboarding a new business

Use this for every new business, in order. The **Onboarding** screen in the admin site
(`/admin/onboarding`) checks the technical steps automatically and shows what is still missing.
The steps marked **(manual)** cannot be checked by the platform, so tick them off here.

Nothing in this file is secret. Do not write passwords, tokens or customers' details in it.

## 1. Before anything is built (manual)

- [ ] **Agreement signed.** For a pilot: free for 2 to 4 weeks, price afterwards, in writing.
- [ ] **The owner's details noted:** who decides, who answers the phone, the owner's own WhatsApp
      number (alerts go there), and any staff who should get a dashboard login.
- [ ] **The WhatsApp number to use is decided.** It must be a number that is not in use on the
      ordinary WhatsApp or WhatsApp Business app, or one the owner is willing to move. Moving a
      number to the API means it stops working in the phone app.
- [ ] **Meta business verification** of the business is started. It can take days, so start first.
- [ ] **The business's content is collected:**
  - the menu, with prices and the nicknames customers use (for example "biryani" and "murghi
    biryani");
  - services with how long each takes, if they take bookings;
  - opening hours for each day of the week;
  - delivery, payment, refund and other policies, and the questions customers ask most;
  - how orders should be handled out of hours (answer questions only, or take orders).

## 2. Meta approvals (manual)

- [ ] **Display name approved** by Meta.
- [ ] **Message templates approved**, in every language the business uses. The exact names and
      texts are in the code, so what is approved matches what is sent:
  - owner alerts: `packages/core/src/owner-alert-templates.ts` (new order, handoff, daily summary);
  - booking reminders: `packages/core/src/booking-reminder-templates.ts`.
  - Have a native speaker read the Urdu wording before submitting it.
- [ ] **Meta's current rate card** for the country is saved, and the rates are set in
      `WHATSAPP_RATES_USD` so the Usage screen can show what messages cost.

## 3. Set up on the platform

Each step shows up on the Onboarding screen. Commands run on the server.

1. **Create the business.**
   `pnpm --filter @app/api create-client <slug> "<Business name>" <type> [timezone] [language] [daily-limit-usd]`
   For example `create-client biryani-house "Biryani House" restaurant Asia/Karachi ur 5`.
2. **Give the owner a login.**
   `echo "<password>" | pnpm --filter @app/api create-staff <slug> <owner-email> owner`
   The owner can add their own staff from Settings.
3. **Connect the business's WhatsApp number.** The owner logs in and opens Settings, then WhatsApp,
   and presses **Connect with Meta**. They sign in with Meta and choose their business's number in
   Meta's window. The dashboard then finishes the connection by itself: it gets the number's access
   token (stored encrypted), tells Meta to send this business's messages to us, registers the
   number, and sends Meta's sample message to the owner's alert number if one is set. The number
   then shows as Connected on that page, and on the admin Clients and Onboarding screens.
   - If a step fails, the page says which and shows **Try again**. That retries from the saved
     token and does not need Meta's window again.
   - The button only appears once the Meta app is set up (`WHATSAPP_MODE=cloud`, `META_APP_ID`,
     `META_ES_CONFIG_ID` and `ENCRYPTION_KEY`). Until then the page says connecting is not
     switched on.
4. **Set a daily AI limit** if it was not set when the business was created.
   `pnpm --filter @app/api set-daily-limit <slug> <dollars>` (for example `5`). The platform warns
   at 80% of the limit and pauses AI replies at 100% until midnight, business time.
5. **The owner (or you, with them) enters the business's content** in the dashboard: Menu
   (items, services, opening hours, policies, questions).
6. **Settings:** the owner's alert number, the business's language and timezone, and which alerts
   to receive.

## 4. Test it with the owner

- [ ] **Send a test message** from a phone to the business's number. It appears in Chats, and the
      assistant answers in the customer's language.
- [ ] **Place a test order** end to end, confirming it with a tapped Yes. It appears in Orders.
- [ ] **The owner got an alert** on their phone for that order. If not, check the alert number in
      Settings and that the templates are approved.
- [ ] **Try a handoff:** ask for a person. The chat appears in Handoffs and the assistant goes
      quiet. The owner takes over, replies, then hands the chat back.
- [ ] **A voice note** is understood (or the customer is asked to type, if speech is off).
- [ ] **Bookings**, if the business takes them: book a service, confirm it, see it in Bookings, and
      cancel it.
- [ ] **Something it should not know:** ask for a price that is not on the menu. It must not
      invent one.
- [ ] On the Onboarding screen, every required step shows done and **Ready to go live**. On the
      Health screen the business shows **OK**.

## 5. Train the owner (manual)

- [ ] How to take over a chat and give it back.
- [ ] How to change a price or mark something sold out. Changes apply to the very next message.
- [ ] How to move an order along, and what the order alerts look like.
- [ ] How to cancel a booking. The customer is not told automatically, so message them from Chats.
- [ ] Who to contact, and when, if something looks wrong.

## 6. Go live and the first week (manual)

- [ ] The number is switched to the live assistant, and the owner knows the exact time.
- [ ] **Read the conversations every day** for the first week. Note every wrong answer.
- [ ] Turn each real failure into a test case, and fix the most common ones weekly.
- [ ] Check the **Usage and cost** and **Health** screens daily: nothing failing to send, spend
      well under the daily limit, and the cost per chat in line with what was quoted.
- [ ] After two to four weeks, review the results with the owner (the Results screen has chats
      handled, orders captured, reply time and handoff rate) and agree what happens next.

## Privacy reminders

- The platform admin cannot read a business's messages, customers or orders, by design. If you
  need to see a chat to help, ask the owner to grant support access to that one chat for a limited
  time. Every look is recorded and the owner can see the log.
- Do not copy customers' messages into this checklist, chat apps or email.
