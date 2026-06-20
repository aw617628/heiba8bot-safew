'use strict'

const express = require('express')
const asyncHandler = require('express-async-handler')
const fs = require('fs')
const path = require('path')
const { MongoClient } = require('mongodb')

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'safew.config.json'), 'utf8'))
const envPath = path.join(__dirname, '..', '.env')
const envText = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : ''
const env = Object.fromEntries(envText.split(/\r?\n/).filter(Boolean).filter(line => !line.startsWith('#')).map(line => {
  const i = line.indexOf('=')
  return [line.slice(0, i), line.slice(i + 1)]
}))

const mongo = new MongoClient(env.MONGO_URL || 'mongodb://127.0.0.1:27017')
const DB_NAME = env.DB_NAME || 'settlement_bot'
const DEFAULT_RATE = Number(env.DEFAULT_RATE || 6.95)
const DEFAULT_FEE = Number(env.DEFAULT_FEE || 0)
const SERVICE_CONTACT = env.SERVICE_CONTACT || '@zz999666fei'

function round2(n) { return Math.round(Number(n) * 100) / 100 }
async function getDb() { await mongo.connect(); return mongo.db(DB_NAME) }

async function sendMessage(chatId, text, extra = {}) {
  const response = await fetch(`${cfg.SAFEW_API_BASE}/bot${cfg.SAFEW_BOT_TOKEN}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: chatId, text, ...extra })
  })
  return response.json()
}

function helpText() {
  return [
    '📚 记账助手使用说明',
    '',
    '【配置中心】',
    '设置费率10 / *10',
    '设置汇率7.2',
    '配置 / 当前配置 / /config',
    '开始记账 / 关闭记账',
    '设置所有人 / 取消设置所有人',
    '设置操作员 @某人',
    '取消操作员 @某人',
    '查看操作员',
    '设置日切04 / 关闭日切',
    '',
    '【记账指令】',
    '+10000',
    '-10000',
    '+1000U',
    '下发5000 / 下发5000U',
    '+1000 备注',
    '+1000 @某人 备注',
    '回复某人后发送记账指令',
    '/汇率 / 汇率 / U',
    '',
    '【账单系统】',
    '今日账单 / 账单 / /today',
    '昨日账单 / /yesterday',
    '历史账单 / 所有账单 / /history',
    '显示账单 / 查账单',
    '我的账单 / /me',
    '撤销 / 撤回账单',
    '清零 / 重置 / 删除账单',
    '',
    '【其它】',
    '联系客服'
  ].join('\n')
}

async function sendMenu(chatId) {
  const keyboard = [
    ['配置', '今日账单'],
    ['/汇率', '我的账单'],
    ['使用说明', '联系客服']
  ]
  return sendMessage(chatId, '👇 请选择功能菜单', { reply_markup: { keyboard, resize_keyboard: true } })
}

async function getGroupConfig(chatId, actor = null) {
  const db = await getDb()
  const groups = db.collection('groups')
  let row = await groups.findOne({ chat_id: chatId })
  if (!row) {
    const initialOperators = actor ? [{ user_id: Number(actor.id), username: String(actor.username || '').toLowerCase(), display_name: userDisplayName(actor) }] : []
    row = { chat_id: chatId, rate: DEFAULT_RATE, fee_rate: DEFAULT_FEE, bookkeeping_enabled: true, operators_all: false, operators: initialOperators, day_cut_hour: null, created_at: new Date(), updated_at: new Date() }
    await groups.insertOne(row)
  }
  return row
}

async function updateGroupConfig(chatId, patch) {
  const db = await getDb()
  await db.collection('groups').updateOne({ chat_id: chatId }, { $set: { ...patch, updated_at: new Date() } }, { upsert: true })
  return getGroupConfig(chatId)
}

function getDateKeyByCut(date = new Date(), dayCutHour = null) {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false })
  const parts = Object.fromEntries(fmt.formatToParts(date).filter(p => p.type !== 'literal').map(p => [p.type, p.value]))
  const hour = Number(parts.hour)
  if (dayCutHour !== null && hour < Number(dayCutHour)) {
    const d = new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)))
    d.setUTCDate(d.getUTCDate() - 1)
    return d.toISOString().slice(0, 10)
  }
  return `${parts.year}-${parts.month}-${parts.day}`
}

function previousDateKey(dateKey) { const d = new Date(`${dateKey}T00:00:00.000Z`); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10) }
function userDisplayName(from) { return [from?.first_name, from?.last_name].filter(Boolean).join(' ') || from?.username || String(from?.id || '') }
function parseAtMention(text) { const m = String(text || '').match(/@([A-Za-z0-9_]{3,})/); return m ? m[1].toLowerCase() : null }
function stripMentionFromText(text) { return String(text || '').replace(/\s*@([A-Za-z0-9_]{3,})/g, ' ').replace(/\s+/g, ' ').trim() }

async function cacheUser(message) {
  const db = await getDb()
  const from = message.from || {}
  await db.collection('user_cache').updateOne(
    { chat_id: message.chat.id, user_id: Number(from.id) },
    { $set: { chat_id: message.chat.id, user_id: Number(from.id), username: String(from.username || '').toLowerCase(), display_name: userDisplayName(from), updated_at: new Date() } },
    { upsert: true }
  )
}

async function resolveTargetUser(message) {
  const db = await getDb()
  if (message.reply_to_message?.from) {
    const from = message.reply_to_message.from
    return { user_id: Number(from.id), username: String(from.username || '').toLowerCase(), display_name: userDisplayName(from) }
  }
  const mention = parseAtMention(message.text || '')
  if (mention) {
    const row = await db.collection('user_cache').findOne({ chat_id: message.chat.id, username: mention })
    if (row) return { user_id: Number(row.user_id), username: String(row.username || '').toLowerCase(), display_name: row.display_name || row.username || String(row.user_id) }
  }
  return { user_id: Number(message.from.id), username: String(message.from.username || '').toLowerCase(), display_name: userDisplayName(message.from) }
}

function parseAmountToken(token) {
  const s = String(token || '').trim()
  if (!s) return null
  let m = s.match(/^([+-]?\d+(?:\.\d+)?)\s*\*\s*(\d+(?:\.\d+)?)%\s*(?:\/\s*(\d+(?:\.\d+)?))?\s*(u)?$/i)
  if (m) return { amount: round2(Math.abs(Number(m[1])) * Number(m[2]) / 100), sign: Number(m[1]) >= 0 ? 1 : -1, rateOverride: m[3] ? Number(m[3]) : null, isU: Boolean(m[4]) }
  m = s.match(/^([+-]?\d+(?:\.\d+)?)\s*(?:\/\s*(\d+(?:\.\d+)?))?\s*(u)?$/i)
  if (m) return { amount: Math.abs(Number(m[1])), sign: Number(m[1]) >= 0 ? 1 : -1, rateOverride: m[2] ? Number(m[2]) : null, isU: Boolean(m[3]) }
  return null
}

function parseLedgerText(text) {
  const t = stripMentionFromText(String(text || '').trim())
  let m = t.match(/^(下发)\s*(-?\d+(?:\.\d+)?(?:\s*\*\s*\d+(?:\.\d+)?%)?(?:\s*\/\s*\d+(?:\.\d+)?)?u?)\s*(.*)$/i)
  if (m) return { kind: 'payout', parsed: parseAmountToken(m[2]), note: (m[3] || '').trim() }
  m = t.match(/^([+-]\d+(?:\.\d+)?(?:\s*\*\s*\d+(?:\.\d+)?%)?(?:\s*\/\s*\d+(?:\.\d+)?)?u?)\s*(.*)$/i)
  if (m) {
    const parsed = parseAmountToken(m[1])
    return { kind: parsed && parsed.sign >= 0 ? 'income' : 'payout', parsed, note: (m[2] || '').trim() }
  }
  m = t.match(/^\*\s*([0-9]+(?:\.[0-9]+)?)\s*$/)
  if (m) return { kind: 'fee-only', feeRate: Number(m[1]) }
  return null
}

function computeAmounts({ rawAmount, rate, forceUsdt = false, overrideRate = null }) {
  const usedRate = round2(overrideRate || rate)
  if (forceUsdt) return { amountUsdt: round2(rawAmount), amountCny: round2(rawAmount * usedRate), usedRate }
  return { amountCny: round2(rawAmount), amountUsdt: round2(rawAmount / usedRate), usedRate }
}

async function addEntry(doc) {
  const db = await getDb()
  const res = await db.collection('entries').insertOne({ ...doc, created_at: new Date(), voided: false })
  return { ...doc, _id: res.insertedId }
}

async function getEntries(chatId, mode = 'today') {
  const db = await getDb()
  const cfgRow = await getGroupConfig(chatId)
  const current = getDateKeyByCut(new Date(), cfgRow.day_cut_hour)
  const q = { chat_id: chatId, voided: { $ne: true } }
  if (mode === 'today') q.bill_date = current
  if (mode === 'yesterday') q.bill_date = previousDateKey(current)
  return db.collection('entries').find(q).sort({ created_at: 1 }).toArray()
}

async function summary(chatId, mode = 'today') {
  const cfgRow = await getGroupConfig(chatId)
  const entries = await getEntries(chatId, mode)
  const incomes = entries.filter(x => x.kind === 'income')
  const payouts = entries.filter(x => x.kind === 'payout')
  const totalIncomeCny = round2(incomes.reduce((s, x) => s + x.amount_cny, 0))
  const totalIncomeU = round2(incomes.reduce((s, x) => s + x.amount_usdt, 0))
  const totalPayoutU = round2(payouts.reduce((s, x) => s + x.amount_usdt, 0))
  const shouldPayU = round2(totalIncomeU * (1 - cfgRow.fee_rate / 100))
  const unpaidU = round2(shouldPayU - totalPayoutU)
  return { cfg: cfgRow, entries, incomeCount: incomes.length, payoutCount: payouts.length, totalIncomeCny, totalIncomeU, totalPayoutU, shouldPayU, unpaidU, mode }
}

async function personSummary(chatId, userId) {
  const db = await getDb()
  const rows = await db.collection('entries').find({ chat_id: chatId, user_id: Number(userId), voided: { $ne: true } }).sort({ created_at: 1 }).toArray()
  const incomes = rows.filter(x => x.kind === 'income')
  const payouts = rows.filter(x => x.kind === 'payout')
  const totalIncomeCny = round2(incomes.reduce((s, x) => s + x.amount_cny, 0))
  const totalIncomeU = round2(incomes.reduce((s, x) => s + x.amount_usdt, 0))
  const totalPayoutU = round2(payouts.reduce((s, x) => s + x.amount_usdt, 0))
  return { rows, incomeCount: incomes.length, payoutCount: payouts.length, totalIncomeCny, totalIncomeU, totalPayoutU, unpaidU: round2(totalIncomeU - totalPayoutU) }
}

function summaryTitle(mode) { if (mode === 'yesterday') return '昨日账单'; if (mode === 'all') return '历史账单'; return '今日账单' }
function summaryText(s) {
  return [`📒 ${summaryTitle(s.mode)}`, '', `✅ 已入款（${s.incomeCount}笔）：${s.totalIncomeCny}`, `💰 折合入账：${s.totalIncomeU}U`, `✅ 已下发（${s.payoutCount}笔）：${s.totalPayoutU}U`, `💱 汇率：${s.cfg.rate}`, `📉 费率：${s.cfg.fee_rate}%`, `🧮 应下发：${s.shouldPayU}U`, `🕒 未下发：${s.unpaidU}U`].join('\n')
}
function entriesText(entries, title='账单明细') {
  if (!entries.length) return `📄 ${title}\n\n暂无记录`
  return `📄 ${title}\n\n` + entries.slice(-20).map((e, i) => `${i+1}. ${(e.display_name||e.username||e.user_id)} ${e.kind === 'income' ? '入款' : '下发'} ${e.kind === 'income' ? '+' : '-'}${e.amount_cny} (${e.amount_usdt}U @${e.rate_snapshot})${e.note ? ' ' + e.note : ''}`).join('\n')
}
function personSummaryText(displayName, s) {
  return [
    `👤 ${displayName} 的账单`,
    '',
    `✅ 已入款（${s.incomeCount}笔）：${s.totalIncomeCny}`,
    `💰 折合入账：${s.totalIncomeU}U`,
    `✅ 已下发（${s.payoutCount}笔）：${s.totalPayoutU}U`,
    `🕒 未下发：${s.unpaidU}U`
  ].join('\n')
}
async function findEntryByReply(message) {
  const replyId = Number(message?.reply_to_message?.message_id || 0)
  if (!replyId) return null
  const db = await getDb()
  return db.collection('entries').findOne({ chat_id: message.chat.id, telegram_message_id: replyId, voided: { $ne: true } }, { sort: { created_at: -1 } })
}
async function findLastActorEntry(chatId, actorUserId) {
  const db = await getDb()
  return db.collection('entries').findOne({ chat_id: chatId, voided: { $ne: true }, actor_user_id: Number(actorUserId) }, { sort: { created_at: -1 } })
}
function canManageEntry(message, entry) {
  if (!entry) return false
  return Number(entry.actor_user_id) === Number(message?.from?.id)
}
function configText(cfgRow) {
  return ['⚙️ 当前配置', `汇率：${cfgRow.rate}`, `费率：${cfgRow.fee_rate}%`, `记账状态：${cfgRow.bookkeeping_enabled ? '已开启' : '已关闭'}`, `所有人操作员：${cfgRow.operators_all ? '是' : '否'}`, `操作员数量：${(cfgRow.operators || []).length}`, `日切：${cfgRow.day_cut_hour == null ? '未设置' : String(cfgRow.day_cut_hour).padStart(2,'0') + ':00'}`].join('\n')
}

function operatorsText(cfgRow) {
  const ops = cfgRow.operators || []
  if (!ops.length) return ['👥 操作员列表', '', '当前没有单独设置操作员。', `所有人操作员：${cfgRow.operators_all ? '是' : '否'}`].join('\n')
  return ['👥 操作员列表', '', ...ops.map((x, i) => `${i + 1}. ${x.display_name || x.username || x.user_id}`), '', `所有人操作员：${cfgRow.operators_all ? '是' : '否'}`].join('\n')
}

async function isOperator(message, cfgRow) {
  const userId = Number(message?.from?.id)
  const username = String(message?.from?.username || '').toLowerCase()
  if (cfgRow.operators_all) return true
  return (cfgRow.operators || []).some((x) => x.user_id === userId || (username && x.username === username))
}

async function ensureOperator(message, cfgRow) {
  if (!(await isOperator(message, cfgRow))) {
    await sendMessage(message.chat.id, '你不是操作员，无法执行该操作。')
    return false
  }
  return true
}

async function handleCallbackQuery(callbackQuery) {
  const chatId = callbackQuery?.message?.chat?.id
  const data = String(callbackQuery?.data || '')
  if (!chatId || !data) return
  if (data === 'menu:config') { const cfgRow = await getGroupConfig(chatId); await sendMessage(chatId, configText(cfgRow)); return }
  if (data === 'menu:today') { const s = await summary(chatId, 'today'); await sendMessage(chatId, `${summaryText(s)}\n\n${entriesText(s.entries, '今日账单明细')}`); return }
  if (data === 'menu:rate') { const cfgRow = await getGroupConfig(chatId); await sendMessage(chatId, `当前汇率：${cfgRow.rate}\n当前费率：${cfgRow.fee_rate}%`); return }
  if (data === 'menu:me') {
    const from = callbackQuery?.from || {}
    const me = { user_id: Number(from.id), username: String(from.username || '').toLowerCase(), display_name: userDisplayName(from) }
    const ps = await personSummary(chatId, me.user_id)
    await sendMessage(chatId, `${personSummaryText(me.display_name, ps)}\n\n${entriesText(ps.rows, '我的账单明细')}`)
    return
  }
  if (data === 'menu:help') { await sendMessage(chatId, helpText()); return }
  if (data === 'menu:service') { await sendMessage(chatId, `📞 联系客服：${SERVICE_CONTACT}`); return }
}

async function handleTextMessage(message) {
  const chatId = message?.chat?.id
  const text = String(message?.text || '').trim()
  if (!chatId || !text) return
  await cacheUser(message)
  const cfgRow = await getGroupConfig(chatId, message.from)

  if (/^\/start$/i.test(text) || /^\/help$/i.test(text) || text === '使用说明') {
    await sendMessage(chatId, helpText())
    await sendMenu(chatId)
    return
  }
  if (text === '/汇率' || text === '汇率' || /^u$/i.test(text)) { await sendMessage(chatId, `当前汇率：${cfgRow.rate}\n当前费率：${cfgRow.fee_rate}%`); return }
  if (text === '配置' || text === '当前配置' || text === '查看配置' || /^\/config$/i.test(text)) { await sendMessage(chatId, configText(cfgRow)); return }
  if (/^\/me$/i.test(text) || text === '我的账单' || text === '我的总账') {
    const me = { user_id: Number(message.from.id), username: String(message.from.username || '').toLowerCase(), display_name: userDisplayName(message.from) }
    const ps = await personSummary(chatId, me.user_id)
    await sendMessage(chatId, `${personSummaryText(me.display_name, ps)}\n\n${entriesText(ps.rows, '我的账单明细')}`)
    return
  }
  let m = text.match(/^设置汇率\s*([0-9]+(?:\.[0-9]+)?)$/)
  if (m) { if (!(await ensureOperator(message, cfgRow))) return; await updateGroupConfig(chatId, { rate: Number(m[1]) }); await sendMessage(chatId, `汇率已设置为 ${Number(m[1])}`); return }
  m = text.match(/^设置费率\s*([0-9]+(?:\.[0-9]+)?)$/)
  if (m) { if (!(await ensureOperator(message, cfgRow))) return; await updateGroupConfig(chatId, { fee_rate: Number(m[1]) }); await sendMessage(chatId, `费率已设置为 ${Number(m[1])}%`); return }
  if (text === '开始记账' || text === '开启记账') { if (!(await ensureOperator(message, cfgRow))) return; await updateGroupConfig(chatId, { bookkeeping_enabled: true }); await sendMessage(chatId, '已开启记账。'); return }
  if (text === '关闭记账' || text === '停止记账') { if (!(await ensureOperator(message, cfgRow))) return; await updateGroupConfig(chatId, { bookkeeping_enabled: false }); await sendMessage(chatId, '已关闭记账。'); return }
  if (text === '设置所有人' || text === '开启所有人模式') { if (!(await ensureOperator(message, cfgRow))) return; await updateGroupConfig(chatId, { operators_all: true }); await sendMessage(chatId, '已设置当前会话所有人为操作员。'); return }
  if (text === '取消设置所有人' || text === '关闭所有人模式') { if (!(await ensureOperator(message, cfgRow))) return; await updateGroupConfig(chatId, { operators_all: false }); await sendMessage(chatId, '已取消当前会话所有人操作员模式。'); return }
  if (text === '查看操作员' || text === '操作员列表') { if (!(await ensureOperator(message, cfgRow))) return; await sendMessage(chatId, operatorsText(cfgRow)); return }
  if (text.includes('设置操作员') || text.includes('添加操作员')) { if (!(await ensureOperator(message, cfgRow))) return; const target = await resolveTargetUser(message); if (!target || target.user_id === Number(message.from.id) && !message.reply_to_message && !parseAtMention(text)) { await sendMessage(chatId, '请 @用户 或回复用户消息后发送“设置操作员”。'); return } const exists = (cfgRow.operators || []).some((x) => x.user_id === target.user_id); if (!exists) { await updateGroupConfig(chatId, { operators: [...(cfgRow.operators || []), target] }); await sendMessage(chatId, `已添加操作员：${target.display_name}`); return } await sendMessage(chatId, `该用户已经是操作员：${target.display_name}`); return }
  if (text.includes('取消操作员') || text.includes('删除操作员')) { if (!(await ensureOperator(message, cfgRow))) return; const target = await resolveTargetUser(message); if (!target || target.user_id === Number(message.from.id) && !message.reply_to_message && !parseAtMention(text)) { await sendMessage(chatId, '请 @用户 或回复用户消息后发送“取消操作员”。'); return } const existed = (cfgRow.operators || []).some((x) => x.user_id === target.user_id); await updateGroupConfig(chatId, { operators: (cfgRow.operators || []).filter((x) => x.user_id !== target.user_id) }); await sendMessage(chatId, existed ? `已删除操作员：${target.display_name}` : `该用户原本就不是操作员：${target.display_name}`); return }
  m = text.match(/^设置日切\s*(\d{1,2})$/)
  if (m) { if (!(await ensureOperator(message, cfgRow))) return; const hour = Number(m[1]); if (hour < 0 || hour > 23) { await sendMessage(chatId, '日切时间格式错误，应为 00-23'); return } await updateGroupConfig(chatId, { day_cut_hour: hour }); await sendMessage(chatId, `已设置日切时间：${String(hour).padStart(2,'0')}:00`); return }
  if (text === '关闭日切' || text === '取消日切') { if (!(await ensureOperator(message, cfgRow))) return; await updateGroupConfig(chatId, { day_cut_hour: null }); await sendMessage(chatId, '已关闭日切。'); return }
  if (/^\/today$/i.test(text) || text === '今日账单' || text === '账单') { const s = await summary(chatId, 'today'); await sendMessage(chatId, `${summaryText(s)}\n\n${entriesText(s.entries, '今日账单明细')}`); return }
  if (/^\/yesterday$/i.test(text) || text === '昨日账单' || text === '昨天账单') { const s = await summary(chatId, 'yesterday'); await sendMessage(chatId, `${summaryText(s)}\n\n${entriesText(s.entries, '昨日账单明细')}`); return }
  if (/^\/history$/i.test(text) || text === '历史账单' || text === '所有账单') { const s = await summary(chatId, 'all'); await sendMessage(chatId, `${summaryText(s)}\n\n${entriesText(s.entries, '历史账单明细')}`); return }
  if (text === '显示账单' || text === '查账单' || text === '个人账单' || text === '查个人账单') {
    const target = await resolveTargetUser(message)
    const ps = await personSummary(chatId, target.user_id)
    await sendMessage(chatId, `${personSummaryText(target.display_name, ps)}\n\n${entriesText(ps.rows, `${target.display_name} 的账单明细`)}`)
    return
  }
  if (text === '撤销' || text === '撤回账单') {
    if (!(await ensureOperator(message, cfgRow))) return
    const target = await findEntryByReply(message) || await findLastActorEntry(chatId, message.from.id)
    if (!target) { await sendMessage(chatId, message.reply_to_message ? '未找到这条回复消息对应的可撤销账单。' : '你暂无可撤销记录。'); return }
    if (!canManageEntry(message, target)) { await sendMessage(chatId, '只能撤销你自己创建的账单。'); return }
    const db = await getDb()
    await db.collection('entries').updateOne({ _id: target._id }, { $set: { voided: true, voided_at: new Date(), voided_by: Number(message.from.id) } })
    await sendMessage(chatId, `已撤销记录：${target.display_name} ${target.kind === 'income' ? '+' : '-'}${target.amount_cny}`)
    return
  }
  if (text === '重置' || text === '清零' || text === '删除账单' || text === '清空账单') {
    if (!(await ensureOperator(message, cfgRow))) return
    const db = await getDb()
    const target = await findEntryByReply(message)
    if (target) {
      if (!canManageEntry(message, target)) { await sendMessage(chatId, '只能删除你自己创建的账单。'); return }
      await db.collection('entries').updateOne({ _id: target._id }, { $set: { voided: true, voided_at: new Date(), voided_by: Number(message.from.id), reset_mark: true } })
      await sendMessage(chatId, `已删除单条账单：${target.display_name} ${target.kind === 'income' ? '+' : '-'}${target.amount_cny}`)
      return
    }
    const currentKey = getDateKeyByCut(new Date(), cfgRow.day_cut_hour)
    await db.collection('entries').updateMany(
      { chat_id: chatId, bill_date: currentKey, voided: { $ne: true }, actor_user_id: Number(message.from.id) },
      { $set: { voided: true, voided_at: new Date(), voided_by: Number(message.from.id), reset_mark: true } }
    )
    await sendMessage(chatId, '已清空你当前账期创建的账单。')
    return
  }

  const parsedText = parseLedgerText(text)
  if (!cfgRow.bookkeeping_enabled && parsedText) { await sendMessage(chatId, '当前群已关闭记账。'); return }
  if (parsedText?.kind === 'fee-only') { if (!(await ensureOperator(message, cfgRow))) return; await updateGroupConfig(chatId, { fee_rate: parsedText.feeRate }); await sendMessage(chatId, `费率已设置为 ${parsedText.feeRate}%`); return }
  if (parsedText?.parsed) {
    if (!(await ensureOperator(message, cfgRow))) return
    const target = await resolveTargetUser(message)
    const computed = computeAmounts({ rawAmount: parsedText.parsed.amount, rate: cfgRow.rate, forceUsdt: parsedText.parsed.isU, overrideRate: parsedText.parsed.rateOverride })
    const entry = await addEntry({ chat_id: chatId, user_id: target.user_id, username: target.username, display_name: target.display_name, actor_user_id: Number(message.from.id), actor_username: String(message.from.username || '').toLowerCase(), actor_display_name: userDisplayName(message.from), kind: parsedText.kind, amount_cny: computed.amountCny, amount_usdt: computed.amountUsdt, rate_snapshot: computed.usedRate, fee_snapshot: cfgRow.fee_rate, text_raw: text, note: parsedText.note || '', bill_date: getDateKeyByCut(new Date(), cfgRow.day_cut_hour), telegram_message_id: Number(message.message_id || 0) })
    const s = await summary(chatId, 'today')
    await sendMessage(chatId, `${entry.kind === 'income' ? '已入款' : '已下发'}：${entry.amount_cny} / ${entry.rate_snapshot} = ${entry.amount_usdt}U${entry.note ? `\n备注：${entry.note}` : ''}\n对象：${entry.display_name}\n\n${summaryText(s)}`)
    return
  }

  if (text === '联系客服') { await sendMessage(chatId, `📞 联系客服：${SERVICE_CONTACT}`); return }
  if (text === '个人账单') { await sendMessage(chatId, '请在群里使用“个人账单”按钮查看群成员个人账单，或回复某人消息后发送“显示账单”。'); return }
}

async function getUpdates(offset) {
  const response = await fetch(`${cfg.SAFEW_API_BASE}/bot${cfg.SAFEW_BOT_TOKEN}/getUpdates`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ offset, timeout: 20, allowed_updates: ['message','business_message','edited_business_message','my_chat_member','chat_member','callback_query'] }) })
  return response.json()
}

async function startLongPolling() {
  let offset = 0
  while (true) {
    try {
      const data = await getUpdates(offset)
      const updates = Array.isArray(data?.result) ? data.result : []
      for (const update of updates) {
        offset = Math.max(offset, Number(update.update_id || 0) + 1)
        const incoming = update.message || update.business_message || update.edited_business_message || update.channel_post || update.edited_message; if (update.callback_query) { console.log('SafeW update type:', Object.keys(update).join(',')); await handleCallbackQuery(update.callback_query) } else if (incoming) { console.log('SafeW update type:', Object.keys(update).join(',')); await handleTextMessage(incoming) }
      }
    } catch (error) {
      console.error('SafeW polling error:', error.message)
      await new Promise(resolve => setTimeout(resolve, 3000))
    }
  }
}

async function run() {
  if (!cfg.SAFEW_BOT_TOKEN) throw new Error('Missing SAFEW_BOT_TOKEN in safew.config.json')
  await getDb()
  const app = express()
  app.use(express.json())
  app.post('/updates', asyncHandler(async (req, res) => { if (req.body?.message) await handleTextMessage(req.body.message); res.sendStatus(200) }))
  app.get('/health', asyncHandler(async (req, res) => { res.json({ ok: true, service: 'settlement-bot-safew' }) }))
  app.listen(cfg.SAFEW_PORT, cfg.SAFEW_BIND_IP4, async () => {
    console.log(`SafeW settlement bot listening on ${cfg.SAFEW_BIND_IP4}:${cfg.SAFEW_PORT}`)
    startLongPolling().catch(err => console.error('SafeW polling fatal:', err.message))
  })
}

run().catch((err) => { console.error(err); process.exit(1) })
