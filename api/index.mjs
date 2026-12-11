// Vercel entry: every request goes through the same handler as the plain Node server.
// vercel.json sends all paths here; Backd checks payments on request (no always-on watcher)
// and keeps its data in Redis (Upstash), since Vercel has no disk.
import { handle } from '../src/server.mjs';
export default function backd(req, res) { return handle(req, res); }
