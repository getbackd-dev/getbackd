// Acme Notes: a tiny made-up web app used to test the Backd plug-in.
import express from 'express';
const app = express();
app.use(express.json());
app.use(express.static('public'));

// "Export all notes as Markdown". The developer wants this to be a supporter-only feature.
app.post('/api/export', (req, res) => {
  const notes = Array.isArray(req.body?.notes) ? req.body.notes : [];
  res.json({ markdown: notes.map(n => `- ${String(n)}`).join('\n') });
});

const port = Number(process.env.PORT || 3000);
app.listen(port, () => console.log(`Acme Notes on http://localhost:${port}`));
