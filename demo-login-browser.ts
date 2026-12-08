/**
 * Log in through your own browser, for when Cloudflare blocks the scripted login.
 *   npm run demo:login:browser
 *
 * 1. Open the printed link in your browser (F12 → Network, tick "Preserve log" first).
 * 2. Log in to tutti as usual.
 * 3. The browser ends on a ch.tutti://…/callback?code=… address it can't open.
 *    Find it in the Network tab: the request "resume" has it as the Location
 *    response header (or the failed ch.tutti:// entry itself). Copy it.
 * 4. Paste it here. The session is saved like demo:session.
 */
import { createInterface } from "node:readline/promises";
import { SESSION_KEY, store } from "./demo-shared";
import { TuttiClient } from "./src/index";

async function main(): Promise<void> {
  const client = new TuttiClient();
  const login = await client.account.startBrowserLogin();
  console.log("1. Open DevTools (F12) → Network, tick 'Preserve log'.");
  console.log("2. Open this link in that tab and log in:\n");
  console.log(login.url);
  console.log(
    "\n3. Copy the ch.tutti://…callback?code=… address (Location header of the 'resume' request).",
  );
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const pasted = await rl.question("\nPaste it here: ");
  rl.close();

  const account = await login.finish(pasted);
  console.log(`\nLogged in ✓ account ${account.publicAccountId}`);
  await store.save(SESSION_KEY, client.session.toJSON());
  console.log(`Session saved as "${SESSION_KEY}" in .tutti-sessions/.`);
}

main().catch((err) => {
  console.error("Browser login failed:", err);
  process.exit(1);
});
