const fs = require('fs');
const path = require('path');
const file = path.join(__dirname, 'src', 'index.js');
const text = fs.readFileSync(file, 'utf8');
const regexChecks = [
  /person_page/,
  /更多成员/,
  /没有更多成员了/,
  /skip = Math\.max\(0, Number\(page\) \|\| 0\) \* limit/,
  /async function recentMemberButtons\(chatId, page = 0\)/,
  /aggregate\(\[/,
  /latest_at/,
  /voided: \{ \$ne: true \}/,
  /请选择要查看的群成员/,
  /当前还没有可选成员/,
  /bill:person:\(\\d\+\)/,
  /bot\.command\('today'/,
  /bot\.command\('yesterday'/,
  /bot\.command\('history'/,
  /bot\.command\('me'/,
  /bot\.command\('fee'/,
  /bot\.command\('config'/,
  /bot\.command\('daycut'/,
  /我的账单明细/
];
const missing = regexChecks.filter((r) => !r.test(text)).map(String);
if (missing.length) {
  console.error('Missing checks:\n' + missing.join('\n'));
  process.exit(1);
}
console.log('smoke-test ok');
