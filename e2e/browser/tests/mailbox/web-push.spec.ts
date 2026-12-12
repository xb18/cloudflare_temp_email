import { expect, test } from '@playwright/test';
import { createECDH, randomBytes } from 'node:crypto';
import { FRONTEND_URL, WORKER_URL, createTestAddress, deleteAddress } from '../../../fixtures/test-helpers';

test('mail notifications require opt-in and stale devices cannot renew or unbind a replacement', async ({ page, request }) => {
  const { address, jwt } = await createTestAddress(request, 'push');
  const publicKey = createECDH('prime256v1').generateKeys('base64url');
  const subscription = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/test',
    keys: { p256dh: createECDH('prime256v1').generateKeys('base64url'), auth: randomBytes(16).toString('base64url') },
  };
  const headers = { 'x-test-web-push': publicKey, Authorization: 'Bearer ' + jwt };
  const url = WORKER_URL + '/api/web_push';
  try {
    await page.setExtraHTTPHeaders({ 'x-test-web-push': publicKey });
    await page.addInitScript(({ subscription, jwt }) => {
      localStorage.setItem('jwt', jwt);
      let granted = false;
      Object.defineProperty(Notification, 'permission', { get: () => granted ? 'granted' : 'default' });
      Notification.requestPermission = async () => {
        granted = true;
        localStorage.asked = Number(localStorage.asked || 0) + 1;
        return 'granted';
      };
      let current: Pick<PushSubscription, 'options' | 'unsubscribe'> | null = {
        options: { applicationServerKey: new ArrayBuffer(65), userVisibleOnly: true },
        unsubscribe: async () => { current = null; return true; },
      };
      Object.defineProperty(navigator.serviceWorker, 'getRegistration', { value: async () => ({
        active: true,
        pushManager: {
          subscribe: async ({ userVisibleOnly, applicationServerKey }) => {
            if (current || !userVisibleOnly || !(applicationServerKey instanceof Uint8Array) || applicationServerKey.length !== 65) {
              throw new Error('Expected a visible subscription with an uncompressed P-256 key');
            }
            return { toJSON: () => subscription };
          },
          getSubscription: async () => current,
        },
      }) });
    }, { subscription, jwt });
    const calls: string[] = [];
    page.on('request', r => { if (r.url().endsWith('/api/web_push')) calls.push(r.method()); });
    await page.goto(FRONTEND_URL + '/en/');
    await page.getByText('Mailbox Settings', { exact: true }).click();
    const toggle = page.getByRole('switch', { name: 'New mail notifications' });
    await expect(toggle).not.toBeChecked();
    expect(await page.evaluate(() => localStorage.asked)).toBeUndefined();
    expect(calls).toEqual([]);
    await toggle.click();
    await expect(toggle).toBeChecked();
    expect(await page.evaluate(() => localStorage.asked)).toBe('1');
    const old = await page.evaluate(a => JSON.parse(localStorage.webPushBindings)[a], address);
    expect(old.expiresAt - old.renewAt).toBe(30 * 86400000);

    const invalid = { ...subscription, endpoint: 'https://fcm.googleapis.com.example.org/fcm/send/test' };
    expect((await request.post(url, { headers, data: { address, subscription: invalid } })).status()).toBe(400);
    const newer = await (await request.post(url, { headers, data: { address, subscription } })).json();
    expect(newer.bindingId).not.toBe(old.bindingId);
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    expect(calls).toEqual(['POST', 'DELETE']);
    const renew = async (bindingId: string) =>
      (await request.put(url, { headers, data: { address, bindingId, subscription } })).json();
    expect(await renew(old.bindingId)).toBeNull();
    expect((await renew(newer.bindingId)).bindingId).toBe(newer.bindingId);
  } finally {
    await deleteAddress(request, jwt);
  }
});
