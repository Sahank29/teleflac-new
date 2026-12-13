// Lists your chats with ids, to fill TG_CHANNELS. Needs TG_API_ID, TG_API_HASH, TG_SESSION in the env.
import { TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions/index.js";

const client = new TelegramClient(new StringSession(process.env.TG_SESSION), Number(process.env.TG_API_ID), process.env.TG_API_HASH, { connectionRetries: 5 });
console.log("[Channels] Connecting to Telegram…");
await client.connect();
console.log("[Channels] Loading your chats…");
const dialogs = await client.getDialogs({ limit: 200 });
let count = 0;
console.log("\\n[Available Channels]");
for (const d of dialogs) {
  if (d.isChannel || d.isGroup) {
    count++;
    console.log(`  ${String(d.id).padEnd(16)} ${d.title}${d.entity?.username ? "  @" + d.entity.username : ""}`);
  }
}
console.log(`\\n[Complete] ${count.toLocaleString()} channel(s) and group(s) listed.`);
await client.disconnect();
process.exit(0);
