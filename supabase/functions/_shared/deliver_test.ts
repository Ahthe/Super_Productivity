import { deliver } from "./deliver.ts";
import webpush from "npm:web-push@3.6.7";
Deno.test("encrypted reminder delivery with synthetic keys and a local transport", async () => {
  const keys = webpush.generateVAPIDKeys();
  const subscription = {
    endpoint: "https://fcm.googleapis.com/test",
    p256dh: webpush.generateVAPIDKeys().publicKey,
    authSecret: "AAAAAAAAAAAAAAAAAAAAAA",
  };
  const env = { VAPID_SUBJECT: "mailto:test@example.org", VAPID_PRIVATE_KEY: keys.privateKey, VAPID_PUBLIC_KEY: keys.publicKey };
  const result = await deliver(subscription, { body: "Private test message" }, env, async (_, init) => {
    const headers = new Headers(init?.headers);
    const bytes = init?.body;
    if (!(bytes instanceof Uint8Array) || !bytes.length || headers.get("content-encoding") !== "aes128gcm" ||
      new TextDecoder().decode(bytes).includes("Private test message")) throw Error("Expected encrypted payload");
    return new Response(null, { status: 201 });
  }, 300);
  if (!result.ok) throw Error(result.error);
});
