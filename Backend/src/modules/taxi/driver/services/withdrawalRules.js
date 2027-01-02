/**
 * How much a driver may withdraw, with no database, so it can be tested on its
 * own. Two things keep money in the wallet: recent incentives still on hold,
 * and the minimum balance a driver must always keep (admin wallet setting).
 * Held money counts towards the minimum, so the two never add up.
 */
export const DEFAULT_MINIMUM_BALANCE_AFTER_WITHDRAWAL = 50;

const money = (value) => Math.round((Number(value) || 0) * 100) / 100;
const rupees = (value) => `₹${money(value)}`;

/** `pendingAmount`: requests already waiting for the admin, still in the balance. */
export const maxWithdrawalAmount = ({ balance, heldAmount = 0, minimumBalance = 0, pendingAmount = 0 }) => {
  const mustStay = Math.max(0, money(heldAmount), money(minimumBalance));
  return Math.max(0, money(money(balance) - mustStay - Math.max(0, money(pendingAmount))));
};

/** Why this withdrawal is refused, in words for the driver, or '' if it's fine. */
export const withdrawalProblem = ({
  amount,
  balance,
  heldAmount = 0,
  holdDays = 0,
  minimumBalance = 0,
  minimumAmount = 0,
  pendingAmount = 0,
}) => {
  if (money(amount) > money(balance)) return 'Withdrawal amount cannot exceed current balance';

  const most = maxWithdrawalAmount({ balance, heldAmount, minimumBalance, pendingAmount });
  if (money(amount) <= most) return '';

  const reasons = [];
  if (money(heldAmount) > money(minimumBalance)) {
    reasons.push(`${rupees(heldAmount)} of your balance is recent ride incentive, which can be withdrawn ${holdDays} days after it was paid.`);
  } else if (money(minimumBalance) > 0) {
    reasons.push(`You must keep at least ${rupees(minimumBalance)} in your wallet.`);
  }
  if (money(pendingAmount) > 0) reasons.push(`${rupees(pendingAmount)} is already in withdrawal requests waiting for approval.`);

  // Never suggest an amount the minimum-withdrawal rule would then refuse.
  reasons.push(most > 0 && most >= money(minimumAmount)
    ? `You can withdraw up to ${rupees(most)} now.`
    : money(minimumAmount) > 0
      ? `The smallest withdrawal is ${rupees(minimumAmount)}, so you cannot withdraw yet.`
      : 'You cannot withdraw yet.');
  return reasons.join(' ');
};
