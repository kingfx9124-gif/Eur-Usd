/**
 * jsonStore.js — tiny atomic JSON persistence for the bot's small data files
 * (signal log, push subscriptions, watcher config, VAPID keys).
 *
 * Files live in DATA_DIR (default: backend/data). On hosts with an ephemeral
 * disk (Render free, Heroku, ...) point DATA_DIR at a persistent volume or
 * the files reset on every deploy/restart.
 */
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');

function filePath(name) { return path.join(DATA_DIR, name); }

function readJson(name, fallback) {
  try {
    const f = filePath(name);
    if (!fs.existsSync(f)) return fallback;
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch (err) {
    console.error(`[STORE] Could not read ${name}; using fallback:`, err.message);
    return fallback;
  }
}

// Never throws — a failed save must not take down a request or the watcher.
function writeJson(name, data) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const f = filePath(name);
    const tmp = `${f}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, f);
    return true;
  } catch (err) {
    console.error(`[STORE] FAILED to save ${name}:`, err.message);
    return false;
  }
}

module.exports = { readJson, writeJson, DATA_DIR };
