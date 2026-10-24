// APP_URL can be a comma-separated list of CORS origins. Links in emails go
// to the first one, without a trailing slash.
export function getPrimaryAppUrl(raw: string | undefined): string | null {
  if (!raw) return null;

  const primary = raw
    .split(',')
    .map((value) => value.trim())
    .find(Boolean);

  if (!primary) return null;
  return primary.endsWith('/') ? primary.slice(0, -1) : primary;
}
