// Acme Notes: a tiny made-up web app used to test the Backd plug-in.
import express from 'express';
import { isActiveSupporter, requireSupporter } from './backd-access.mjs';
const app = express();
app.use(express.json());
app.use(express.static('public'));

// Backd: the widget asks this route whether the visitor is an active supporter.
app.post('/api/backd-access', async (req, res) => {
  res.json({ active: await isActiveSupporter(req.body?.unlockToken) });
});

// "Export all notes as Markdown": supporter-only, enforced here on the server.
app.post('/api/export', requireSupporter, (req, res) => {
  const notes = Array.isArray(req.body?.notes) ? req.body.notes : [];
  res.json({ markdown: notes.map(n => `- ${String(n)}`).join('\n') });
});

const port = Number(process.env.PORT || 3000);
app.listen(port, () => console.log(`Acme Notes on http://localhost:${port}`));
