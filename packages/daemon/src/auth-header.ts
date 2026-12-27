// Bearer token extraction from an Authorization header.

export function tokenFromRequest(req: { headers: Record<string, string | string[] | undefined> }): string | null {
  const raw = req.headers.authorization;
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return null;
  const m = /^Bearer[ \t]+([A-Za-z0-9._~+/=-]+)[ \t]*$/i.exec(value.trim());
  return m ? m[1]! : null;
}

export function tokenFromAuthHeader(header: string | undefined): string | null {
  if (typeof header !== 'string') return null;
  return tokenFromRequest({ headers: { authorization: header } });
}
