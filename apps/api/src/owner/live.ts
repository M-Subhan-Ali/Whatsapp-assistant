/**
 * The small script that keeps a dashboard screen fresh. It is served from our own address
 * (the page's security policy only allows scripts from there) and works like this:
 *
 * - every few seconds, while the tab is visible, it asks /owner/pulse for the business's
 *   change marker;
 * - if the marker differs from the one the page was drawn with, it fetches the same page again
 *   and swaps in the new <main>;
 * - it never swaps while someone is typing or has typed something unsent, so a reply being
 *   written is never lost;
 * - if the login has expired it reloads, which lands on the login page.
 */
export const LIVE_SCRIPT = `(() => {
  const main = document.querySelector("main[data-live]");
  if (!main) return;
  let marker = main.getAttribute("data-live");
  let busy = false;

  const typing = () => {
    const el = document.activeElement;
    return !!el && main.contains(el) && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
  };
  const unsent = () =>
    Array.from(main.querySelectorAll("textarea, input")).some((el) => {
      if (el.type === "hidden" || el.type === "submit" || el.type === "button") return false;
      if (el.type === "checkbox" || el.type === "radio") return el.checked !== el.defaultChecked;
      return el.value !== el.defaultValue;
    });

  async function check() {
    if (busy || document.hidden) return;
    busy = true;
    try {
      const pulse = await fetch("/owner/pulse", {
        credentials: "same-origin",
        headers: { accept: "application/json" },
      });
      if (pulse.redirected) return location.reload();
      if (!pulse.ok) return;
      const next = (await pulse.json()).marker;
      if (next === marker || typing() || unsent()) return;

      const page = await fetch(location.href, { credentials: "same-origin" });
      if (!page.ok || page.redirected) return;
      const doc = new DOMParser().parseFromString(await page.text(), "text/html");
      const fresh = doc.querySelector("main[data-live]");
      if (!fresh) return;
      main.innerHTML = fresh.innerHTML;
      marker = fresh.getAttribute("data-live");
    } catch (e) {
      // Offline or a hiccup: try again at the next tick.
    } finally {
      busy = false;
    }
  }

  setInterval(check, 5000);
  document.addEventListener("visibilitychange", check);
})();
`;
