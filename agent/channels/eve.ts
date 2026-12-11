import { localDev, placeholderAuth, vercelOidc } from "eve/channels/auth";
import { type EveAuthFn, eveChannel } from "eve/channels/eve";

const localDevAuth = localDev();

// Permits `t.session({ stubs })` in local dev/eval only; `localDev()` returns null in production.
const localDevWithStubs: EveAuthFn = async (request) => {
  const caller = await localDevAuth(request);
  return caller ? { ...caller, allowToolStubs: true } : null;
};

export default eveChannel({
  auth: [
    // Lets the eve TUI and your Vercel deployments reach the deployed agent.
    vercelOidc(),
    // Open on localhost for `eve dev` and `eve eval`; ignored in production.
    localDevWithStubs,
    // This placeholder will not allow browser requests in production.
    // Replace it with your app's auth provider, like Auth.js or Clerk,
    // or use none() for a public demo.
    placeholderAuth(),
  ],
});
