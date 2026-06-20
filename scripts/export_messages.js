#!/usr/bin/env node
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const path = require('path');
const { MongoClient } = require('mongodb');

const MONGO_URL = process.env.MONGO_URL || 'mongodb://127.0.0.1:27017';
const DB_NAME = process.env.DB_NAME || 'settlement_bot';

function getArg(name, fallback = '') {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx === -1) return fallback;
  return process.argv[idx + 1] || fallback;
}

function csvEscape(value) {
  const s = String(value ?? '');
  if (/[",\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

function toBeijingString(date) {
  if (!date) return '';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).format(new Date(date)).replace(/\//g, '-');
}

(async () => {
  const chatId = Number(getArg('chat'));
  const days = Number(getArg('days', '7'));
  const format = (getArg('format', 'json') || 'json').toLowerCase();
  const outDir = getArg('out', path.join(__dirname, '..', 'exports'));

  if (!chatId) {
    console.error('用法: node scripts/export_messages.js --chat <chat_id> [--days 7] [--format json|csv] [--out ./exports]');
    process.exit(1);
  }

  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const client = new MongoClient(MONGO_URL);
  await client.connect();
  const db = client.db(DB_NAME);

  const rows = await db
    .collection('group_messages')
    .find({ chat_id: chatId, date: { $gte: since } })
    .sort({ date: 1 })
    .toArray();

  const outputRows = rows.map((row) => ({
    ...row,
    date_bjt: toBeijingString(row.date),
    telegram_date_bjt: toBeijingString(row.telegram_date),
    date_utc: row.date ? new Date(row.date).toISOString() : '',
    telegram_date_utc: row.telegram_date ? new Date(row.telegram_date).toISOString() : ''
  }));

  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');

  if (format === 'csv') {
    const file = path.join(outDir, `group-messages-${chatId}-${stamp}.csv`);
    const header = ['date_bjt', 'date_utc', 'chat_id', 'chat_title', 'message_id', 'user_id', 'username', 'display_name', 'message_type', 'text'];
    const lines = [header.join(',')];
    for (const row of outputRows) {
      lines.push([
        csvEscape(row.date_bjt),
        csvEscape(row.date_utc),
        row.chat_id,
        csvEscape(row.chat_title),
        row.message_id,
        row.user_id,
        csvEscape(row.username),
        csvEscape(row.display_name),
        csvEscape(row.message_type),
        csvEscape(row.text)
      ].join(','));
    }
    fs.writeFileSync(file, lines.join('\n'));
    console.log(file);
  } else {
    const file = path.join(outDir, `group-messages-${chatId}-${stamp}.json`);
    fs.writeFileSync(file, JSON.stringify(outputRows, null, 2));
    console.log(file);
  }

  await client.close();
})();
