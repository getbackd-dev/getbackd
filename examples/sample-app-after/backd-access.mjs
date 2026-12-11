// Is the person holding this unlock token an active Backd supporter? (paid in the last 30 days)
// Backd checks the token with the secret API key, which stays on this server only.
export async function isActiveSupporter(unlockToken) {
  if (!unlockToken || !process.env.BACKD_API_KEY) return false;
  try {
    const r = await fetch(`${process.env.BACKD_URL || 'http://localhost:8787'}/v1/access`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.BACKD_API_KEY}` },
      body: JSON.stringify({ unlockToken }),
    });
    const data = await r.json().catch(() => ({}));
    return r.ok && data.active === true;
  } catch {
    return false; // Backd unreachable: fail closed, never unlock by accident.
  }
}

// Express middleware: lets the request through only for active supporters.
// The token can come in the "x-backd-unlock-token" header or the "unlockToken" body field.
export function requireSupporter(req, res, next) {
  const token = req.get('x-backd-unlock-token') || req.body?.unlockToken;
  isActiveSupporter(token).then(active => {
    if (active) return next();
    res.status(402).json({ error: 'supporter_only', message: 'Supporter access is needed for this feature.' });
  });
}
