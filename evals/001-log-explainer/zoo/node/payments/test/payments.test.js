import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createCharge } from '../src/payments.js';

const SANDBOX_URL = 'http://localhost:4010';

async function waitForSandbox() {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(`${SANDBOX_URL}/health`);
      if (response.ok) return;
    } catch {
      // Not listening yet.
    }
    console.log(
      `Payment sandbox not ready at ${SANDBOX_URL} (attempt ${attempt}), retrying in 5s`,
    );
    await sleep(5000);
  }
}

test('charges a card in the sandbox', async () => {
  await waitForSandbox();

  const charge = await createCharge(SANDBOX_URL, {
    amount: 4990,
    currency: 'EUR',
  });

  assert.equal(charge.status, 'succeeded');
});
