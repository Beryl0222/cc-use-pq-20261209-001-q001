import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { temp } from "./fixtures.js";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const catalog = ["--catalog", "samples/catalog.json"];
const run = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { encoding: "utf8" })) as any;

await temp(async dir => {
  const file = join(dir, "offset.exchange");
  const encoded = run("encode", ...catalog, "--material", "samples/offset-material.json", "--output", file);
  assert.equal(encoded.records, 5);
  const options = [...catalog, "--file", file];

  const list = run("offsets", ...options, "--limit", "20");
  assert.equal(list.entries.length, 2);
  assert.equal(list.entries[0].id, "Setoff-01");
  assert.equal(list.entries[0].status, "accepted");
  assert.equal(list.entries[1].id, "Setoff-02");
  assert.equal(list.entries[1].status, "denied");
  assert.equal(list.entries[1].reason, "quota_occupied");
  assert.equal(list.entries[1].occupiedBy, "donor/Setoff-01");
  assert.equal(list.settlement.totals.offsetCopies, 2);
  assert.equal(list.settlement.totals.deniedCopies, 2);

  const daily = run("daily", ...options);
  assert.equal(daily.totals.claims, 2);
  assert.equal(daily.totals.accepted, 1);
  assert.equal(daily.totals.denied, 1);
  assert.equal(daily.quotas[0].ticket, "OldTicket");
  assert.equal(daily.quotas[0].available, 0);
  assert.deepEqual(daily.movement, { tickets: 5, issued: 10, received: 1, returned: 4, pending: 5 });

  const filtered = run("claims", ...options, "--status", "denied");
  assert.equal(filtered.entries.length, 1);
  assert.equal(filtered.entries[0].id, "Setoff-02");

  const loser = run("claim", ...options, "--source", "donor", "--id", "Setoff-02");
  assert.equal(loser.entry.status, "denied");
  assert.equal(loser.entry.occupiedBy, "donor/Setoff-01");
  assert.equal(loser.evidence.length, 5);
  assert.match(loser.evidence[0].raw, /<offset id="Setoff-02"/);
  assert.match(loser.evidence[1].raw, /<send [^>]*ticket="OldTicket"/);
  assert.match(loser.evidence[4].raw, /<send [^>]*ticket="NewTicket2"/);

  const winnerEvidence = run("offset", ...options, "--source", "donor", "--id", "Setoff-01");
  assert.equal(winnerEvidence.entry.status, "accepted");
  assert.equal(winnerEvidence.evidence.length, 5);
  assert.match(winnerEvidence.evidence[0].raw, /<offset id="Setoff-01"/);

  const quota = run("quota", ...options, "--source", "donor", "--ticket", "OldTwo");
  assert.equal(quota.verifiedReturned, 2);
  assert.equal(quota.available, 2);

  const evaluated = run("settle", ...options, "--claims", "samples/offset-claims.json");
  assert.deepEqual(evaluated.decisions.map((d: any) => [d.id, d.status, d.occupiedBy]), [
    ["Claim-A", "accepted", null],
    ["Claim-B", "denied", "donor/Claim-A"],
    ["Claim-C", "denied", "donor/Setoff-01"],
  ]);

  const compared = run("compare", ...options, "--widths", "1,13,57,4096");
  assert.equal(compared.match, true);
  assert.equal(new Set(compared.results.map((r: any) => r.fingerprint)).size, 1);

  const inspected = run("inspect", ...options, "--chunk", "1");
  assert.deepEqual(inspected.offsets, { accepted: 1, denied: 1, duplicate: 0 });

  const first = list.entries[0];
  const traced = run("trace", ...options, "--from", String(first.bytes.from), "--to", String(first.bytes.to));
  assert.equal(traced.offsets.length, 1);
  assert.equal(traced.offsets[0].id, "Setoff-01");

  const file2 = join(dir, "offset-again.exchange");
  run("encode", ...catalog, "--material", "samples/offset-material.json", "--output", file2);
  const again = run("offsets", ...catalog, "--file", file2, "--chunk", "1");
  assert.deepEqual(again.entries.map((e: any) => e.hash), list.entries.map((e: any) => e.hash));
  assert.deepEqual(again.entries.map((e: any) => e.sequence), [1, 2]);

  console.log("抵扣日结、一次认可与失败占用查询、双边留证、分块一致和主张评估均已通过");
});
