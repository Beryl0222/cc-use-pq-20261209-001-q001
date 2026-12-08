import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Catalog } from "../src/catalog.js";
import { InputError } from "../src/markup.js";
import { compareReads, scanFile } from "../src/recovery.js";
import {
  dailySettlement, evaluateClaims, findClaim, offsetReport, offsetStatusOption,
  quotaReport, readClaims,
} from "../src/offset.js";
import { siteReport } from "../src/dispatch.js";
import { batch, book, load, move, place, temp } from "./fixtures.js";

const catalog = new Catalog(JSON.parse(readFileSync("samples/catalog.json", "utf8")));

const offsetTag = (id: string, back: string, issue: string, copies: number,
  sku = "Myths") =>
  `<offset id="${id}" sku="${sku}" language="zh" site="sun" ticket="${back}" issue="${issue}" copies="${copies}"/>`;

/**
 * 平衡的完整活动：
 *  Old   发 3、点收 1、退 2（退回额度 2，全部符合原回执）
 *  OldTwo 发 2、退 2（另一笔已核对退回额度 2，本场景不参与抵扣）
 *  New   新发 River zh 2（与退回 Myths 同语种、不同书号）
 *  Keep  新发 Myths 1，不参与任何抵扣
 *  Setoff-01 用 Old 的 2 份退回抵 New 的 2 份新发
 *  sun/zh 容量 6：占用 = Old(3-2) + OldTwo(2-2) + New 2 + Keep 1 = 4
 */
function scenario(): string {
  return batch("OffBase", 1,
    book("Myths", "zh", 5, 2) + book("River", "zh", 4, 1, "河畔新图册") +
    move("send", "Old", 3) + move("receive", "Old", 1) + move("return", "Old", 2) +
    move("send", "OldTwo", 2) + move("return", "OldTwo", 2)) +
    batch("OffEvent", 2,
      move("send", "New", 2, "sun", "zh", "River") +
      move("send", "Keep", 1, "sun", "zh", "Myths") +
      offsetTag("Setoff-01", "Old", "New", 2));
}

/** 两份关联来件竞争 Old 的同一退回额度：赢家 Setoff-01，输家 Setoff-02。 */
function contentionScenario(): string {
  return scenario() + batch("OffClaim", 3,
    move("send", "New2", 2, "sun", "zh", "River") +
    offsetTag("Setoff-02", "Old", "New2", 2));
}

test("同语种已核对退回可抵本次新发，书号可不同，两侧回执与凭证都保留", () => {
  const source = scenario();
  const bytes = Buffer.from(source, "utf8");
  const ledger = load(source, catalog, 1);
  const records = ledger.offsets();
  assert.equal(records.length, 1);
  const off = records[0];
  assert.equal(off.status, "accepted");
  assert.equal(off.applied, 2);
  assert.equal(off.ticket, "Old");
  assert.equal(off.issue, "New");
  assert.equal(off.returnSku, "Myths");
  assert.equal(off.issueSku, "River");
  assert.equal(off.language, "zh");
  assert.equal(off.site, "sun");
  assert.equal(off.sequence, 1);

  const oldTicket = ledger.tickets().find(t => t.ticket === "Old")!;
  const newTicket = ledger.tickets().find(t => t.ticket === "New")!;
  assert.equal(oldTicket.received, 1, "已点收数量不得被冲抵撤去");
  assert.equal(oldTicket.cancelled, 2);
  assert.equal(newTicket.total, 2);
  assert.equal(newTicket.received, 0);
  assert.equal(newTicket.cancelled, 0);
  assert.equal(ledger.occupancy("sun", "zh"), 4, "容量只随 send/return 动作变化");

  const slice = (ref: { bytes: { from: number; to: number } }) =>
    bytes.subarray(ref.bytes.from, ref.bytes.to).toString("utf8");
  const returnRaw = off.returnEvidence.map(slice);
  assert.ok(returnRaw[0].startsWith("<send "));
  assert.ok(returnRaw[1].startsWith("<receive "));
  assert.ok(returnRaw[2].startsWith("<return "));
  assert.match(slice(off.issueEvidence[0]), /<send [^>]*ticket="New"/);
  assert.match(slice(off.proof), /<offset id="Setoff-01"/);

  const sun = siteReport(ledger, "sun");
  const zh = sun.summary.find(row => row.language === "zh")!;
  assert.deepEqual([zh.reservations, zh.received, zh.pending, zh.remaining], [4, 1, 3, 2]);
});

test("两份来件同时主张同一退回额度时只认可一次，失败方带占用方并可查询", () => {
  const ledger = load(contentionScenario(), catalog, 1);
  const [winner, loser] = ledger.offsets();
  assert.equal(winner.id, "Setoff-01");
  assert.equal(winner.status, "accepted");
  assert.equal(loser.id, "Setoff-02");
  assert.equal(loser.status, "denied");
  assert.equal(loser.reason, "quota_occupied");
  assert.equal(loser.applied, 0);
  assert.equal(loser.occupiedBy, "donor/Setoff-01");

  const queried = findClaim(ledger, "donor", "Setoff-02");
  assert.equal(queried.status, "denied");
  assert.equal(queried.reason, "quota_occupied");
  assert.equal(queried.occupiedBy, "donor/Setoff-01");

  const quota = quotaReport(ledger, "donor", "Old");
  assert.equal(quota.verifiedReturned, 2);
  assert.equal(quota.consumed, 2);
  assert.equal(quota.available, 0);
  assert.deepEqual(quota.occupants.map(r => r.id), ["Setoff-01"]);
  assert.deepEqual(quota.attempts.map(r => [r.id, r.status, r.reason]), [
    ["Setoff-01", "accepted", null],
    ["Setoff-02", "denied", "quota_occupied"],
  ]);

  const page1 = offsetReport(ledger, { limit: 1, after: 0 });
  assert.equal(page1.entries[0].id, "Setoff-01");
  assert.equal(page1.next, 1);
  const page2 = offsetReport(ledger, { limit: 1, after: 1 });
  assert.equal(page2.entries[0].id, "Setoff-02");
  assert.equal(page2.next, null);
  assert.equal(page1.settlement.totals.offsetCopies, 2);
  assert.equal(page1.settlement.totals.deniedCopies, 2);

  // 未参与竞争的 OldTwo 额度仍完整可用。
  const untouched = quotaReport(ledger, "donor", "OldTwo");
  assert.equal(untouched.available, 2);
  assert.equal(untouched.consumed, 0);
});

test("抵扣只接受本次交换中符合原回执的返还，不预用未到达批次或另一活动", () => {
  // 引用同一批次内排在其后、尚未受理的新发回执：次序未到，不能预用。
  const futureIssue = batch("E1", 1, book("Myths", "zh", 5, 2) + move("send", "Old", 3) + move("return", "Old", 2)) +
    batch("E2", 2, offsetTag("OE", "Old", "New", 2) + book("River", "zh", 4, 1, "河") +
      move("send", "New", 2, "sun", "zh", "River"));
  assert.throws(() => load(futureIssue, catalog, 3),
    (e: unknown) => e instanceof InputError && e.code === "offset_issue_missing");

  // 另一活动（另一个交换台账）里的回执在本交换中不存在。
  const otherActivity = batch("X1", 1, offsetTag("OX", "Old", "New", 1));
  assert.throws(() => load(otherActivity, catalog, 3),
    (e: unknown) => e instanceof InputError && e.code === "ticket_missing");

  // 抵扣书号与两侧回执都不一致。
  const skuMismatch = batch("S1", 1, book("Myths", "zh", 5, 2) + move("send", "Old", 3) + move("return", "Old", 2)) +
    batch("S2", 2, book("River", "zh", 4, 1, "河") + move("send", "New", 1, "sun", "zh", "River") +
      `<offset id="OS" sku="Other" language="zh" site="sun" ticket="Old" issue="New" copies="1"/>`);
  assert.throws(() => load(skuMismatch, catalog, 3),
    (e: unknown) => e instanceof InputError && e.code === "offset_sku");

  // 退回与新发跨语种。
  const languageMismatch = batch("L1", 1, book("Myths", "zh", 5, 2) + book("Garden", "km", 4, 1, "សួន") +
    move("send", "Old", 3)) +
    batch("L2", 2, move("send", "NewKm", 2, "sun", "km", "Garden") +
      '<offset id="OL" sku="Myths" language="zh" site="sun" ticket="Old" issue="NewKm" copies="1"/>');
  assert.throws(() => load(languageMismatch, catalog, 3),
    (e: unknown) => e instanceof InputError && e.code === "offset_language");

  // 各自完整的两个活动互不干扰，额度各自独立。
  const actA = load(scenario(), catalog);
  const actB = load(scenario().replaceAll("OffBase", "BBase").replaceAll("OffEvent", "BEvent")
    .replaceAll("Setoff-01", "Setoff-B"), catalog);
  assert.equal(actA.offsetClaim("donor", "Setoff-01")?.status, "accepted");
  assert.equal(actB.offsetClaim("donor", "Setoff-B")?.status, "accepted");
  assert.equal(actA.offsetLog().length, 1);
  assert.equal(actB.offsetLog().length, 1);
});

test("未参与本批冲抵的既有承诺继续履行，状态与余量不变", () => {
  const ledger = load(scenario(), catalog, 1);
  const keep = ledger.tickets().find(t => t.ticket === "Keep")!;
  assert.deepEqual([keep.total, keep.received, keep.cancelled], [1, 0, 0]);
  const waiting = siteReport(ledger, "sun").waiting.find(row => row.ticket === "Keep")!;
  assert.equal(waiting.pending, 1);
  assert.equal(waiting.status, "in_transit");
  const daily = dailySettlement(ledger);
  assert.equal(daily.movement.pending, 3); // New 2 + Keep 1（Old/OldTwo 已结清）
  assert.equal(daily.movement.returned, 4);
  assert.equal(daily.totals.offsetCopies, 2);
});

test("只收到一段或轮到确认前撤销时，两边都维持原状态", async () => {
  await temp(async dir => {
    const prefix = scenario();
    const truncated = prefix + '<batch source="donor" id="Tail" edition="3" date="2026-12-09">' +
      '<offset id="Setoff-Tail" sku="Myths" language="zh" site="sun" ticket="Old" issue="New" copies="1';
    const file = await place(dir, "trunc.exchange", truncated);
    const report = await scanFile(file, catalog, 1, true);
    assert.equal(report.fault?.code, "truncated");
    assert.equal(report.ledger.offsetLog().length, 1);
    assert.equal(report.ledger.offsetClaim("donor", "Setoff-01")?.status, "accepted");
    assert.equal(report.ledger.offsetClaim("donor", "Setoff-Tail"), undefined);
    assert.equal(report.committed, Buffer.byteLength(prefix, "utf8"));
  });

  // 含抵扣的批次在收尾前被 <cancel/> 撤回：该批一切不生效，先前两侧回执不变。
  const cancelled = batch("C1", 1,
    book("Myths", "zh", 5, 2) + book("River", "zh", 4, 1, "河") +
    move("send", "Old", 3) + move("return", "Old", 2) + move("send", "New", 2, "sun", "zh", "River")) +
    batch("C2", 2, offsetTag("Setoff-Cancel", "Old", "New", 2) + "<cancel/>");
  const ledger = load(cancelled, catalog, 1);
  assert.equal(ledger.offsetLog().length, 0);
  const old = ledger.tickets().find(t => t.ticket === "Old")!;
  const neu = ledger.tickets().find(t => t.ticket === "New")!;
  assert.equal(old.cancelled, 2);
  assert.equal(neu.total, 2);
  assert.ok(ledger.history().some(h => h.outcome === "cancelled" && h.batch === "C2"));
});

test("相同材料从不同块边界到达时，受理次序和凭证完全一致", async () => {
  const data = contentionScenario();
  const reference = load(data, catalog, 1).offsetLog();
  for (const width of [2, 3, 7, 16, 99, 1000]) {
    assert.deepEqual(load(data, catalog, width).offsetLog(), reference, `width=${width} 的受理记录应一致`);
  }
  await temp(async dir => {
    const file = await place(dir, "boundaries.exchange", data);
    const compared = await compareReads(file, catalog, [1, 13, 57, 4096]);
    assert.equal(compared.match, true);
    assert.equal(new Set(compared.results.map(r => r.fingerprint)).size, 1);
  });
});

test("同一抵扣单号重复到达：同内容记 duplicate 且不二次占用，改内容报身份冲突", () => {
  const replay = scenario() + batch("OffReplay", 3, offsetTag("Setoff-01", "Old", "New", 2));
  const ledger = load(replay, catalog, 1);
  const o1 = ledger.offsetLog().filter(r => r.id === "Setoff-01");
  assert.equal(o1.length, 2);
  assert.equal(o1[0].status, "accepted");
  assert.equal(o1[1].status, "duplicate");
  assert.equal(o1[1].occupiedBy, "donor/Setoff-01");
  assert.equal(ledger.offsetLog().filter(r => r.status === "accepted").length, 1);
  assert.equal(quotaReport(ledger, "donor", "Old").consumed, 2);

  const changed = scenario() + batch("OffReplay", 3, offsetTag("Setoff-01", "Old", "New", 1));
  assert.throws(() => load(changed, catalog, 3),
    (e: unknown) => e instanceof InputError && e.code === "offset_identity");
});

test("抵扣标记支持同义属性朝向（ticket 指新发、back 指原回执）", () => {
  const data = batch("G1", 1, book("Myths", "zh", 5, 2) + move("send", "Old", 3) + move("return", "Old", 2)) +
    batch("G2", 2, book("River", "zh", 4, 1, "河") + move("send", "New", 2, "sun", "zh", "River") +
      '<offset id="OG" sku="River" language="zh" site="sun" ticket="New" back="Old" copies="2"/>');
  const ledger = load(data, catalog, 1);
  const off = findClaim(ledger, "donor", "OG");
  assert.equal(off.status, "accepted");
  assert.equal(off.ticket, "Old");
  assert.equal(off.issue, "New");
  assert.equal(off.returnSku, "Myths");
  assert.equal(off.issueSku, "River");
});

test("JSON 主张评估按输入顺序竞争同一额度，已登记抵扣先占位", () => {
  const ledger = load(contentionScenario(), catalog, 1);
  const claims = readClaims([
    { source: "donor", id: "Claim-A", sku: "Myths", language: "zh", site: "sun",
      ticket: "OldTwo", issue: "New2", copies: 2 },
    { source: "donor", id: "Claim-B", sku: "Myths", language: "zh", site: "sun",
      ticket: "OldTwo", issue: "Keep", copies: 1 },
    { source: "donor", id: "Claim-C", sku: "Myths", language: "zh", site: "sun",
      ticket: "Old", issue: "Keep", copies: 1 },
  ]);
  const result = evaluateClaims(ledger, claims);
  assert.deepEqual(result.decisions.map(d => [d.id, d.status, d.reason, d.occupiedBy]), [
    ["Claim-A", "accepted", null, null],
    ["Claim-B", "denied", "quota_occupied", "donor/Claim-A"],
    ["Claim-C", "denied", "quota_occupied", "donor/Setoff-01"],
  ]);
  assert.equal(result.totals.offsetCopies, 2);
  assert.throws(() => readClaims([{ source: "donor", id: "X", sku: "M", language: "zh", site: "sun",
    ticket: "Old", issue: "New", copies: 1, extra: 1 }]), /字段/);
  assert.throws(() => offsetStatusOption("maybe"), /状态无效/);
});

test("日结报告按状态筛选并汇总抵扣记录与额度", () => {
  const ledger = load(contentionScenario(), catalog, 1);
  const denied = offsetReport(ledger, { status: "denied" });
  assert.equal(denied.total, 1);
  assert.equal(denied.entries[0].id, "Setoff-02");
  const daily = dailySettlement(ledger, { site: "sun", language: "zh" });
  assert.equal(daily.records.length, 2);
  assert.equal(daily.quotas[0].source, "donor");
  assert.equal(daily.quotas[0].available, 0);
  assert.equal(daily.totals.accepted, 1);
  assert.equal(daily.totals.denied, 1);
});

test("活动归属字段可记录可筛选，同义标签名与选项别名不改变受理", () => {
  const data = batch("E1", 1, book("Myths", "zh", 5, 2) + move("send", "Old", 3) + move("return", "Old", 2)) +
    batch("E2", 2, book("River", "zh", 4, 1, "河") + move("send", "New", 2, "sun", "zh", "River") +
      '<setoff id="EV1" event="Reading-1209" sku="Myths" language="zh" site="sun" ' +
      'ticket="Old" issue="New" copies="2"/>');
  const ledger = load(data, catalog, 3);
  const off = findClaim(ledger, "donor", "EV1");
  assert.equal(off.status, "accepted");
  assert.equal(off.event, "Reading-1209");
  assert.equal(offsetReport(ledger, { event: "Reading-1209" }).total, 1);
  assert.equal(offsetReport(ledger, { event: "Other-Day" }).total, 0);
  assert.throws(() => load(data.replace('event="Reading-1209"', 'event="bad event!"'), catalog, 3),
    (e: unknown) => e instanceof InputError);
});
