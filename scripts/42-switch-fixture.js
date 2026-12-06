/*
 * 42-switch-fixture.js —— 「换片判定」判别式验收
 *
 * 背景（真页面实测）：
 *   B 站播放器播完本 P 会自动进下一 P，URL 变 ?p=73、<video>.duration 由 744s 变 773s，
 *   新的分片时间轴又从 0 开始。旧实现把它当成「同一支视频重建 MediaSource」，
 *   于是把下一 P 的分片重定基后拼进成品（实测 rebased=13、成品文件名 773s）。
 *
 * 判据在 extension/xg-timeline.js 的两个纯函数里：
 *   durationShift(curDur, partDur)  —— 时长偏移是否超过容差
 *   updatePartDuration(cur, part, frozen) —— 本 P 时长怎么更新（冻结 / 换片）
 *
 * 本脚本用好样本 / 坏样本各跑一次，证明判据真的有鉴别力（0 命中 ≠ 生效）。
 *
 * 跑法：node scripts/42-switch-fixture.js
 * 期望：rc=0，报告写到 evidence/fixture/switch-report.json
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const XGTimeline = require(path.join(ROOT, 'extension', 'xg-timeline.js'));

const REPORT_DIR = path.join(ROOT, 'evidence', 'fixture');
const REPORT = path.join(REPORT_DIR, 'switch-report.json');

const results = [];
let failed = 0;

function check(name, cond, detail) {
  const ok = !!cond;
  if (!ok) failed++;
  results.push({ name, ok, detail: detail === undefined ? '' : String(detail) });
  console.log((ok ? '[PASS] ' : '[FAIL] ') + name + (detail === undefined ? '' : '  ' + detail));
}

// ---------------------------------------------------------------- 样本常量
const PART_72 = 744;          // B 站 p=72 的时长（秒）
const PART_73 = 773;          // B 站 p=73 的时长（秒）

// ================================================================ 1) durationShift
// 坏样本：下一 P 的时长（差 29 秒）必须判「已换片」
{
  const r = XGTimeline.durationShift(PART_73, PART_72);
  check('换片判据·坏样本（744s → 773s）应判 shifted', r.shifted === true,
    'shifted=' + r.shifted + ' delta=' + r.delta + ' tol=' + r.tol);
}

// 好样本：同一支视频的 duration 微抖（0.3 秒）必须判「没换片」
{
  const r = XGTimeline.durationShift(744.3, PART_72);
  check('换片判据·好样本（744s → 744.3s）应判未换片', r.shifted === false,
    'shifted=' + r.shifted + ' delta=' + r.delta + ' tol=' + r.tol);
}

// 好样本：完全相同
{
  const r = XGTimeline.durationShift(PART_72, PART_72);
  check('换片判据·好样本（744s → 744s）应判未换片', r.shifted === false, 'delta=' + r.delta);
}

// 边界：拿不到时长（0 / NaN）时不得判换片 —— 否则页面还没加载完就会误杀整轮抓取
{
  const a = XGTimeline.durationShift(0, PART_72);
  const b = XGTimeline.durationShift(NaN, PART_72);
  const c = XGTimeline.durationShift(PART_72, 0);
  check('换片判据·时长缺失时不得判换片',
    a.shifted === false && b.shifted === false && c.shifted === false,
    'a=' + a.shifted + ' b=' + b.shifted + ' c=' + c.shifted);
}

// 边界：容差是 max(1 秒, 1%)，744s 的 1% = 7.44 秒 ⇒ 差 7 秒不判换片、差 8 秒判换片
{
  const inside = XGTimeline.durationShift(PART_72 + 7, PART_72);
  const outside = XGTimeline.durationShift(PART_72 + 8, PART_72);
  check('换片判据·容差边界（+7s 不换 / +8s 换）',
    inside.shifted === false && outside.shifted === true,
    'inside=' + inside.shifted + '(tol=' + inside.tol + ') outside=' + outside.shifted);
}

// ================================================================ 2) updatePartDuration
// 坏样本：下一 P 的时长不得覆盖本 P 的时长（必须冻结在 744）
{
  const r = XGTimeline.updatePartDuration(PART_73, PART_72, false);
  check('时长冻结·坏样本（下一 P 时长不得覆盖）',
    r.switched === true && r.duration === PART_72,
    'switched=' + r.switched + ' duration=' + r.duration);
}

// 好样本：同片微调允许更新
{
  const r = XGTimeline.updatePartDuration(744.3, PART_72, false);
  check('时长冻结·好样本（同片微调允许更新）',
    r.switched === false && Math.abs(r.duration - 744.3) < 1e-9,
    'switched=' + r.switched + ' duration=' + r.duration);
}

// 好样本：首次观测直接记下
{
  const r = XGTimeline.updatePartDuration(PART_72, 0, false);
  check('时长冻结·首次观测应记下',
    r.switched === false && r.duration === PART_72, 'duration=' + r.duration);
}

// frozen（本 P 已抓完整）后，任何观测都不得改动时长
{
  const r = XGTimeline.updatePartDuration(744.2, PART_72, true);
  check('时长冻结·frozen 之后不得再改',
    r.duration === PART_72 && r.switched === false, 'duration=' + r.duration + ' switched=' + r.switched);
}

// 负控：把 switched 判据做成永远 false ⇒ 必须暴露「时长会被下一 P 覆盖」
{
  const fake = { switched: false };
  const wouldBe = fake.switched ? PART_72 : PART_73;   // 旧实现：直接覆盖
  check('负控·旧行为会把本 P 时长改成下一 P 的时长',
    wouldBe === PART_73, '旧行为 duration=' + wouldBe + '（新实现=' + XGTimeline.updatePartDuration(PART_73, PART_72, false).duration + '）');
}

// ================================================================ 3) 端到端不变量
// 模拟「本 P 抓到 744s，然后播放器进了下一 P」：
//   更新时长必须仍然停在 744，且必须报 switched
{
  let partDuration = 0;
  let switched = false;
  const feed = (d) => {
    const r = XGTimeline.updatePartDuration(d, partDuration, false);
    if (r.switched) switched = true;
    else partDuration = r.duration;
  };
  feed(PART_72);            // 本 P 正常观测
  feed(PART_72 + 0.2);      // 本 P 微抖（允许的同片微调）
  feed(PART_73);            // 进了下一 P
  // 关键不变量：时长**不得**被下一 P 的 773s 覆盖（保持在本 P 的 744 附近）
  check('端到端·进入下一 P 后本 P 时长必须保持在本 P 附近',
    partDuration < PART_73 && partDuration >= PART_72 && switched === true,
    'partDuration=' + partDuration + ' switched=' + switched);
}

// 负控：同样序列但不做保护 ⇒ 时长被带偏（证明这组断言有鉴别力）
{
  let partDuration = 0;
  const feed = (d) => { partDuration = d; };
  feed(PART_72); feed(PART_72 + 0.2); feed(PART_73);
  check('负控·不保护时时长会被带偏到 773',
    partDuration === PART_73, 'partDuration=' + partDuration);
}

// ---------------------------------------------------------------- 落盘
fs.mkdirSync(REPORT_DIR, { recursive: true });
fs.writeFileSync(REPORT, JSON.stringify({
  ranAt: new Date().toISOString(),
  passed: results.filter(r => r.ok).length,
  failed,
  results,
}, null, 2), 'utf8');

console.log('\n合计：%d 条，失败 %d 条；报告：%s', results.length, failed, REPORT);
process.exit(failed === 0 ? 0 : 1);
