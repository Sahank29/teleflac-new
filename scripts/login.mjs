// Run this ON YOUR OWN MACHINE. It prints a session string; paste it into Render as TG_SESSION.
// Never share the session string: it is full access to your Telegram account.
import readline from "node:readline/promises";
import { TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions/index.js";

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const apiId = Number(process.env.TG_API_ID || (await rl.question("API ID (my.telegram.org/apps): ")));
const apiHash = process.env.TG_API_HASH || (await rl.question("API hash: "));
const client = new TelegramClient(new StringSession(""), apiId, apiHash, { connectionRetries: 5 });
console.log("\\n[Login] Connecting to Telegram…");
await client.start({
  phoneNumber: () => rl.question("Phone (with country code): "),
  phoneCode: () => rl.question("Code Telegram sent you: "),
  password: () => rl.question("2FA password (if any): "),
  onError: (e) => console.error("[Login Error]", e.message),
});
console.log("\nTG_SESSION=" + client.session.save() + "\n");
await client.disconnect();
rl.close();
process.exit(0);
