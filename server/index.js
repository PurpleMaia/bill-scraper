import dotenv from 'dotenv';
dotenv.config();
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import apiRouter from './routes/api.js';

const app = express();
const PORT = process.env.PORT || 3000;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const distPath = path.join(__dirname, '..', 'dist');

// Middleware
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// CORS. The frontend is served same-origin by this server, so browser credentialed calls
// (the auth cookie) need a specific allowed origin + Allow-Credentials — a wildcard origin
// is rejected by browsers when credentials are included. APP_URL is the BILL-TRACKER's origin
// (email links and the auth broker target APP_URL/api), not this app's: never set it to this
// app's own URL, or sign-in would broker to itself (authBroker.js fails fast with 508 if so).
// NOTE: CORS only constrains browsers; it does not restrict server-to-server callers.
const ALLOWED_ORIGIN = process.env.APP_URL || '';
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGIN && origin === ALLOWED_ORIGIN) {
    res.header('Access-Control-Allow-Origin', origin);
    res.header('Access-Control-Allow-Credentials', 'true');
    res.header('Vary', 'Origin');
  } else {
    // Non-credentialed / other origins keep working as before.
    res.header('Access-Control-Allow-Origin', '*');
  }
  res.header('Access-Control-Allow-Headers', 'authorization, x-client-info, apikey, content-type');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// Serve Let's Encrypt challenge files
app.use('/.well-known', express.static(path.join(__dirname, '..', '.well-known')));

// API routes
app.use('/api', apiRouter);

// Legacy route (keep for backward compatibility)
// app.use('/scrape-bills', scrapeBillsRouter);

// Serve static files
app.use(express.static(distPath));

// Catch all handler for SPA
app.get('*', (req, res) => {
  res.sendFile(path.join(distPath, 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Server is running on http://localhost:${PORT}`);
});

