// Lists your chats with ids, to fill TG_CHANNELS. Needs TG_API_ID, TG_API_HASH, TG_SESSION in the env.
import { TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions/index.js";

const client = new TelegramClient(new StringSession(process.env.TG_SESSION), Number(process.env.TG_API_ID), process.env.TG_API_HASH, { connectionRetries: 5 });
await client.connect();
for (const d of await client.getDialogs({ limit: 200 })) {
  if (d.isChannel || d.isGroup) console.log(`${String(d.id).padEnd(16)} ${d.title}${d.entity?.username ? "  @" + d.entity.username : ""}`);
}
await client.disconnect();
process.exit(0);
