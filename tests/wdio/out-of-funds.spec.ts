import { getWalletInformation } from '@/background/utils';
import { getNextOccurrence, transformBalance } from '@/shared/helpers';
import {
  acceptConsent,
  acceptGrant,
  click,
  closeWindows,
  connectWallet,
  disconnectWallet,
  getStorage,
  goToHome,
  inWindow,
  loginToTestWallet,
  type MonetizationEventData,
  openPopup,
  setContinuousPayments,
  setupPlayground,
  switchToUrl,
  t,
  waitForPostConnect,
} from './fixtures/helpers';

const walletAddressUrl = process.env.TEST_WALLET_ADDRESS_URL;

const INITIAL_AMOUNT = 5;
const NEW_AMOUNT = 6;
const TEST_CASES = [
  {
    name: 'recurring budget, top-up recurring',
    from: { recurring: true },
    to: { recurring: true },
  },
  {
    name: 'recurring budget, top-up one-time',
    from: { recurring: true },
    to: { recurring: false },
  },
  {
    name: 'one-time budget, top-up recurring',
    from: { recurring: false },
    to: { recurring: true },
  },
  {
    name: 'one-time budget, top-up one-time',
    from: { recurring: false },
    to: { recurring: false },
  },
];

describe('out of funds', () => {
  let main: string;
  let connectPopup: string;
  let popup: string;
  let tab: string;
  let initScripts: { remove: () => Promise<void> }[] = [];

  let assetScale: number;
  let initialAmountFormatted: string;
  let newAmount: number;
  let newAmountFormatted: string;
  let amountToSend: string;

  const alert = () => $('[role="alert"]');
  const recurringInfo = () => $('[data-testid="out-of-funds-recurring-info"]');
  const addFundsButton = async (recurring: boolean) =>
    `button=${await t(
      recurring
        ? 'outOfFunds_optionRecurring_action'
        : 'outOfFunds_optionOneTime_action',
    )}`;

  const expectDisplayed = (el: ChainablePromiseElement, displayed: boolean) =>
    displayed ? expect(el).toBeDisplayed() : expect(el).not.toBeDisplayed();

  const waitForOutOfFunds = (outOfFunds: boolean) =>
    browser.waitUntil(
      async () =>
        (await getStorage(['state'])).state?.out_of_funds === outOfFunds,
    );

  const waitForContinuousPayments = (enabled: boolean) =>
    browser.waitUntil(
      async () =>
        (await getStorage(['continuousPaymentsEnabled']))
          .continuousPaymentsEnabled === enabled,
    );

  const waitForEvents = async (
    events: MonetizationEventData[],
    count: number,
  ) => {
    await browser.waitUntil(() => events.length >= count, { timeout: 20_000 });
    expect(events).toHaveLength(count);
  };

  const sendOneTimePayment = async (amount: string) => {
    await $('#payAmount').setValue(amount);
    const button = await $(`button[aria-label="${await t('pay_action')}"]`);
    await button.waitForClickable();
    await button.click();
    await browser.pause(1500); // Let the payment start.
  };

  before(async () => {
    main = await browser.getWindowHandle();
    await acceptConsent(main);
    await loginToTestWallet();

    ({ assetScale } = await getWalletInformation(walletAddressUrl));
    const initialAmount = INITIAL_AMOUNT * 10 ** assetScale;
    initialAmountFormatted = transformBalance(
      initialAmount.toString(),
      assetScale,
    );
    newAmount = NEW_AMOUNT * 10 ** assetScale;
    newAmountFormatted = transformBalance(newAmount.toString(), assetScale);
    amountToSend = transformBalance((initialAmount / 2).toString(), assetScale);
  });

  afterEach(async () => {
    for (const script of initScripts) {
      await script.remove();
    }
    initScripts = [];
    try {
      // Stop paying before disconnecting, so no payment ends after it.
      await closeWindows([tab], main);
      // connectWallet() may have failed before returning the popup.
      if ((await browser.getWindowHandles()).includes(popup)) {
        await browser.switchToWindow(popup);
        await setContinuousPayments(true);
        await disconnectWallet();
      }
    } finally {
      await closeWindows([tab, connectPopup, popup], main);
    }
  });

  for (const testCase of TEST_CASES) {
    const fromRecurring = testCase.from.recurring;
    const toRecurring = testCase.to.recurring;

    it(testCase.name, async () => {
      connectPopup = await openPopup(main);
      popup = await connectWallet(main, fromRecurring, INITIAL_AMOUNT);
      await browser.switchToWindow(main);
      tab = (await browser.createWindow('tab')).handle;
      // Makes the new tab the active one before the popup reloads.
      await browser.switchToWindow(tab);
      await browser.switchToWindow(popup);
      await browser.refresh();
      // Disable continuous payments so we reach out-of-funds manually quickly.
      await setContinuousPayments(false);
      await waitForContinuousPayments(false);
      await goToHome();

      const events = await inWindow(tab, popup, async () => {
        const { events, script } = await setupPlayground(walletAddressUrl);
        initScripts.push(script);
        await expect($('#link-events ul.events li:last-child')).toHaveText(
          'Load Event',
          { containing: true },
        );
        return events;
      });
      await goToHome();

      // Send one-time payment to deplete funds.
      // Send two payments so grantSpentAmount changes. Ideally, we'd send a
      // single payment with full amount, but:
      // https://github.com/interledger/web-monetization-extension/issues/737
      await sendOneTimePayment(amountToSend);
      await browser.refresh();
      await sendOneTimePayment(amountToSend);
      await browser.refresh();
      await waitForEvents(events, 2);

      // Trigger out-of-funds with a micro-payment.
      await setContinuousPayments(true);
      await waitForContinuousPayments(true);
      await goToHome();
      await expect(alert()).toBeDisplayed({ wait: 10_000 });
      await expect(alert()).toHaveText(await t('outOfFunds_error_title'));
      await waitForOutOfFunds(true);
      await expectDisplayed(recurringInfo(), fromRecurring);
      await expect($(await addFundsButton(true))).toBeDisplayed();
      await expect($(await addFundsButton(false))).toBeDisplayed();

      // Disable continuous payments again so we can check final balance
      // reliably.
      await setContinuousPayments(false);
      await waitForContinuousPayments(false);
      await goToHome();

      // Set new budget.
      // Clear overpaying state for current page so we can see next payment go
      // through.
      await closeWindows([tab], popup);
      await click(await addFundsButton(toRecurring));

      // Check add-funds screen.
      const inputField = $('#amount_outOfFunds');
      await expect(inputField).toBeDisplayed();
      await expect(inputField).toHaveValue(initialAmountFormatted);
      await expect($('a[href="#/out-of-funds"]')).toBeDisplayed();
      const desc = $('[data-testid="input-amount_outOfFunds-description"]');
      await expect(desc).toBeDisplayed();
      if (toRecurring) {
        const locale = await browser.execute(() => navigator.languages.slice());
        const nextOccurrence = getNextOccurrence(
          `R/${new Date().toISOString()}/P1M`,
        );
        const nextOccurrenceDate = nextOccurrence.toLocaleDateString(locale, {
          dateStyle: 'medium',
        });
        const msg = await browser.execute(
          (date: string) =>
            chrome.i18n.getMessage('outOfFundsAddFunds_amount_recurring_desc', [
              date,
            ]),
          nextOccurrenceDate,
        );
        await expect(desc).toHaveText(msg);
      } else {
        await expect(desc).toHaveText(
          await t('outOfFundsAddFunds_amount_oneTime_desc'),
        );
      }
      await inputField.setValue(newAmountFormatted);

      // Complete new grant.
      await click(
        `button=${await t(
          toRecurring
            ? 'outOfFundsAddFunds_recurring_action'
            : 'outOfFundsAddFunds_oneTime_action',
        )}`,
      );
      await switchToUrl((url) => url.includes('/grant-interactions'));
      await acceptGrant();
      await waitForPostConnect('postConnect_addFunds_success_title');
      await closeWindows([await browser.getWindowHandle()], main);
      // The popup gets closed while adding funds.
      popup = await openPopup(main);

      // Creates new grants correctly.
      const newGrants = await getStorage([
        'recurringGrantSpentAmount',
        'oneTimeGrantSpentAmount',
      ]);
      if (fromRecurring) {
        expect(newGrants.oneTimeGrantSpentAmount).toBe('0');
        if (toRecurring) {
          expect(newGrants.recurringGrantSpentAmount).toBe('0');
        } else {
          expect(newGrants.recurringGrantSpentAmount).not.toBe('0');
        }
      } /* else if (fromOneTime) */ else {
        expect(newGrants.recurringGrantSpentAmount).toBe('0');
        if (toRecurring) {
          expect(newGrants.oneTimeGrantSpentAmount).not.toBe('0');
        } else {
          expect(newGrants.oneTimeGrantSpentAmount).toBe('0');
        }
      }

      // Can pay again.
      await waitForOutOfFunds(false);
      await goToHome();
      await browser.switchToWindow(main);
      tab = (await browser.createWindow('tab')).handle;
      await inWindow(tab, popup, async () => {
        const { script } = await setupPlayground(walletAddressUrl);
        initScripts.push(script);
      });
      await goToHome();
      await expect($('[data-testid="home-page"]')).toBeDisplayed();

      await browser.url(
        `${process.env.EXTENSION_BASE_URL}/popup/index.html#/settings/budget`,
      );
      await expect($('#budgetAmount')).toHaveValue(
        toRecurring || !fromRecurring
          ? newAmountFormatted
          : initialAmountFormatted,
      );
      if (fromRecurring === toRecurring) {
        // Remaining balance is new budget.
        await expect($('#remainingBalance')).toHaveValue(newAmountFormatted);
      } else {
        // Remaining balance is old budget + new.
        await expect($('#remainingBalance')).toHaveValue(
          transformBalance(BigInt(newAmount), assetScale),
        );
      }
    });
  }
});
