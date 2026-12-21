import {
  MetaOnboardingError,
  generateRegistrationPin,
  type Logger,
  type MetaOnboardingClient,
  type OnboardingStep,
  type SecretBox,
  type WhatsAppClient,
} from "@app/core";
import {
  findNumberOwner,
  getConnectionSecrets,
  saveConnectionStart,
  setConnectionStatus,
  withTenant,
  type Db,
} from "@app/db";

/**
 * Connecting a business's own WhatsApp number after they finish Meta's Embedded Signup pop-up.
 *
 * The one-time code Meta gives us can be used once, so the order matters: swap it for a token and
 * read the number first (if either fails, nothing is saved and the owner just starts again), then
 * SAVE the token and PIN encrypted, and only then do the steps that can fail halfway (subscribe
 * the app, register the number). If one of those fails, the connection is marked failed with the
 * reason, and it can be retried from the saved token without a new code.
 */

export type ConnectDeps = {
  db: Db;
  meta: MetaOnboardingClient;
  /** Used only for the test message. */
  whatsapp: WhatsAppClient;
  secretBox: SecretBox;
  log: Logger;
  /** For tests: the registration PIN to use. */
  newPin?: () => string;
};

export type TestMessage = "sent" | "skipped" | "failed";

export type ConnectResult =
  | { ok: true; connectionId: string; displayNumber: string; testMessage: TestMessage }
  | {
      ok: false;
      /** Plain words for the owner. Never contains a token, a code or Meta's own error text. */
      message: string;
      /** Trying again soon could work (Meta was busy or unreachable). */
      retryable: boolean;
      /** Set when the number was saved, so the failed step can be retried without a new code. */
      connectionId?: string;
    };

/** Meta's ids are long numbers. Anything else is refused before it goes near Meta or the database. */
const ID = /^\d{5,30}$/;
const MAX_CODE = 512;

/** Meta's built-in sample message, which every WhatsApp business account already has. */
export const TEST_TEMPLATE = { name: "hello_world", language: "en_US" } as const;

const STEP_FAILED: Record<OnboardingStep, string> = {
  exchange_code:
    "Meta did not accept the sign-in. It may have expired. Please start the connection again.",
  number_details:
    "Meta would not share the details of that number. Please start the connection again.",
  subscribe_app: "Meta would not connect this service to your WhatsApp account.",
  register_number: "Meta would not register the number for use here.",
};

function describeFailure(error: unknown): { message: string; retryable: boolean; step: string } {
  if (error instanceof MetaOnboardingError) {
    const base = STEP_FAILED[error.step];
    return {
      step: error.step,
      retryable: error.retryable,
      message: error.retryable ? `${base} Meta may be busy: try again in a minute.` : base,
    };
  }
  return {
    step: "unknown",
    retryable: true,
    message: "Something went wrong while connecting. Please try again.",
  };
}

const pinContext = (waPhoneNumberId: string) => `${waPhoneNumberId}:pin`;
const digits = (value: string) => value.replace(/\D/g, "");

/** Starts a connection from what the Embedded Signup pop-up returned. */
export async function connectWhatsApp(
  deps: ConnectDeps,
  input: {
    clientId: string;
    code: string;
    wabaId: string;
    phoneNumberId: string;
    /** Who gets Meta's sample message, to prove sending works. Usually the owner's own number. */
    testRecipient?: string | null;
  },
): Promise<ConnectResult> {
  const { clientId, code, wabaId, phoneNumberId } = input;
  if (!code || code.length > MAX_CODE || !ID.test(wabaId) || !ID.test(phoneNumberId)) {
    return {
      ok: false,
      retryable: false,
      message: "That sign-in could not be read. Please start the connection again.",
    };
  }
  const owner = await findNumberOwner(deps.db, phoneNumberId);
  if (owner && owner !== clientId) {
    return {
      ok: false,
      retryable: false,
      message: "That WhatsApp number is already connected to another business.",
    };
  }

  let token: string;
  let displayNumber: string;
  try {
    token = (await deps.meta.exchangeCode(code)).accessToken;
    displayNumber = (await deps.meta.getNumberDetails({ phoneNumberId, accessToken: token }))
      .displayNumber;
  } catch (error) {
    const failure = describeFailure(error);
    deps.log.warn({ step: failure.step, clientId }, "whatsapp connection failed before saving");
    return { ok: false, retryable: failure.retryable, message: failure.message };
  }

  const pin = (deps.newPin ?? generateRegistrationPin)();
  const connectionId = await withTenant(deps.db, clientId, (tx) =>
    saveConnectionStart(tx, {
      clientId,
      waPhoneNumberId: phoneNumberId,
      wabaId,
      displayNumber,
      tokenEncrypted: deps.secretBox.encrypt(token, phoneNumberId),
      pinEncrypted: deps.secretBox.encrypt(pin, pinContext(phoneNumberId)),
    }),
  );
  return finish(deps, {
    clientId,
    connectionId,
    waPhoneNumberId: phoneNumberId,
    wabaId,
    token,
    pin,
    displayNumber,
    testRecipient: input.testRecipient ?? null,
  });
}

/**
 * Retries a connection that stopped at a failing step, from the token saved earlier, so the owner
 * does not have to go through Meta's pop-up again.
 */
export async function resumeConnection(
  deps: ConnectDeps,
  input: { clientId: string; connectionId: string; testRecipient?: string | null },
): Promise<ConnectResult> {
  const saved = await withTenant(deps.db, input.clientId, (tx) =>
    getConnectionSecrets(tx, input.connectionId),
  );
  if (!saved || !saved.tokenEncrypted || !saved.pinEncrypted || !saved.wabaId) {
    return {
      ok: false,
      retryable: false,
      message: "That connection cannot be retried. Please connect the number again.",
    };
  }
  let token: string;
  let pin: string;
  try {
    token = deps.secretBox.decrypt(saved.tokenEncrypted, saved.waPhoneNumberId);
    pin = deps.secretBox.decrypt(saved.pinEncrypted, pinContext(saved.waPhoneNumberId));
  } catch (error) {
    deps.log.error({ err: error, connectionId: saved.id }, "cannot decrypt a saved connection");
    return {
      ok: false,
      retryable: false,
      connectionId: saved.id,
      message: "The saved connection cannot be read. Please connect the number again.",
    };
  }
  await withTenant(deps.db, input.clientId, (tx) => setConnectionStatus(tx, saved.id, "pending"));
  return finish(deps, {
    clientId: input.clientId,
    connectionId: saved.id,
    waPhoneNumberId: saved.waPhoneNumberId,
    wabaId: saved.wabaId,
    token,
    pin,
    displayNumber: null,
    testRecipient: input.testRecipient ?? null,
  });
}

async function finish(
  deps: ConnectDeps,
  s: {
    clientId: string;
    connectionId: string;
    waPhoneNumberId: string;
    wabaId: string;
    token: string;
    pin: string;
    displayNumber: string | null;
    testRecipient: string | null;
  },
): Promise<ConnectResult> {
  try {
    // Both are safe to repeat: Meta treats an app that is already subscribed, and a number that
    // is already registered, as success.
    await deps.meta.subscribeApp({ wabaId: s.wabaId, accessToken: s.token });
    await deps.meta.registerNumber({
      phoneNumberId: s.waPhoneNumberId,
      pin: s.pin,
      accessToken: s.token,
    });
  } catch (error) {
    const failure = describeFailure(error);
    deps.log.warn(
      { step: failure.step, connectionId: s.connectionId },
      "whatsapp connection stopped",
    );
    await withTenant(deps.db, s.clientId, (tx) =>
      setConnectionStatus(tx, s.connectionId, "failed", `${failure.step}: ${failure.message}`),
    );
    return {
      ok: false,
      retryable: failure.retryable,
      message: failure.message,
      connectionId: s.connectionId,
    };
  }

  await withTenant(deps.db, s.clientId, (tx) =>
    setConnectionStatus(tx, s.connectionId, "connected"),
  );

  let testMessage: TestMessage = "skipped";
  const to = s.testRecipient ? digits(s.testRecipient) : "";
  if (to) {
    try {
      await deps.whatsapp.sendTemplate({
        waPhoneNumberId: s.waPhoneNumberId,
        to,
        name: TEST_TEMPLATE.name,
        language: TEST_TEMPLATE.language,
        params: [],
        accessToken: s.token,
      });
      testMessage = "sent";
    } catch (error) {
      // The number is connected; only the sample message failed. Say so, do not undo the connection.
      deps.log.warn({ err: error, connectionId: s.connectionId }, "whatsapp test message failed");
      testMessage = "failed";
    }
  }
  return {
    ok: true,
    connectionId: s.connectionId,
    displayNumber: s.displayNumber ?? "",
    testMessage,
  };
}
