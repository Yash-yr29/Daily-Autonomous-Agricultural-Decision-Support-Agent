import { timingSafeEqual } from "node:crypto";
import { localDev, placeholderAuth, vercelOidc } from "eve/channels/auth";
import { type EveAuthFn, eveChannel } from "eve/channels/eve";

export const WHATSAPP_BRIDGE_AUTH_HEADER = "x-whatsapp-bridge-auth";
export const WHATSAPP_BRIDGE_AUTHENTICATOR = "whatsapp-bridge";
export const WHATSAPP_BRIDGE_PRINCIPAL_ID = "baileys-bridge";
export const WHATSAPP_FARMER_AUTHENTICATOR = "whatsapp";
export const WHATSAPP_FARMER_PRINCIPAL_TYPE = "farmer";

const localDevAuth = localDev();

// Permits `t.session({ stubs })` in local dev/eval only; `localDev()` returns null in production.
const localDevWithStubs: EveAuthFn = async (request) => {
  const caller = await localDevAuth(request);
  return caller ? { ...caller, allowToolStubs: true } : null;
};

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

/**
 * Authenticates only the local WhatsApp bridge using WHATSAPP_BRIDGE_AUTH_SECRET
 * (kept strictly separate from WHATSAPP_IDENTITY_HMAC_SECRET, which pseudonymizes
 * farmer sender IDs). Arbitrary local-dev callers without this header are NOT
 * granted bridge identity.
 */
export function createWhatsAppBridgeAuth(
  secretProvider: () => string | undefined = () => process.env.WHATSAPP_BRIDGE_AUTH_SECRET,
): EveAuthFn {
  return async (request) => {
    const expectedSecret = secretProvider()?.trim();
    if (!expectedSecret) {
      return null;
    }
    const provided = request.headers.get(WHATSAPP_BRIDGE_AUTH_HEADER)?.trim();
    if (!provided || !safeEqual(provided, expectedSecret)) {
      return null;
    }
    return {
      authenticator: WHATSAPP_BRIDGE_AUTHENTICATOR,
      principalType: "service",
      principalId: WHATSAPP_BRIDGE_PRINCIPAL_ID,
      attributes: {},
    };
  };
}

export function isAuthorizedWhatsAppForwarder(
  forwarder: { authenticator: string; principalType: string; principalId: string },
  principal:
    | {
        current: { authenticator: string; principalType: string; principalId: string };
        initiator?: { authenticator: string; principalType: string; principalId: string };
      }
    | undefined,
): boolean {
  if (!principal) {
    return false;
  }
  if (
    forwarder.authenticator !== WHATSAPP_BRIDGE_AUTHENTICATOR ||
    forwarder.principalType !== "service" ||
    forwarder.principalId !== WHATSAPP_BRIDGE_PRINCIPAL_ID
  ) {
    return false;
  }

  const { current, initiator } = principal;
  const isValidFarmerPrincipal = (p: {
    authenticator: string;
    principalType: string;
    principalId: string;
  }) =>
    p.authenticator === WHATSAPP_FARMER_AUTHENTICATOR &&
    p.principalType === WHATSAPP_FARMER_PRINCIPAL_TYPE &&
    typeof p.principalId === "string" &&
    /^[a-f0-9]{64}$/.test(p.principalId);

  if (!isValidFarmerPrincipal(current)) {
    return false;
  }
  if (initiator !== undefined && !isValidFarmerPrincipal(initiator)) {
    return false;
  }
  return true;
}

export default eveChannel({
  uploadPolicy: {
    allowedMediaTypes: ["image/jpeg", "image/png", "image/webp", "image/gif"],
    maxBytes: 3_145_728,
  },
  auth: [
    createWhatsAppBridgeAuth(),
    // Lets the eve TUI and your Vercel deployments reach the deployed agent.
    vercelOidc(),
    // Open on localhost for `eve dev` and `eve eval`; ignored in production.
    localDevWithStubs,
    // This placeholder will not allow browser requests in production.
    // Replace it with your app's auth provider, like Auth.js or Clerk,
    // or use none() for a public demo.
    placeholderAuth(),
  ],
  trustedForwarders: async (forwarder, { principal }) =>
    isAuthorizedWhatsAppForwarder(forwarder, principal),
});
