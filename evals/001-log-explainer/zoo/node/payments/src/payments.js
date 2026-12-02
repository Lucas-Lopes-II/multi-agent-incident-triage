export async function createCharge(baseUrl, { amount, currency }) {
  const response = await fetch(`${baseUrl}/charges`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ amount, currency }),
  });
  if (!response.ok) {
    throw new Error(`The charge failed with HTTP ${response.status}`);
  }
  return response.json();
}
