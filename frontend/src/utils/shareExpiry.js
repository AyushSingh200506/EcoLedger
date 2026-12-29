export function formatShareExpiry(expiresAt) {
  if (!expiresAt) return 'Expiry not recorded';
  const dt = new Date(expiresAt);
  if (!Number.isFinite(dt.getTime())) return 'Expiry not recorded';
  const localDate = dt.toLocaleDateString();
  const utcDateTime = dt.toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'UTC',
  });
  return `${localDate} (${utcDateTime} UTC)`;
}
