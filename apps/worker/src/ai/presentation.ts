import {
  confirmationButtons,
  detectLanguage,
  interactiveToText,
  menuList,
  type Interactive,
} from "@app/core";

/**
 * How the final reply should look. A tool decides this during the turn (a summary was asked
 * for confirmation, a menu was shown); the code then builds the actual buttons or list. The
 * model never writes WhatsApp payloads, so it cannot produce a malformed one.
 */
export type Presentation =
  | {
      kind: "confirm";
      /** What is being confirmed; an order if not said. */ subject?: "order" | "booking";
    }
  | {
      kind: "menu";
      items: {
        itemId: string;
        name: string;
        priceMinor: number | null;
        description: string | null;
      }[];
    };

export type PresentationHolder = {
  set(p: Presentation): void;
  get(): Presentation | null;
};

export function createPresentation(): PresentationHolder {
  let current: Presentation | null = null;
  return {
    set: (p) => {
      current = p;
    },
    get: () => current,
  };
}

export type OutgoingReply = {
  /** Plain text. For buttons and lists it also lists the options, as a fallback. */
  body: string;
  interactive?: Interactive;
};

type Lang = "urdu" | "roman_urdu" | "english";

/** Picks the language for button labels from the customer's last message. */
export function pickLanguage(customerText: string, businessDefault: string): Lang {
  const detected = detectLanguage(customerText);
  if (detected === "urdu" || detected === "roman_urdu" || detected === "english") return detected;
  return businessDefault === "en" ? "english" : "roman_urdu";
}

/** Turns the model's text plus the chosen presentation into what is queued for sending. */
export function buildOutgoing(
  text: string,
  presentation: Presentation | null,
  opts: { language: Lang; currency: string },
): OutgoingReply {
  if (!presentation) return { body: text };

  if (presentation.kind === "confirm") {
    const interactive = confirmationButtons(text, opts.language, presentation.subject);
    return { body: interactiveToText(interactive), interactive };
  }

  const interactive = menuList(
    text,
    presentation.items.map((i) => ({
      id: i.itemId,
      name: i.name,
      priceMinor: i.priceMinor,
      description: i.description,
    })),
    opts.currency,
    opts.language,
  );
  return { body: interactiveToText(interactive), interactive };
}
