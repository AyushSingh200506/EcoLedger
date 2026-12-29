export function authErrorMessage(err, fallback) {
  const error = err?.response?.data?.error;
  if (typeof error === 'string' && error.trim()) return error;
  if (typeof error?.message === 'string' && error.message.trim()) return error.message;
  return fallback;
}
