import { buildPushPayload, type PushSubscription } from "@block65/webcrypto-web-push";
import { getBooleanValue } from "../utils";

export const webPushEnabled = (env: Bindings) => Boolean(
    getBooleanValue(env.ENABLE_WEB_PUSH) && env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && env.VAPID_SUBJECT
);

export function validPushEndpoint(endpoint: string): boolean {
    if (typeof endpoint !== "string" || endpoint.length > 2048 || !URL.canParse(endpoint)) return false;
    const url = new URL(endpoint);
    if (url.protocol !== "https:" || url.port || url.username || url.password || url.hash) return false;
    const { hostname, pathname } = url;
    if (hostname === "fcm.googleapis.com") return /^\/(fcm\/send|wp)\/.+/.test(pathname);
    if (hostname === "updates.push.services.mozilla.com") return pathname.startsWith("/wpush/");
    if (hostname === "web.push.apple.com") return pathname.length > 1;
    return hostname.endsWith(".notify.windows.com") && pathname === "/w/";
}

export async function sendWebPush(env: Bindings, address: string, mailId: number) {
    const row = await env.DB.prepare(
        "SELECT binding_id, subscription FROM web_push_subscriptions WHERE address = ? AND expires_at > ?"
    ).bind(address, Date.now()).first<{ binding_id: string; subscription: string }>();
    if (!row) return;

    const subscription: PushSubscription = JSON.parse(row.subscription);
    if (!validPushEndpoint(subscription.endpoint)) return;
    const request = await buildPushPayload({ data: { mailId }, options: { ttl: 3600 } }, subscription, {
        publicKey: env.VAPID_PUBLIC_KEY!,
        privateKey: env.VAPID_PRIVATE_KEY!,
        subject: env.VAPID_SUBJECT!,
    });
    const response = await fetch(subscription.endpoint, {
        ...request, redirect: "error", signal: AbortSignal.timeout(10000),
    });
    if (response.ok) return;
    if (response.status !== 404 && response.status !== 410) {
        console.warn("Web Push failed", response.status);
        return;
    }
    await env.DB.prepare("DELETE FROM web_push_subscriptions WHERE address = ? AND binding_id = ? AND subscription = ?")
        .bind(address, row.binding_id, row.subscription).run();
}
