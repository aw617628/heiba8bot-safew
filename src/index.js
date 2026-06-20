require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Telegraf, Markup } = require('telegraf');
const { MongoClient } = require('mongodb');

const BOT_TOKEN = process.env.BOT_TOKEN;
const MONGO_URL = process.env.MONGO_URL || 'mongodb://127.0.0.1:27017';
const DB_NAME = process.env.DB_NAME || 'settlement_bot';
const DEFAULT_RATE = Number(process.env.DEFAULT_RATE || 6.95);
const DEFAULT_FEE = Number(process.env.DEFAULT_FEE || 0);
const SERVICE_CONTACT = process.env.SERVICE_CONTACT || '@zz999666fei';
const BOT_USERNAME = process.env.BOT_USERNAME || 'jzh8bot';
const ADMIN_IDS = String(process.env.ADMIN_IDS || '')
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean)
  .map((x) => Number(x));

const HELP_TEXT = `📚 记账助手使用说明

✅ 核心功能

1. 配置
- 设置费率10 / *10
- 设置汇率7.2
- 费率
- 配置 / 当前配置 / 查看配置
- 开始记账
- 关闭记账
- 设置所有人
- 取消设置所有人
- 操作员列表
- @某人 添加操作员
- @某人 删除操作员
- 回复某人消息后发送：添加操作员 / 删除操作员

2. 记账
- +10000
- -10000
- +10000/7.2
- -10000/7.2
- +1000U
- -1000U
- 下发5000
- 下发5000/7.2
- 下发5000U
- 下发 5000U 备注
- +1000 备注
- +1000 @某人 备注
- +1000*12%
- +1000*12%/7.2
- 回复某人消息后发送以上记账指令，可记到对方名下
- /汇率、汇率、U

3. 账单
- 今日账单 / 账单
- 昨日账单 / 昨天账单
- 历史账单 / 所有账单
- 明日账单 / 明天账单
- 显示账单 / 个人账单 / 查账单（默认查看自己）
- 回复某人消息后发送：显示账单（查看对方个人账单）
- 我的账单 / 我的总账
- 撤销（支持回复某条账单消息精确撤销）
- 清零 / 重置 / 删除账单（支持回复某条账单消息删单条）

4. 其他
- 设置日切04
- 关闭日切 / 取消日切
- 使用说明
- 机器人订制
- 添加到群聊
- 账单 / 个人账单 / 查看操作员 / 当前配置

⚠️ 当前版本只保留实用功能，不包含广播、外部信息查询、群禁言、复杂导出等非核心能力。`;

if (!BOT_TOKEN) {
  console.error('Missing BOT_TOKEN');
  process.exit(1);
}

const bot = new Telegraf(BOT_TOKEN);

bot.telegram.setMyCommands([
  { command: 'start', description: '开始' },
  { command: 'today', description: '今日账单' },
  { command: 'me', description: '我的账单' },
  { command: 'address', description: '地址查询' },
  { command: 'help', description: '使用说明' },
  { command: 'service', description: '机器人订制' }
]).catch((e) => console.error('set commands failed', e));
const mongo = new MongoClient(MONGO_URL);
let indexesEnsured = false;

function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}

function isBotAdmin(userId) {
  return ADMIN_IDS.includes(Number(userId));
}

async function getDb() {
  await mongo.connect();
  return mongo.db(DB_NAME);
}

async function ensureIndexes() {
  if (indexesEnsured) return;
  const db = await getDb();
  await db.collection('entries').createIndex({ chat_id: 1, bill_date: 1, created_at: -1 });
  await db.collection('entries').createIndex({ chat_id: 1, user_id: 1, created_at: -1 });
  await db.collection('entries').createIndex({ chat_id: 1, actor_user_id: 1, created_at: -1 });
  await db.collection('entries').createIndex(
    { chat_id: 1, telegram_message_id: 1 },
    {
      unique: true,
      partialFilterExpression: { telegram_message_id: { $type: 'number' } }
    }
  );
  await db.collection('groups').createIndex({ chat_id: 1 }, { unique: true });
  await db.collection('user_cache').createIndex({ chat_id: 1, user_id: 1 }, { unique: true });
  await db.collection('user_cache').createIndex({ chat_id: 1, username: 1 });
  await db.collection('group_messages').createIndex({ chat_id: 1, message_id: 1 }, { unique: true });
  await db.collection('group_messages').createIndex({ chat_id: 1, date: -1 });
  await db.collection('group_messages').createIndex({ user_id: 1, date: -1 });
  indexesEnsured = true;
}

async function logGroupMessage(ctx) {
  if (!ctx.chat || !ctx.from || !ctx.message) return;
  if (ctx.chat.type === 'private') return;

  const text = ctx.message.text || ctx.message.caption || '';
  const db = await getDb();
  try {
    await db.collection('group_messages').updateOne(
      { chat_id: ctx.chat.id, message_id: Number(ctx.message.message_id) },
      {
        $setOnInsert: {
          chat_id: ctx.chat.id,
          chat_title: ctx.chat.title || '',
          chat_type: ctx.chat.type || '',
          message_id: Number(ctx.message.message_id),
          user_id: Number(ctx.from.id),
          username: String(ctx.from.username || '').toLowerCase(),
          display_name: userDisplayName(ctx.from),
          text,
          has_text: Boolean(text),
          message_type: detectMessageType(ctx.message),
          reply_to_message_id: ctx.message.reply_to_message ? Number(ctx.message.reply_to_message.message_id) : null,
          telegram_date: ctx.message.date ? new Date(ctx.message.date * 1000) : null,
          date: new Date(),
          raw: {
            text: ctx.message.text || '',
            caption: ctx.message.caption || ''
          }
        }
      },
      { upsert: true }
    );
  } catch (e) {
    if (!String(e.message || '').includes('duplicate key error')) throw e;
  }
}

function detectMessageType(message) {
  if (message.text) return 'text';
  if (message.photo) return 'photo';
  if (message.video) return 'video';
  if (message.document) return 'document';
  if (message.voice) return 'voice';
  if (message.sticker) return 'sticker';
  return 'other';
}

async function getGroupConfig(chatId, actor = null) {
  const db = await getDb();
  const groups = db.collection('groups');
  let cfg = await groups.findOne({ chat_id: chatId });
  if (!cfg) {
    const initialOperators = actor
      ? [{
          user_id: Number(actor.id),
          username: String(actor.username || '').toLowerCase(),
          display_name: userDisplayName(actor)
        }]
      : [];
    cfg = {
      chat_id: chatId,
      rate: DEFAULT_RATE,
      fee_rate: DEFAULT_FEE,
      bookkeeping_enabled: true,
      operators_all: false,
      operators: initialOperators,
      day_cut_hour: null,
      created_at: new Date(),
      updated_at: new Date()
    };
    await groups.insertOne(cfg);
  }
  return cfg;
}

async function updateGroupConfig(chatId, patch) {
  const db = await getDb();
  await db.collection('groups').updateOne(
    { chat_id: chatId },
    { $set: { ...patch, updated_at: new Date() } },
    { upsert: true }
  );
  return getGroupConfig(chatId);
}

function getDateKeyByCut(date = new Date(), dayCutHour = null) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).filter(p => p.type !== 'literal').map(p => [p.type, p.value]));
  let year = Number(parts.year);
  let month = Number(parts.month);
  let day = Number(parts.day);
  const hour = Number(parts.hour);
  if (dayCutHour !== null && dayCutHour !== undefined && hour < Number(dayCutHour)) {
    const d = new Date(Date.UTC(year, month - 1, day));
    d.setUTCDate(d.getUTCDate() - 1);
    return d.toISOString().slice(0, 10);
  }
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function previousDateKey(dateKey) {
  const d = new Date(`${dateKey}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
function nextDateKey(dateKey) {
  const d = new Date(`${dateKey}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function dayCutText(cfg) {
  if (cfg.day_cut_hour === null || cfg.day_cut_hour === undefined) return '未设置';
  const hour = String(cfg.day_cut_hour).padStart(2, '0');
  return `${hour}:00（北京时间，低于该时间计入前一天）`;
}


function userDisplayName(from) {
  return [from.first_name, from.last_name].filter(Boolean).join(' ') || from.username || String(from.id);
}

function parseAtMention(text) {
  const m = text.match(/@([A-Za-z0-9_]{3,})/);
  return m ? m[1].toLowerCase() : null;
}

function stripMentionFromText(text) {
  return String(text || '').replace(/\s*@([A-Za-z0-9_]{3,})/g, ' ').replace(/\s+/g, ' ').trim();
}

function normalizeCommandText(text) {
  return String(text || '').trim().replace(/\s+/g, ' ');
}

function extractReplyMessageId(ctx) {
  return ctx.message?.reply_to_message ? Number(ctx.message.reply_to_message.message_id) : null;
}

async function isOperator(ctx, cfg) {
  if (isBotAdmin(ctx.from.id)) return true;
  if (cfg.operators_all) return true;
  const userId = Number(ctx.from.id);
  const username = String(ctx.from.username || '').toLowerCase();
  return (cfg.operators || []).some((x) => x.user_id === userId || (username && x.username === username));
}

async function ensureOperator(ctx, cfg) {
  if (!(await isOperator(ctx, cfg))) {
    await ctx.reply('你不是操作员，无法执行该操作。', mainKeyboard());
    return false;
  }
  return true;
}

async function resolveTargetOrReplyHint(ctx, mentionUsername, actionText) {
  const target = await resolveTargetUser(ctx, mentionUsername);
  if (!target) {
    await ctx.reply(`请 @用户 或回复用户消息后发送“${actionText}”。`, mainKeyboard());
    return null;
  }
  return target;
}

async function resolveTargetUser(ctx, mentionUsername) {
  const db = await getDb();
  if (ctx.message.reply_to_message?.from) {
    const from = ctx.message.reply_to_message.from;
    return {
      user_id: Number(from.id),
      username: String(from.username || '').toLowerCase(),
      display_name: userDisplayName(from)
    };
  }
  if (mentionUsername) {
    const doc = await db.collection('user_cache').findOne({
      chat_id: ctx.chat.id,
      username: mentionUsername.toLowerCase()
    });
    if (doc) {
      return {
        user_id: Number(doc.user_id),
        username: String(doc.username || '').toLowerCase(),
        display_name: doc.display_name || doc.username || String(doc.user_id)
      };
    }
  }
  return null;
}

async function cacheUser(ctx) {
  const db = await getDb();
  await db.collection('user_cache').updateOne(
    { chat_id: ctx.chat.id, user_id: Number(ctx.from.id) },
    {
      $set: {
        chat_id: ctx.chat.id,
        user_id: Number(ctx.from.id),
        username: String(ctx.from.username || '').toLowerCase(),
        display_name: userDisplayName(ctx.from),
        updated_at: new Date()
      }
    },
    { upsert: true }
  );
}

function computeAmounts({ rawAmount, rate, feeRate, forceUsdt = false, overrideRate = null }) {
  const actualRate = round2(overrideRate || rate);
  if (forceUsdt) {
    const amountUsdt = round2(rawAmount);
    const amountCny = round2(rawAmount * actualRate);
    return { amountCny, amountUsdt, usedRate: actualRate, feeRate };
  }
  const amountCny = round2(rawAmount);
  const amountUsdt = round2(rawAmount / actualRate);
  return { amountCny, amountUsdt, usedRate: actualRate, feeRate };
}

async function addEntry({
  chatId,
  userId,
  username,
  displayName,
  actorUserId,
  actorUsername,
  actorDisplayName,
  kind,
  amountCny,
  amountUsdt,
  raw,
  note = '',
  usedRate,
  feeRate,
  billDate,
  telegramMessageId
}) {
  const db = await getDb();
  const doc = {
    chat_id: chatId,
    user_id: userId,
    username,
    display_name: displayName,
    actor_user_id: actorUserId,
    actor_username: actorUsername,
    actor_display_name: actorDisplayName,
    kind,
    amount_cny: round2(amountCny),
    amount_usdt: round2(amountUsdt),
    rate_snapshot: usedRate,
    fee_snapshot: feeRate,
    text_raw: raw,
    note,
    bill_date: billDate,
    telegram_message_id: telegramMessageId,
    created_at: new Date(),
    voided: false
  };
  const res = await db.collection('entries').insertOne(doc);
  return { ...doc, _id: res.insertedId };
}

async function getEntries(chatId, mode = 'today', cfg = null) {
  const db = await getDb();
  const useCfg = cfg || (await getGroupConfig(chatId));
  const q = { chat_id: chatId, voided: { $ne: true } };
  const currentKey = getDateKeyByCut(new Date(), useCfg.day_cut_hour);
  if (mode === 'today') q.bill_date = currentKey;
  if (mode === 'yesterday') q.bill_date = previousDateKey(currentKey);
  if (mode === 'tomorrow') q.bill_date = nextDateKey(currentKey);
  return db.collection('entries').find(q).sort({ created_at: 1 }).toArray();
}

async function summary(chatId, mode = 'today') {
  const cfg = await getGroupConfig(chatId);
  const entries = await getEntries(chatId, mode, cfg);
  const incomes = entries.filter((x) => x.kind === 'income');
  const payouts = entries.filter((x) => x.kind === 'payout');
  const totalIncomeCny = incomes.reduce((s, x) => s + x.amount_cny, 0);
  const totalIncomeU = incomes.reduce((s, x) => s + x.amount_usdt, 0);
  const totalPayoutU = payouts.reduce((s, x) => s + x.amount_usdt, 0);
  const shouldPayU = round2(totalIncomeU * (1 - cfg.fee_rate / 100));
  const unpaidU = round2(shouldPayU - totalPayoutU);
  return {
    cfg,
    mode,
    entries,
    incomeCount: incomes.length,
    payoutCount: payouts.length,
    totalIncomeCny: round2(totalIncomeCny),
    totalIncomeU: round2(totalIncomeU),
    shouldPayU,
    totalPayoutU,
    unpaidU
  };
}

function summaryTitle(mode) {
  if (mode === 'all') return '历史账单';
  if (mode === 'yesterday') return '昨日账单';
  if (mode === 'tomorrow') return '明日账单';
  return '今日账单';
}

function fmtNum(n) {
  const x = Number(n || 0);
  if (!Number.isFinite(x)) return '0';
  return x.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

function fmtU(n) {
  return `${fmtNum(n)}U`;
}

function summaryText(s) {
  return [
    `📒 ${summaryTitle(s.mode)}`,
    '━━━━━━━━━━━━',
    `📥 入账：${s.incomeCount}笔｜${fmtNum(s.totalIncomeCny)}｜${fmtU(s.totalIncomeU)}`,
    `📤 下发：${s.payoutCount}笔｜${fmtU(s.totalPayoutU)}`,
    `🧮 应下发：${fmtU(s.shouldPayU)}｜🕒 未下发：${fmtU(s.unpaidU)}`,
    `💱 汇率：${s.cfg.rate}｜📉 费率：${s.cfg.fee_rate}%`
  ].join('\n');
}

function configText(cfg) {
  return [
    '⚙️ 当前配置',
    `汇率：${cfg.rate}`,
    `费率：${cfg.fee_rate}%`,
    `记账状态：${cfg.bookkeeping_enabled ? '已开启' : '已关闭'}`,
    `所有人操作员：${cfg.operators_all ? '是' : '否'}`,
    `操作员数量：${(cfg.operators || []).length}`,
    `日切：${dayCutText(cfg)}`
  ].join('\n');
}

async function recentMemberButtons(chatId, page = 0) {
  const db = await getDb();
  const limit = 10;
  const skip = Math.max(0, Number(page) || 0) * limit;
  const recentEntries = await db.collection('entries').aggregate([
    { $match: { chat_id: chatId, voided: { $ne: true } } },
    { $sort: { created_at: -1 } },
    {
      $group: {
        _id: '$user_id',
        display_name: { $first: '$display_name' },
        username: { $first: '$username' },
        latest_at: { $first: '$created_at' }
      }
    },
    { $sort: { latest_at: -1 } },
    { $skip: skip },
    { $limit: limit + 1 }
  ]).toArray();

  const hasMoreFromEntries = recentEntries.length > limit;
  const slicedEntries = recentEntries.slice(0, limit);
  if (slicedEntries.length) {
    return {
      buttons: slicedEntries.map((row) => ({
        text: row.display_name || row.username || String(row._id),
        callback_data: `bill:person:${row._id}`
      })),
      hasMore: hasMoreFromEntries
    };
  }

  const rows = await db.collection('user_cache').find({ chat_id: chatId }).sort({ updated_at: -1 }).skip(skip).limit(limit + 1).toArray();
  const hasMore = rows.length > limit;
  return {
    buttons: rows.slice(0, limit).map((row) => ({
      text: row.display_name || row.username || String(row.user_id),
      callback_data: `bill:person:${row.user_id}`
    })),
    hasMore
  };
}

function operatorsText(cfg) {
  const ops = cfg.operators || [];
  if (!ops.length) {
    return ['👥 操作员列表', '', '当前没有单独设置操作员。', `所有人操作员：${cfg.operators_all ? '是' : '否'}`].join('\n');
  }
  const lines = ops.map((op, idx) => `${idx + 1}. ${op.display_name || op.username || op.user_id}`);
  return ['👥 操作员列表', '', ...lines, '', `所有人操作员：${cfg.operators_all ? '是' : '否'}`].join('\n');
}

function formatEntryTime(date) {
  const d = new Date(date);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return { dayKey: `${y}/${m}/${day}`, time: `${hh}:${mm}` };
}

function entryLine(e, idx, options = {}) {
  const { time } = formatEntryTime(e.created_at);
  const note = e.note ? ` ${e.note}` : '';
  const name = options.hideName ? '' : `  ${e.display_name || e.username || e.user_id}`;
  if (e.kind === 'income') {
    return `${idx + 1}. ${time}  ${fmtNum(e.amount_cny)} / ${e.rate_snapshot} = ${fmtU(e.amount_usdt)}${name}${note}`;
  }
  return `${idx + 1}. ${time}  ${fmtU(e.amount_usdt)}${name}${note}`;
}

function memberKey(e) {
  return String(e.user_id || e.username || e.display_name || 'unknown');
}

function memberName(e) {
  return e.display_name || e.username || e.user_id || '未知成员';
}

function memberGroupSummary(rows) {
  const incomes = rows.filter((x) => x.kind === 'income');
  const payouts = rows.filter((x) => x.kind === 'payout');
  const incomeCny = round2(incomes.reduce((sum, x) => sum + Number(x.amount_cny || 0), 0));
  const incomeU = round2(incomes.reduce((sum, x) => sum + Number(x.amount_usdt || 0), 0));
  const payoutU = round2(payouts.reduce((sum, x) => sum + Number(x.amount_usdt || 0), 0));
  return { incomes, payouts, incomeCny, incomeU, payoutU, unpaidU: round2(incomeU - payoutU) };
}

function entriesText(entries, title = '账单明细') {
  if (!entries.length) return `📄 ${title}\n\n暂无记录`;

  const normalized = entries.slice(-80);
  const hidden = Math.max(0, entries.length - normalized.length);
  const groups = new Map();
  for (const e of normalized) {
    const key = memberKey(e);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }

  const sortedGroups = [...groups.values()].sort((a, b) => {
    const sa = memberGroupSummary(a);
    const sb = memberGroupSummary(b);
    return (sb.incomeU + sb.payoutU) - (sa.incomeU + sa.payoutU);
  });

  const sections = [`📄 ${title}`, ''];
  if (hidden) sections.push(`仅显示最近 ${normalized.length} 笔，已隐藏更早 ${hidden} 笔。`, '');

  sortedGroups.forEach((rows, groupIndex) => {
    const stat = memberGroupSummary(rows);
    const first = rows[0];
    sections.push(`👤 ${groupIndex + 1}. ${memberName(first)}`);
    sections.push(`   📥 ${stat.incomes.length}笔｜${fmtNum(stat.incomeCny)}｜${fmtU(stat.incomeU)}  📤 ${stat.payouts.length}笔｜${fmtU(stat.payoutU)}  🕒 ${fmtU(stat.unpaidU)}`);

    if (stat.incomes.length) {
      sections.push('   入账：');
      sections.push(...stat.incomes.map((e, idx) => `   ${entryLine(e, idx, { hideName: true })}`));
    }
    if (stat.payouts.length) {
      sections.push('   下发：');
      sections.push(...stat.payouts.map((e, idx) => `   ${entryLine(e, idx, { hideName: true })}`));
    }
    sections.push('');
  });

  return sections.join('\n').trim();
}

async function periodPersonSummary(chatId, userId, mode = 'today') {
  const cfg = await getGroupConfig(chatId);
  const db = await getDb();
  const query = {
    chat_id: chatId,
    user_id: Number(userId),
    voided: { $ne: true }
  };
  const currentKey = getDateKeyByCut(new Date(), cfg.day_cut_hour);
  if (mode === 'today') query.bill_date = currentKey;
  if (mode === 'yesterday') query.bill_date = previousDateKey(currentKey);
  const rows = await db.collection('entries').find(query).sort({ created_at: 1 }).toArray();
  const incomes = rows.filter((x) => x.kind === 'income');
  const payouts = rows.filter((x) => x.kind === 'payout');
  const totalIncomeCny = round2(incomes.reduce((s, x) => s + x.amount_cny, 0));
  const totalIncomeU = round2(incomes.reduce((s, x) => s + x.amount_usdt, 0));
  const totalPayoutU = round2(payouts.reduce((s, x) => s + x.amount_usdt, 0));
  return {
    rows,
    incomeCount: incomes.length,
    payoutCount: payouts.length,
    totalIncomeCny,
    totalIncomeU,
    totalPayoutU,
    unpaidU: round2(totalIncomeU - totalPayoutU),
    mode
  };
}

async function personSummary(chatId, userId) {
  const db = await getDb();
  const rows = await db.collection('entries').find({
    chat_id: chatId,
    user_id: Number(userId),
    voided: { $ne: true }
  }).sort({ created_at: 1 }).toArray();
  const incomes = rows.filter((x) => x.kind === 'income');
  const payouts = rows.filter((x) => x.kind === 'payout');
  const totalIncomeCny = round2(incomes.reduce((s, x) => s + x.amount_cny, 0));
  const totalIncomeU = round2(incomes.reduce((s, x) => s + x.amount_usdt, 0));
  const totalPayoutU = round2(payouts.reduce((s, x) => s + x.amount_usdt, 0));
  return {
    rows,
    incomeCount: incomes.length,
    payoutCount: payouts.length,
    totalIncomeCny,
    totalIncomeU,
    totalPayoutU,
    unpaidU: round2(totalIncomeU - totalPayoutU)
  };
}

function personSummaryText(displayName, s) {
  return [
    `👤 ${displayName} 的账单`,
    '',
    `✅ 已入款（${s.incomeCount}笔）：${s.totalIncomeCny}`,
    `💰 折合入账：${s.totalIncomeU}U`,
    `✅ 已下发（${s.payoutCount}笔）：${s.totalPayoutU}U`,
    `🕒 未下发：${s.unpaidU}U`
  ].join('\n');
}

function mainKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('开始', 'bill:start')],
    [Markup.button.callback('今日账单', 'bill:today'), Markup.button.callback('个人账单', 'bill:person')],
    [Markup.button.callback('我的账单', 'bill:my'), Markup.button.callback('当前配置', 'bill:config')],
    [Markup.button.callback('昨日账单', 'bill:yesterday'), Markup.button.callback('历史账单', 'bill:all')],
    [Markup.button.callback('操作员列表', 'bill:operators'), Markup.button.callback('使用说明', 'bill:help')],
    [Markup.button.callback('机器人订制', 'bill:service')],
    [Markup.button.url('地址查询', 'https://t.me/trc20chaxun')],
    [Markup.button.url('添加到群聊', `https://t.me/${BOT_USERNAME}?startgroup=true`)]
  ]);
}

function compactKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('展开菜单', 'bill:menu')]
  ]);
}

async function sendHelp(ctx) {
  await ctx.reply(HELP_TEXT, mainKeyboard());
}

async function sendService(ctx) {
  await ctx.reply(`🤖 机器人订制：${SERVICE_CONTACT}`, mainKeyboard());
}

function parseAmountToken(token) {
  const s = String(token || '').trim();
  if (!s) return null;

  let m = s.match(/^([+-]?\d+(?:\.\d+)?)\s*\*\s*(\d+(?:\.\d+)?)%\s*(?:\/\s*(\d+(?:\.\d+)?))?\s*(u)?$/i);
  if (m) {
    const base = Number(m[1]);
    const percent = Number(m[2]);
    const rate = m[3] ? Number(m[3]) : null;
    const isU = Boolean(m[4]);
    const amount = round2(Math.abs(base) * percent / 100);
    return { amount, sign: base >= 0 ? 1 : -1, rateOverride: rate, isU };
  }

  m = s.match(/^([+-]?\d+(?:\.\d+)?)\s*(?:\/\s*(\d+(?:\.\d+)?))?\s*(u)?$/i);
  if (m) {
    return {
      amount: Math.abs(Number(m[1])),
      sign: Number(m[1]) >= 0 ? 1 : -1,
      rateOverride: m[2] ? Number(m[2]) : null,
      isU: Boolean(m[3])
    };
  }
  return null;
}

function parseLedgerText(text) {
  const t = stripMentionFromText(String(text || '').trim());

  let m = t.match(/^(下发)\s*(-?\d+(?:\.\d+)?(?:\s*\*\s*\d+(?:\.\d+)?%)?(?:\s*\/\s*\d+(?:\.\d+)?)?u?)\s*(.*)$/i);
  if (m) {
    return { kind: 'payout', parsed: parseAmountToken(m[2]), note: (m[3] || '').trim() };
  }

  m = t.match(/^([+-]\d+(?:\.\d+)?(?:\s*\*\s*\d+(?:\.\d+)?%)?(?:\s*\/\s*\d+(?:\.\d+)?)?u?)\s*(.*)$/i);
  if (m) {
    const parsed = parseAmountToken(m[1]);
    return { kind: parsed && parsed.sign >= 0 ? 'income' : 'payout', parsed, note: (m[2] || '').trim() };
  }

  m = t.match(/^\*\s*([0-9]+(?:\.[0-9]+)?)\s*$/);
  if (m) {
    return { kind: 'fee-only', feeRate: Number(m[1]) };
  }

  return null;
}

async function resolveLedgerTarget(ctx) {
  const mention = parseAtMention(ctx.message?.text || '');
  return resolveTargetUser(ctx, mention);
}

async function processLedger(ctx, parsedText, target = null) {
  const cfg = await getGroupConfig(ctx.chat.id, ctx.from);
  if (!(await ensureOperator(ctx, cfg))) return true;
  if (!cfg.bookkeeping_enabled) {
    await ctx.reply('当前群已关闭记账。', compactKeyboard());
    return true;
  }

  if (parsedText?.kind === 'fee-only') {
    if (!(await ensureOperator(ctx, cfg))) return true;
    await updateGroupConfig(ctx.chat.id, { fee_rate: parsedText.feeRate });
    await ctx.reply(`费率已设置为 ${parsedText.feeRate}%`, compactKeyboard());
    return true;
  }

  const parsed = parsedText?.parsed;
  if (!parsed) return false;

  const actualTarget = target || (await resolveLedgerTarget(ctx)) || {
    user_id: Number(ctx.from.id),
    username: String(ctx.from.username || '').toLowerCase(),
    display_name: userDisplayName(ctx.from)
  };

  const computed = computeAmounts({
    rawAmount: parsed.amount,
    rate: cfg.rate,
    feeRate: cfg.fee_rate,
    forceUsdt: parsed.isU,
    overrideRate: parsed.rateOverride
  });

  const billDate = getDateKeyByCut(new Date(), cfg.day_cut_hour);
  const telegramMessageId = Number(ctx.message.message_id);

  try {
    const entry = await addEntry({
      chatId: ctx.chat.id,
      userId: actualTarget.user_id,
      username: actualTarget.username,
      displayName: actualTarget.display_name,
      actorUserId: Number(ctx.from.id),
      actorUsername: String(ctx.from.username || '').toLowerCase(),
      actorDisplayName: userDisplayName(ctx.from),
      kind: parsedText.kind,
      amountCny: computed.amountCny,
      amountUsdt: computed.amountUsdt,
      raw: ctx.message.text,
      note: parsedText.note || '',
      usedRate: computed.usedRate,
      feeRate: computed.feeRate,
      billDate,
      telegramMessageId
    });

    const s = await summary(ctx.chat.id, 'today');
    const actionText = entry.kind === 'income' ? '已入款' : '已下发';
    const noteText = entry.note ? `\n备注：${entry.note}` : '';
    await ctx.reply(
      `${actionText}：${entry.amount_cny} / ${entry.rate_snapshot} = ${entry.amount_usdt}U${noteText}\n对象：${entry.display_name}\n\n${summaryText(s)}`,
      compactKeyboard()
    );
    return true;
  } catch (e) {
    if (String(e.message || '').includes('duplicate key error')) {
      await ctx.reply('这条消息已经记过账了，已自动忽略重复提交。', compactKeyboard());
      return true;
    }
    throw e;
  }
}

bot.use(async (ctx, next) => {
  if (ctx.chat?.id && ctx.from?.id) {
    try {
      await ensureIndexes();
      await cacheUser(ctx);
      await logGroupMessage(ctx);
    } catch (e) {
      console.error('middleware error', e);
    }
  }
  return next();
});

bot.start(async (ctx) => {
  await ctx.reply('已启动。\n支持核心记账功能：配置中心、加减账/U/下发、回复某人记账、今日/昨日/历史/个人账单、撤销/清空、操作员管理、日切。', mainKeyboard());
});

bot.action('bill:start', async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  await ctx.reply('已启动。请选择功能菜单：', mainKeyboard());
});

bot.action('bill:menu', async (ctx) => {
  await ctx.answerCbQuery('菜单已展开').catch(() => {});
  await ctx.reply('请选择功能菜单：', mainKeyboard());
});

bot.command('help', sendHelp);
bot.command('帮助', sendHelp);
bot.command('service', sendService);

bot.command('address', async (ctx) => {
  await ctx.reply('点击下方按钮进入地址查询：', Markup.inlineKeyboard([
    [Markup.button.url('地址查询', 'https://t.me/trc20chaxun')]
  ]));
});


bot.command('rate', async (ctx) => {
  const n = Number((ctx.message.text.split(/\s+/)[1] || '').trim());
  if (!n || n <= 0) return ctx.reply('格式：/rate 6.95');
  await updateGroupConfig(ctx.chat.id, { rate: n });
  await ctx.reply(`汇率已设置为 ${n}`, mainKeyboard());
});

bot.command('summary', async (ctx) => {
  const s = await summary(ctx.chat.id, 'today');
  await ctx.reply(summaryText(s), mainKeyboard());
});

bot.command('fee', async (ctx) => {
  const cfg = await getGroupConfig(ctx.chat.id, ctx.from);
  if (!(await ensureOperator(ctx, cfg))) return;
  const n = Number((ctx.message.text.split(/\s+/)[1] || '').trim());
  if (!Number.isFinite(n) || n < 0) return ctx.reply('格式：/fee 12');
  await updateGroupConfig(ctx.chat.id, { fee_rate: n });
  await ctx.reply(`费率已设置为 ${n}%`, mainKeyboard());
});

bot.command('config', async (ctx) => {
  const cfg = await getGroupConfig(ctx.chat.id, ctx.from);
  await ctx.reply(configText(cfg), mainKeyboard());
});

bot.command('daycut', async (ctx) => {
  const cfg = await getGroupConfig(ctx.chat.id, ctx.from);
  if (!(await ensureOperator(ctx, cfg))) return;
  const raw = (ctx.message.text.split(/\s+/)[1] || '').trim().toLowerCase();
  if (!raw) return ctx.reply('格式：/daycut 4 或 /daycut off');
  if (raw === 'off') {
    await updateGroupConfig(ctx.chat.id, { day_cut_hour: null });
    return ctx.reply('已关闭日切。', mainKeyboard());
  }
  const hour = Number(raw);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return ctx.reply('日切时间格式错误，应为 00-23，或使用 /daycut off', mainKeyboard());
  await updateGroupConfig(ctx.chat.id, { day_cut_hour: hour });
  await ctx.reply(`已设置日切时间：${String(hour).padStart(2, '0')}:00`, mainKeyboard());
});

bot.command('today', async (ctx) => {
  const s = await summary(ctx.chat.id, 'today');
  await ctx.reply(`${summaryText(s)}

${entriesText(s.entries, '今日账单明细')}`, mainKeyboard());
});

bot.command('yesterday', async (ctx) => {
  const s = await summary(ctx.chat.id, 'yesterday');
  await ctx.reply(`${summaryText(s)}

${entriesText(s.entries, '昨日账单明细')}`, mainKeyboard());
});

bot.command('history', async (ctx) => {
  const s = await summary(ctx.chat.id, 'all');
  await ctx.reply(`${summaryText(s)}

${entriesText(s.entries, '历史账单明细')}`, mainKeyboard());
});

bot.command('me', async (ctx) => {
  const me = {
    user_id: Number(ctx.from.id),
    username: String(ctx.from.username || '').toLowerCase(),
    display_name: userDisplayName(ctx.from)
  };
  const db = await getDb();
  const entries = await db.collection('entries').find({ chat_id: ctx.chat.id, user_id: me.user_id, voided: { $ne: true } }).sort({ created_at: -1 }).limit(20).toArray();
  const ps = await periodPersonSummary(ctx.chat.id, me.user_id, 'all');
  await ctx.reply(`${personSummaryText(me.display_name, ps)}

${entriesText(entries.reverse(), '我的账单明细')}`, mainKeyboard());
});

bot.on('text', async (ctx, next) => {
  const text = normalizeCommandText(ctx.message.text || '');
  const cfg = await getGroupConfig(ctx.chat.id, ctx.from);

  if (text === '开始') return ctx.reply('已启动。请选择功能菜单：', mainKeyboard());
  if (text === '使用说明') return sendHelp(ctx);
  if (text === '机器人订制' || text === '联系客服') return sendService(ctx);
  if (text === '费率' || text === '配置' || text === '当前配置' || text === '查看配置') return ctx.reply(configText(cfg), mainKeyboard());
  if (text === '/汇率' || text === '汇率') return ctx.reply(`当前汇率：${cfg.rate}
当前费率：${cfg.fee_rate}%`, mainKeyboard());
  if (/^u\s*$/i.test(text)) return ctx.reply(`当前汇率：${cfg.rate}
1U = ${cfg.rate}`, mainKeyboard());
  if (text === '操作员列表' || text === '查看操作员') {
    if (!(await ensureOperator(ctx, cfg))) return;
    return ctx.reply(operatorsText(cfg), mainKeyboard());
  }

  if (text === '今日账单' || text === '今日总账' || text === '今天账单' || text === '今天总账' || text === '账单') {
    const s = await summary(ctx.chat.id, 'today');
    return ctx.reply(`${summaryText(s)}\n\n${entriesText(s.entries, '今日账单明细')}`, mainKeyboard());
  }

  if (text === '昨日账单' || text === '昨天账单') {
    const s = await summary(ctx.chat.id, 'yesterday');
    return ctx.reply(`${summaryText(s)}\n\n${entriesText(s.entries, '昨日账单明细')}`, mainKeyboard());
  }

  if (text === '明日账单' || text === '明天账单') {
    const s = await summary(ctx.chat.id, 'tomorrow');
    return ctx.reply(`${summaryText(s)}

${entriesText(s.entries, '明日账单明细')}`, mainKeyboard());
  }

  if (text === '历史账单' || text === '历史总账' || text === '全部账单' || text === '所有账单') {
    const s = await summary(ctx.chat.id, 'all');
    return ctx.reply(`${summaryText(s)}\n\n${entriesText(s.entries, '历史账单明细')}`, mainKeyboard());
  }

  if (text === '显示账单' || text === '个人账单' || text === '查账单' || text === '查个人账单') {
    const target = (await resolveLedgerTarget(ctx)) || {
      user_id: Number(ctx.from.id),
      username: String(ctx.from.username || '').toLowerCase(),
      display_name: userDisplayName(ctx.from)
    };
    const db = await getDb();
    const entries = await db.collection('entries').find({ chat_id: ctx.chat.id, user_id: Number(target.user_id), voided: { $ne: true } }).sort({ created_at: -1 }).limit(20).toArray();
    const ps = await periodPersonSummary(ctx.chat.id, target.user_id, 'all');
    return ctx.reply(`${personSummaryText(target.display_name, ps)}\n\n${entriesText(entries.reverse(), `${target.display_name} 的账单明细`)}`, mainKeyboard());
  }

  if (text === '我的账单' || text === '我的总账') {
    const me = {
      user_id: Number(ctx.from.id),
      username: String(ctx.from.username || '').toLowerCase(),
      display_name: userDisplayName(ctx.from)
    };
    const db = await getDb();
    const entries = await db.collection('entries').find({ chat_id: ctx.chat.id, user_id: me.user_id, voided: { $ne: true } }).sort({ created_at: -1 }).limit(20).toArray();
    const ps = await periodPersonSummary(ctx.chat.id, me.user_id, 'all');
    return ctx.reply(`${personSummaryText(me.display_name, ps)}\n\n${entriesText(entries.reverse(), '我的账单明细')}`, mainKeyboard());
  }

  if (text === '开始记账' || text === '开启记账') {
    if (!(await ensureOperator(ctx, cfg))) return;
    await updateGroupConfig(ctx.chat.id, { bookkeeping_enabled: true });
    return ctx.reply('已开启记账。', mainKeyboard());
  }

  if (text === '关闭记账' || text === '停止记账') {
    if (!(await ensureOperator(ctx, cfg))) return;
    await updateGroupConfig(ctx.chat.id, { bookkeeping_enabled: false });
    return ctx.reply('已关闭记账。', mainKeyboard());
  }

  let m = text.match(/^设置费率\s*([0-9]+(?:\.[0-9]+)?)$/);
  if (m) {
    if (!(await ensureOperator(ctx, cfg))) return;
    const fee = Number(m[1]);
    await updateGroupConfig(ctx.chat.id, { fee_rate: fee });
    return ctx.reply(`费率已设置为 ${fee}%`, mainKeyboard());
  }

  m = text.match(/^设置汇率\s*([0-9]+(?:\.[0-9]+)?)$/);
  if (m) {
    if (!(await ensureOperator(ctx, cfg))) return;
    const rate = Number(m[1]);
    await updateGroupConfig(ctx.chat.id, { rate });
    return ctx.reply(`汇率已设置为 ${rate}`, mainKeyboard());
  }

  m = text.match(/^设置日切\s*(\d{1,2})$/);
  if (m) {
    if (!(await ensureOperator(ctx, cfg))) return;
    const hour = Number(m[1]);
    if (hour < 0 || hour > 23) return ctx.reply('日切时间格式错误，应为 00-23', mainKeyboard());
    await updateGroupConfig(ctx.chat.id, { day_cut_hour: hour });
    return ctx.reply(`已设置日切时间：${String(hour).padStart(2, '0')}:00`, mainKeyboard());
  }

  if (text === '关闭日切' || text === '取消日切') {
    if (!(await ensureOperator(ctx, cfg))) return;
    await updateGroupConfig(ctx.chat.id, { day_cut_hour: null });
    return ctx.reply('已关闭日切。', mainKeyboard());
  }

  if (text === '设置所有人' || text === '开启所有人模式') {
    if (!(await ensureOperator(ctx, cfg))) return;
    await updateGroupConfig(ctx.chat.id, { operators_all: true });
    return ctx.reply('已设置群内所有人为操作员。', mainKeyboard());
  }

  if (text === '取消设置所有人' || text === '关闭所有人模式') {
    if (!(await ensureOperator(ctx, cfg))) return;
    await updateGroupConfig(ctx.chat.id, { operators_all: false });
    return ctx.reply('已取消设置群内所有人为操作员。', mainKeyboard());
  }

  if (text.includes('添加操作员')) {
    if (!(await ensureOperator(ctx, cfg))) return;
    const mention = parseAtMention(text);
    const target = await resolveTargetOrReplyHint(ctx, mention, '添加操作员');
    if (!target) return;
    const exists = (cfg.operators || []).some((x) => x.user_id === target.user_id);
    if (!exists) {
      await updateGroupConfig(ctx.chat.id, { operators: [...(cfg.operators || []), target] });
      return ctx.reply(`已添加操作员：${target.display_name}`, mainKeyboard());
    }
    return ctx.reply(`该用户已经是操作员：${target.display_name}`, mainKeyboard());
  }

  if (text.includes('删除操作员')) {
    if (!(await ensureOperator(ctx, cfg))) return;
    const mention = parseAtMention(text);
    const target = await resolveTargetOrReplyHint(ctx, mention, '删除操作员');
    if (!target) return;
    const existed = (cfg.operators || []).some((x) => x.user_id === target.user_id);
    await updateGroupConfig(ctx.chat.id, { operators: (cfg.operators || []).filter((x) => x.user_id !== target.user_id) });
    return ctx.reply(existed ? `已删除操作员：${target.display_name}` : `该用户原本就不是操作员：${target.display_name}`, mainKeyboard());
  }

  if (text === '撤销' || text === '撤回账单') {
    if (!(await ensureOperator(ctx, cfg))) return;
    const db = await getDb();
    const replyMessageId = extractReplyMessageId(ctx);
    const last = replyMessageId
      ? await db.collection('entries').findOne({ chat_id: ctx.chat.id, telegram_message_id: replyMessageId, voided: { $ne: true } }, { sort: { created_at: -1 } })
      : await db.collection('entries').findOne(
          { chat_id: ctx.chat.id, voided: { $ne: true }, actor_user_id: Number(ctx.from.id) },
          { sort: { created_at: -1 } }
        );
    if (!last) return ctx.reply(replyMessageId ? '未找到这条回复消息对应的可撤销账单。' : '你暂无可撤销记录。', mainKeyboard());
    await db.collection('entries').updateOne({ _id: last._id }, { $set: { voided: true, voided_at: new Date(), voided_by: Number(ctx.from.id) } });
    return ctx.reply(`已撤销记录：${last.display_name} ${last.kind === 'income' ? '+' : '-'}${last.amount_cny}`, mainKeyboard());
  }

  if (text === '重置' || text === '清零' || text === '删除账单' || text === '清空账单') {
    if (!(await ensureOperator(ctx, cfg))) return;
    const db = await getDb();
    const replyMessageId = extractReplyMessageId(ctx);
    if (replyMessageId) {
      const target = await db.collection('entries').findOne({ chat_id: ctx.chat.id, telegram_message_id: replyMessageId, voided: { $ne: true } }, { sort: { created_at: -1 } });
      if (!target) return ctx.reply('未找到这条回复消息对应的账单。', mainKeyboard());
      await db.collection('entries').updateOne(
        { _id: target._id },
        { $set: { voided: true, voided_at: new Date(), voided_by: Number(ctx.from.id), reset_mark: true } }
      );
      return ctx.reply(`已删除单条账单：${target.display_name} ${target.kind === 'income' ? '+' : '-'}${target.amount_cny}`, mainKeyboard());
    }
    const currentKey = getDateKeyByCut(new Date(), cfg.day_cut_hour);
    await db.collection('entries').updateMany(
      { chat_id: ctx.chat.id, bill_date: currentKey, voided: { $ne: true } },
      { $set: { voided: true, voided_at: new Date(), voided_by: Number(ctx.from.id), reset_mark: true } }
    );
    return ctx.reply('当前账期账单已清空。', mainKeyboard());
  }

  if (/^\d+(\.\d+)?\s*\/\s*\d+(\.\d+)?$/.test(text)) {
    const [a, b] = text.split('/').map((x) => Number(x.trim()));
    return ctx.reply(`计算结果：${round2(a / b)}`, mainKeyboard());
  }

  const parsed = parseLedgerText(text);
  if (parsed) {
    const handled = await processLedger(ctx, parsed, await resolveLedgerTarget(ctx));
    if (handled) return;
  }

  return next();
});

bot.action('bill:help', async (ctx) => {
  await ctx.answerCbQuery();
  await sendHelp(ctx);
});

bot.action('bill:service', async (ctx) => {
  await ctx.answerCbQuery();
  await sendService(ctx);
});

bot.action('bill:config', async (ctx) => {
  await ctx.answerCbQuery();
  const cfg = await getGroupConfig(ctx.chat.id);
  await ctx.reply(configText(cfg), mainKeyboard());
});

bot.action('bill:operators', async (ctx) => {
  await ctx.answerCbQuery();
  const cfg = await getGroupConfig(ctx.chat.id, ctx.from);
  if (!(await isOperator(ctx, cfg))) {
    return ctx.reply('你不是操作员，无法查看操作员列表。', mainKeyboard());
  }
  await ctx.reply(operatorsText(cfg), mainKeyboard());
});

bot.action('bill:my', async (ctx) => {
  await ctx.answerCbQuery();
  const me = await periodPersonSummary(ctx.chat.id, ctx.from.id, 'all');
  await ctx.reply(`${personSummaryText(userDisplayName(ctx.from), me)}

${entriesText(me.rows.slice(-20), '我的账单明细')}`, mainKeyboard());
});

bot.action('bill:person', async (ctx) => {
  await ctx.answerCbQuery('请选择要查看的群成员');
  const { buttons, hasMore } = await recentMemberButtons(ctx.chat.id, 0);
  if (!buttons.length) {
    return ctx.reply('当前还没有可选成员。先让群成员发言或产生记账记录后再查看。', mainKeyboard());
  }
  const rows = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  if (hasMore) rows.push([Markup.button.callback('更多成员', 'bill:person_page:1')]);
  await ctx.reply('请选择要查看个人账单的群成员：', Markup.inlineKeyboard(rows));
});

bot.action(/bill:person_page:(\d+)/, async (ctx) => {
  await ctx.answerCbQuery();
  const page = Number(ctx.match[1] || 0);
  const { buttons, hasMore } = await recentMemberButtons(ctx.chat.id, page);
  if (!buttons.length) {
    return ctx.reply('没有更多成员了。', mainKeyboard());
  }
  const rows = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  if (hasMore) rows.push([Markup.button.callback('更多成员', `bill:person_page:${page + 1}`)]);
  await ctx.reply('更多群成员：', Markup.inlineKeyboard(rows));
});

bot.action(/bill:person:(\d+)/, async (ctx) => {
  await ctx.answerCbQuery();
  const userId = Number(ctx.match[1]);
  const db = await getDb();
  const cached = await db.collection('user_cache').findOne({ chat_id: ctx.chat.id, user_id: userId });
  const displayName = cached?.display_name || cached?.username || String(userId);
  const ps = await periodPersonSummary(ctx.chat.id, userId, 'all');
  await ctx.reply(`${personSummaryText(displayName, ps)}

${entriesText(ps.rows.slice(-20), `${displayName} 的账单明细`)}`, mainKeyboard());
});

bot.action(/bill:(today|yesterday|all)/, async (ctx) => {
  const mode = ctx.match[1] === 'all' ? 'all' : ctx.match[1];
  await ctx.answerCbQuery();
  const s = await summary(ctx.chat.id, mode);
  await ctx.reply(`${summaryText(s)}\n\n${entriesText(s.entries, summaryTitle(mode))}`, mainKeyboard());
});

(async () => {
  await getDb();
  await ensureIndexes();
  await bot.launch();
  console.log('settlement-bot started');
})();

async function shutdown(signal) {
  try {
    bot.stop(signal);
    await mongo.close(true);
  } catch (error) {
    console.error('shutdown error', error);
  } finally {
    process.exit(0);
  }
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
