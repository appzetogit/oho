// node --test src/modules/taxi/driver/services/__tests__/withdrawalRules.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { maxWithdrawalAmount, withdrawalProblem } from '../withdrawalRules.js';

const ask = (args) => withdrawalProblem({ minimumBalance: 50, ...args });

test('the client\'s example: ₹100 in the wallet, ₹100 asked for, is refused', () => {
  assert.equal(ask({ amount: 100, balance: 100 }), 'You must keep at least ₹50 in your wallet. You can withdraw up to ₹50 now.');
  assert.equal(ask({ amount: 50, balance: 100 }), '');
  assert.match(ask({ amount: 51, balance: 100 }), /at least ₹50/);
});

test('never suggests less than the smallest withdrawal allowed', () => {
  assert.equal(ask({ amount: 100, balance: 100, minimumAmount: 100 }),
    'You must keep at least ₹50 in your wallet. The smallest withdrawal is ₹100, so you cannot withdraw yet.');
  assert.equal(ask({ amount: 100, balance: 150, minimumAmount: 100 }), '');
});

test('requests already waiting count, so two requests cannot empty the wallet', () => {
  assert.equal(ask({ amount: 100, balance: 200 }), '');
  assert.match(ask({ amount: 100, balance: 200, pendingAmount: 100 }), /₹100 is already in withdrawal requests/);
});

test('held incentive and the minimum do not add up', () => {
  assert.equal(maxWithdrawalAmount({ balance: 320, heldAmount: 300, minimumBalance: 50 }), 20);
  assert.equal(maxWithdrawalAmount({ balance: 320, heldAmount: 24, minimumBalance: 50 }), 270);
  assert.match(ask({ amount: 100, balance: 320, heldAmount: 300, holdDays: 2 }), /₹300 of your balance is recent ride incentive.*2 days/);
});

test('0 switches the minimum off, and more than the balance is always refused', () => {
  assert.equal(withdrawalProblem({ amount: 100, balance: 100, minimumBalance: 0 }), '');
  assert.equal(ask({ amount: 101, balance: 100 }), 'Withdrawal amount cannot exceed current balance');
  assert.equal(maxWithdrawalAmount({ balance: -20, minimumBalance: 50 }), 0);
});
