import { getJWKS } from '@/background/utils';
import { revokeKey } from '@/content/keyAutoAdd/lib/helpers/testWallet';
import {
  acceptConsent,
  acceptGrant,
  click,
  closeWindows,
  disconnectWallet,
  fillConnectForm,
  getStorage,
  goToHome,
  loginToTestWallet,
  openPopup,
  setupPlayground,
  switchToUrl,
  t,
  waitForPostConnect,
} from './fixtures/helpers';

const walletAddressUrl = process.env.TEST_WALLET_ADDRESS_URL;
const KEYS_PAGE_URL =
  'https://wallet.interledger-test.dev/settings/developer-keys';
const API_URL_ORIGIN = 'https://api-wallet.interledger-test.dev';

describe('Reconnect to test wallet with automatic key addition', () => {
  let main: string;
  let initScripts: { remove: () => Promise<void> }[] = [];
  // Set once the key may be on the wallet, so a failed run still revokes it.
  let addedKeyId: string | undefined;

  before(async () => {
    main = await browser.getWindowHandle();
    await acceptConsent(main);
    await loginToTestWallet();
  });

  after(async () => {
    if (addedKeyId) {
      const { keys } = await getJWKS(walletAddressUrl);
      if (keys.some((key) => key.kid === addedKeyId)) {
        await browser.switchToWindow(main);
        await revoke(addedKeyId);
      }
    }
    for (const script of initScripts) {
      await script.remove();
    }
    initScripts = [];
    const handles = await browser.getWindowHandles();
    await closeWindows(
      handles.filter((h) => h !== main),
      main,
    );
  });

  const acceptKeyAddConsent = async () => {
    await $(
      '[data-testid="connect-wallet-auto-key-consent"]',
    ).waitForDisplayed();
    await click(
      `button=${await t('connectWalletKeyService_consentAccept_action')}`,
    );
  };

  const revoke = async (keyId: string) => {
    await browser.url(KEYS_PAGE_URL);
    const { accountId, walletId } = await findKey(keyId);
    await browser.execute(revokeKey, {
      apiOrigin: API_URL_ORIGIN,
      accountId,
      walletId,
      keyId,
    });
  };

  // Needs the keys page as the current window.
  const findKey = (keyId: string) =>
    browser.execute(async (keyId: string) => {
      const { buildId } = JSON.parse(
        document.getElementById('__NEXT_DATA__')?.textContent ?? '{}',
      );
      const res = await fetch(
        `/_next/data/${buildId}/settings/developer-keys.json`,
      );
      const { accounts } = (await res.json()).pageProps as {
        accounts: {
          id: string;
          walletAddresses: { id: string; keys: { id: string }[] }[];
        }[];
      };
      for (const account of accounts) {
        for (const wallet of account.walletAddresses) {
          if (wallet.keys.some((key) => key.id === keyId)) {
            return { accountId: account.id, walletId: wallet.id };
          }
        }
      }
      throw new Error('key not found on the wallet');
    }, keyId);

  it('reconnects', async function () {
    this.timeout(300_000);

    const popup = await openPopup(main);
    await click(await fillConnectForm(walletAddressUrl));

    await acceptKeyAddConsent();

    const { keyId } = await getStorage(['keyId']);
    if (!keyId) {
      throw new Error('no keyId in storage');
    }
    addedKeyId = keyId;

    await switchToUrl((url) => url.startsWith(KEYS_PAGE_URL));
    const tab = await browser.getWindowHandle();
    await browser.waitUntil(
      async () => {
        const { keys } = await getJWKS(walletAddressUrl);
        return keys.some((key) => key.kid === keyId);
      },
      { timeout: 20_000 },
    );

    const jwks = await getJWKS(walletAddressUrl);
    expect(jwks.keys.length).toBeGreaterThan(0);
    expect(jwks.keys.find((key) => key.kid === keyId)).toMatchObject({
      kid: keyId,
    });

    await browser.waitUntil(async () => {
      const url = new URL(await browser.getUrl());
      return (
        url.pathname.startsWith('/grant-interactions') &&
        url.searchParams.has('interactId') &&
        url.searchParams.has('nonce') &&
        url.searchParams.has('clientUri')
      );
    });
    await acceptGrant();
    await waitForPostConnect();
    await browser.waitUntil(
      async () => (await getStorage(['connected'])).connected,
      { timeout: 30_000, interval: 1000 },
    );

    const { handle: revokeTab } = await browser.createWindow('tab');
    await browser.switchToWindow(revokeTab);
    await revoke(keyId);
    addedKeyId = undefined;
    await closeWindows([revokeTab], tab);
    const { keys } = await getJWKS(walletAddressUrl);
    expect(keys.find((key) => key.kid === keyId)).toBeUndefined();

    // Init scripts can't be added while the tab shows an extension page.
    await browser.url('about:blank');
    const { events, script } = await setupPlayground(walletAddressUrl);
    initScripts.push(script);
    for (let i = 0; i < 10; i++) {
      expect(events).toHaveLength(0);
      await browser.pause(500);
    }
    // Reconnecting only resumes payments in the tab that was active.
    await browser.browsingContextActivate({ context: tab });

    await browser.switchToWindow(popup);
    const reconnect = `button=${await t('keyRevoked_reconnect_action')}`;
    await $(reconnect).waitForDisplayed({ timeout: 20_000 });
    await click(reconnect);
    await acceptKeyAddConsent();
    addedKeyId = keyId;

    await switchToUrl((url) => url.startsWith(KEYS_PAGE_URL));
    await waitForPostConnect('postConnect_reconnect_success_title');
    await closeWindows([await browser.getWindowHandle()], main);
    // The popup gets closed while reconnecting.
    await openPopup(main);
    await browser.browsingContextActivate({ context: tab });
    // The popup only shows the resumed payments after a reload.
    await browser.waitUntil(
      async () => {
        await goToHome();
        return $('[data-testid="home-page"]')
          .waitForDisplayed({ timeout: 2000 })
          .then(
            () => true,
            () => false,
          );
      },
      { timeout: 30_000, interval: 1000 },
    );
    const sendNow = await $(`button[aria-label="${await t('pay_action')}"]`);
    await expect(sendNow).toBeDisplayed();
    await $('#payAmount').setValue('1.5');
    await sendNow.waitForClickable();
    await sendNow.click();

    await browser.waitUntil(() => events.length >= 1, { timeout: 20_000 });
    expect(events).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({
      walletAddress: walletAddressUrl,
      amountSent: {
        currency: expect.stringMatching(/^[A-Z]{3}$/),
        value: expect.stringMatching(/^1\.\d+$/),
      },
      incomingPayment: expect.stringContaining(
        new URL(walletAddressUrl).origin,
      ),
    });

    await disconnectWallet();
    await browser.switchToWindow(tab);
    await revoke(keyId);
    addedKeyId = undefined;
  });
});
