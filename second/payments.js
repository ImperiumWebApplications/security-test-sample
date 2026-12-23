// The server opens the payment page and keeps the secret key to itself.
export async function openCheckout(booking) {
  const res = await fetch(`/api/bookings/${booking.id}/checkout`, { method: 'POST' });
  const body = await res.json();
  return body.message ?? body.error;
}
