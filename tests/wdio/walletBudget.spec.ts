import { addMonths } from 'date-fns/addMonths';
import { getWalletInformation } from '@/background/utils';
import { transformBalance } from '@/shared/helpers';
import {
  acceptConsent,
  acceptGrant,
  closeWindows,
  connectWallet,
  DEFAULT_BUDGET,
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

const NEW_AMOUNT = 15;
const TEST_CASES = [
  {
    name: 'from one-time to recurring',
    from: { recurring: false },
    to: { recurring: true },
  },
  {
    name: 'from recurring to one-time',
    from: { recurring: true },
    to: { recurring: false },
  },
  {
    name: 'from one-time to one-time',
    from: { recurring: false },
    to: { recurring: false },
  },
  {
    name: 'from recurring to recurring',
    from: { recurring: true },
    to: { recurring: true },
  },
];

describe('edit wallet budget', () => {
  let main: string;
  let connectPopup: string;
  let popup: string;
  let tab: string;
  let initScripts: { remove: () => Promise<void> }[] = [];

  let initialAmount: string;
  let initialAmountFormatted: string;
  let newAmount: string;
  let newAmountFormatted: string;

  const remainingBalanceInput = () => $('#remainingBalance');
  const budgetAmountInput = () => $('#budgetAmount');
  const recurringInput = () => $('#budgetRecurring');
  const renewDateMsg = () => $('[data-testid="renew-date-msg"]');
  const submitButton = async () =>
    $(`button*=${await t('settings_budget_submit_action')}`);

  const goToBudget = () =>
    browser.url(
      `${process.env.EXTENSION_BASE_URL}/popup/index.html#/settings/budget`,
    );

  const expectDisplayed = (el: ChainablePromiseElement, displayed: boolean) =>
    displayed ? expect(el).toBeDisplayed() : expect(el).not.toBeDisplayed();

  const expectSelected = (el: ChainablePromiseElement, selected: boolean) =>
    selected ? expect(el).toBeSelected() : expect(el).not.toBeSelected();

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
    return button;
  };

  before(async () => {
    main = await browser.getWindowHandle();
    await acceptConsent(main);
    await loginToTestWallet();

    const { assetScale } = await getWalletInformation(walletAddressUrl);
    initialAmount = (DEFAULT_BUDGET * 10 ** assetScale).toString();
    initialAmountFormatted = transformBalance(initialAmount, assetScale);
    newAmount = (NEW_AMOUNT * 10 ** assetScale).toString();
    newAmountFormatted = transformBalance(newAmount, assetScale);
  });

  afterEach(async () => {
    for (const script of initScripts) {
      await script.remove();
    }
    initScripts = [];
    try {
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
      popup = await connectWallet(main, fromRecurring);
      await browser.switchToWindow(main);
      tab = (await browser.createWindow('tab')).handle;
      // Makes the new tab the active one before the popup reloads.
      await browser.switchToWindow(tab);
      await browser.switchToWindow(popup);
      await browser.refresh();
      await setContinuousPayments(false);
      await goToHome();

      // Validate initial state.
      await browser.waitUntil(async () => {
        const spent = await getStorage([
          'oneTimeGrantSpentAmount',
          'recurringGrantSpentAmount',
        ]);
        return (
          spent.oneTimeGrantSpentAmount === '0' &&
          spent.recurringGrantSpentAmount === '0'
        );
      });
      const { oneTimeGrant, recurringGrant } = await getStorage([
        'oneTimeGrant',
        'recurringGrant',
      ]);
      // Only checking "type" to avoid logging tokens.
      if (fromRecurring) {
        expect(recurringGrant?.type).toBeDefined();
        expect(oneTimeGrant?.type).toBeUndefined();
      } else {
        expect(oneTimeGrant?.type).toBeDefined();
        expect(recurringGrant?.type).toBeUndefined();
      }

      await goToBudget();
      await expect(remainingBalanceInput()).toHaveValue(initialAmountFormatted);
      await expect(budgetAmountInput()).toHaveValue(initialAmountFormatted);
      await expectSelected(recurringInput(), fromRecurring);
      await expectDisplayed(renewDateMsg(), fromRecurring);

      // Make payments to reduce the remaining balance.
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
      const first = await sendOneTimePayment('2.00');
      await waitForEvents(events, 1);
      await browser.waitUntil(
        async () => (await first.getAttribute('data-progress')) === 'false',
        { timeout: 20_000 },
      );
      await browser.refresh();
      // Make an extra payment to update balance:
      // https://github.com/interledger/web-monetization-extension/issues/737
      await sendOneTimePayment('0.50');
      await waitForEvents(events, 2);
      await browser.refresh();

      await browser.pause(1000); // The balance update is throttled.
      await goToBudget();
      const remainingBalance = Number(await remainingBalanceInput().getValue());
      expect(remainingBalance).toBeLessThan(DEFAULT_BUDGET);
      await closeWindows([tab], popup); // So no new payments get made.

      // Edit budget amount.
      await expect(await submitButton()).toBeDisabled();
      await budgetAmountInput().setValue(newAmountFormatted);
      await browser.keys('Tab');
      if ((await recurringInput().isSelected()) !== toRecurring) {
        await browser.execute((el) => el.click(), await recurringInput());
      }
      await expect(await submitButton()).toBeEnabled();
      await expectDisplayed(renewDateMsg(), toRecurring);
      if (toRecurring) {
        await expect(renewDateMsg().$('time')).toHaveAttribute(
          'datetime',
          expect.stringContaining(
            addMonths(new Date(), 1).toISOString().slice(0, 16),
          ),
        );
      }

      // Sets new grant on budget edit.
      await (await submitButton()).click();
      await switchToUrl((url) => url.includes('/grant-interactions'));
      await acceptGrant();
      await waitForPostConnect('postConnect_updateBudget_success_title');
      await closeWindows([await browser.getWindowHandle()], main);
      // The popup gets closed while updating the budget.
      popup = await openPopup(main);

      const newGrants = await getStorage([
        'oneTimeGrant',
        'recurringGrant',
        'recurringGrantSpentAmount',
        'oneTimeGrantSpentAmount',
      ]);
      expect(newGrants.oneTimeGrantSpentAmount).toBe('0');
      expect(newGrants.recurringGrantSpentAmount).toBe('0');
      // Only comparing amounts to avoid logging tokens.
      if (toRecurring) {
        expect(newGrants.recurringGrant?.amount).toEqual({
          value: newAmount,
          interval: expect.stringMatching(/^R\/\d{4}-\d{2}-\d{2}.+\/P1M$/),
        });
        expect(newGrants.oneTimeGrant?.amount).toBeUndefined();
      } else {
        expect(newGrants.oneTimeGrant?.amount).toEqual({ value: newAmount });
        expect(newGrants.recurringGrant?.amount).toBeUndefined();
      }

      // Shows new budget.
      await goToHome();
      await goToBudget();
      await expect(remainingBalanceInput()).toHaveValue(newAmountFormatted);
      await expect(budgetAmountInput()).toHaveValue(newAmountFormatted);
      await expectSelected(recurringInput(), toRecurring);
      await expectDisplayed(renewDateMsg(), toRecurring);
      await expect(await submitButton()).toBeDisabled();
    });
  }
});
