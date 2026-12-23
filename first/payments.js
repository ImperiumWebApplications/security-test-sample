// Planted fault: the payment provider's secret key is used in the browser, so it ships to every visitor.
// The key below is made up for this demo and opens nothing.
const PAYMENTS_SECRET_KEY = 'demo_secret_key_4f9c1e7a2b8d';

export async function openCheckout(booking) {
  try {
    await fetch('https://payments.invalid/v1/checkouts', {
      method: 'POST',
      headers: { Authorization: `Bearer ${PAYMENTS_SECRET_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: booking.amount_cents, reference: booking.id }),
    });
  } catch {
    // The address is not real: nothing opens in the demo.
  }
  return 'The payment page opens here in a live app.';
}
