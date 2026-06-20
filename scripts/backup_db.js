#!/usr/bin/env node
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const path = require('path');
const { MongoClient } = require('mongodb');

const MONGO_URL = process.env.MONGO_URL || 'mongodb://127.0.0.1:27017';
const DB_NAME = process.env.DB_NAME || 'settlement_bot';
const BACKUP_DIR = process.env.BACKUP_DIR || '/root/backups/settlement-bot';
const KEEP_DAYS = Number(process.env.BACKUP_KEEP_DAYS || 7);
const COLLECTIONS = ['entries', 'groups', 'user_cache', 'group_messages'];

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

(async () => {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const dir = path.join(BACKUP_DIR, stamp());
  fs.mkdirSync(dir, { recursive: true });

  const client = new MongoClient(MONGO_URL);
  await client.connect();
  const db = client.db(DB_NAME);

  const meta = {
    db: DB_NAME,
    createdAt: new Date().toISOString(),
    collections: {}
  };

  for (const name of COLLECTIONS) {
    const rows = await db.collection(name).find({}).toArray();
    fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(rows, null, 2));
    meta.collections[name] = rows.length;
  }

  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
  await client.close();

  const now = Date.now();
  for (const item of fs.readdirSync(BACKUP_DIR, { withFileTypes: true })) {
    if (!item.isDirectory()) continue;
    const full = path.join(BACKUP_DIR, item.name);
    const st = fs.statSync(full);
    if (now - st.mtimeMs > KEEP_DAYS * 24 * 60 * 60 * 1000) {
      fs.rmSync(full, { recursive: true, force: true });
    }
  }

  console.log(dir);
})();
