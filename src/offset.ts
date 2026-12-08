import { identifier, language, whole } from "./exchange.js";
import { requireInput } from "./markup.js";
import type { Ledger, OffsetRecord, OffsetStatus, Ticket } from "./ledger.js";

/** 抵扣受理记录的短名别名。 */
export type Offset = OffsetRecord;
export type OffsetClaimRecord = OffsetRecord;
export type { OffsetRecord, OffsetStatus };

export interface OffsetFilter {
  source?: string;
  site?: string;
  language?: string;
  status?: OffsetStatus;
  event?: string;
}

export function offsetStatusOption(value?: string): OffsetStatus | undefined {
  if (value === undefined) return undefined;
  const values: OffsetStatus[] = ["accepted", "denied", "duplicate"];
  requireInput(values.includes(value as OffsetStatus),"status",0,"所选抵扣状态无效");
  return value as OffsetStatus;
}

export function matchesOffsetFilter(row: OffsetRecord, filter: OffsetFilter): boolean {
  return (filter.source === undefined || row.source === filter.source) &&
    (filter.site === undefined || row.site === filter.site) &&
    (filter.language === undefined || row.language === filter.language) &&
    (filter.status === undefined || row.status === filter.status) &&
    (filter.event === undefined || row.event === filter.event);
}

/** 按实际受理次序返回抵扣来件。 */
export function offsetRecords(ledger: Ledger, filter: OffsetFilter = {}): OffsetRecord[] {
  return ledger.offsetLog().filter(row => matchesOffsetFilter(row, filter));
}

function sumApplied(rows: OffsetRecord[]): number {
  return rows.reduce((total, row) => total + row.applied, 0);
}

export interface SettlementTotals {
  claims: number;
  accepted: number;
  denied: number;
  duplicate: number;
  claimedCopies: number;
  offsetCopies: number;
  deniedCopies: number;
}

export function settlementTotals(records: OffsetRecord[]): SettlementTotals {
  const accepted = records.filter(row => row.status === "accepted");
  const denied = records.filter(row => row.status === "denied");
  const duplicate = records.filter(row => row.status === "duplicate");
  return {
    claims: records.length,
    accepted: accepted.length,
    denied: denied.length,
    duplicate: duplicate.length,
    claimedCopies: records.filter(row => row.status !== "duplicate")
      .reduce((total, row) => total + row.copies, 0),
    offsetCopies: sumApplied(accepted),
    deniedCopies: denied.reduce((total, row) => total + row.copies, 0),
  };
}

export interface QuotaRow {
  source: string;
  ticket: string;
  site: string;
  language: string;
  sku: string;
  /** 原回执上已核对的退回份数（return 动作累计）。 */
  verifiedReturned: number;
  /** 已被 accepted 抵扣实际占用的份数。 */
  consumed: number;
  /** 仍可用于抵扣的退回额度。 */
  available: number;
  /** 实际占用该额度的抵扣记录（按受理次序）。 */
  occupants: OffsetRecord[];
  /** 主张过该额度的全部来件，包括失败与重复。 */
  attempts: OffsetRecord[];
}

function ticketOf(ledger: Ledger, source: string, ticket: string): Ticket | undefined {
  return ledger.tickets().find(row => row.source === source && row.ticket === ticket);
}

/** 汇总退回额度及其占用方，供日结与失败方查询“被什么占用”。 */
export function quotaRows(ledger: Ledger, records: OffsetRecord[]): QuotaRow[] {
  const groups = new Map<string, OffsetRecord[]>();
  for (const row of records) {
    const key = [row.source, row.ticket].join("/");
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return [...groups.entries()].sort(([a], [b]) => a < b ? -1 : Number(a > b)).map(([key, attempts]) => {
    const [source, ticket] = key.split("/");
    const reference = attempts[0];
    const occupants = attempts.filter(row => row.status === "accepted");
    const consumed = sumApplied(occupants);
    const original = ticketOf(ledger, source, ticket);
    const verified = original?.cancelled ?? consumed;
    return {
      source, ticket, site: reference.site, language: reference.language,
      sku: original?.sku ?? reference.returnSku,
      verifiedReturned: verified, consumed,
      available: Math.max(0, verified - consumed),
      occupants, attempts,
    };
  });
}

export interface MovementTotals {
  issued: number;
  received: number;
  returned: number;
  pending: number;
  tickets: number;
}

function movementTotals(ledger: Ledger, filter: OffsetFilter): MovementTotals {
  const rows = ledger.tickets().filter(row =>
    (filter.source === undefined || row.source === filter.source) &&
    (filter.site === undefined || row.site === filter.site) &&
    (filter.language === undefined || row.language === filter.language));
  return {
    tickets: rows.length,
    issued: rows.reduce((n, row) => n + row.total, 0),
    received: rows.reduce((n, row) => n + row.received, 0),
    returned: rows.reduce((n, row) => n + row.cancelled, 0),
    pending: rows.reduce((n, row) => n + row.total - row.cancelled - row.received, 0),
  };
}

export interface DailySettlement {
  scope: OffsetFilter;
  totals: SettlementTotals;
  movement: MovementTotals;
  quotas: QuotaRow[];
  records: OffsetRecord[];
}

/** 现场日结：彼此抵扣的实际记录 + 额度占用 + 两侧往来汇总。 */
export function dailySettlement(ledger: Ledger, filter: OffsetFilter = {}): DailySettlement {
  const records = offsetRecords(ledger, filter);
  return {
    scope: filter,
    totals: settlementTotals(records),
    movement: movementTotals(ledger, filter),
    quotas: quotaRows(ledger, records),
    records,
  };
}

export interface OffsetPage {
  entries: OffsetRecord[];
  next: number | null;
  total: number;
  settlement: DailySettlement;
}

/** 按受理次序分页列出抵扣来件，并附带同口径日结汇总。 */
export function offsetReport(
  ledger: Ledger,
  options: OffsetFilter & { after?: number; limit?: number } = {},
): OffsetPage {
  const filter: OffsetFilter = {
    source: options.source, site: options.site, language: options.language, status: options.status,
    event: options.event,
  };
  const all = offsetRecords(ledger, filter);
  const limit = whole(options.limit ?? 20, 1, 200, "page_size", 0);
  const after = whole(options.after ?? 0, 0, all.length, "after", 0);
  const page = all.slice(after, after + limit);
  return {
    entries: page,
    next: after + page.length < all.length ? after + page.length : null,
    total: all.length,
    settlement: dailySettlement(ledger, filter),
  };
}

/** 失败一方按抵扣单号查询自己的受理结果与占用方。 */
export function findClaim(ledger: Ledger, source: string | undefined, id: string): OffsetRecord {
  if (source !== undefined) {
    const found = ledger.offsetClaim(source, id);
    requireInput(found,"offset_claim",0,"找不到该抵扣来件");
    return found;
  }
  const matches = ledger.offsetLog().filter(row => row.id === id);
  requireInput(matches.length > 0,"offset_claim",0,"找不到该抵扣来件");
  const keys = new Set(matches.map(row => row.key));
  requireInput(keys.size === 1,"offset_claim",0,"同一抵扣单号在多个来源登记，请用 --source 指定");
  return ledger.offsetClaim(undefined, id)!;
}

/** 退回额度的占用明细查询。 */
export function quotaReport(ledger: Ledger, source: string | undefined, ticket: string): QuotaRow {
  let resolved: Ticket[];
  if (source !== undefined) {
    const found = ticketOf(ledger, source, ticket);
    requireInput(found,"ticket",0,"找不到此来源的调拨回执");
    resolved = [found];
  } else {
    resolved = ledger.tickets().filter(row => row.ticket === ticket);
    requireInput(resolved.length > 0,"ticket",0,"找不到该调拨回执");
    requireInput(resolved.length === 1,"ticket_scope",0,"该回执号在多个来源登记，请用 --source 指定");
  }
  const target = resolved[0];
  const records = ledger.offsetLog().filter(row => row.source === target.source && row.ticket === target.ticket);
  const [row] = quotaRows(ledger, records);
  return row ?? {
    source: target.source, ticket: target.ticket, site: target.site, language: target.language,
    sku: target.sku, verifiedReturned: target.cancelled, consumed: 0,
    available: target.cancelled, occupants: [], attempts: [],
  };
}

export interface ClaimRequest {
  source: string;
  id: string;
  sku: string;
  language: string;
  site: string;
  ticket: string;
  issue: string;
  copies: number;
}

export interface ClaimDecision extends ClaimRequest {
  sequence: number;
  status: "accepted" | "denied";
  reason: string | null;
  applied: number;
  occupiedBy: string | null;
}

const CLAIM_KEYS = ["source","id","sku","language","site","ticket","issue","copies"];

function claimObject(value: unknown, index: number): Record<string,unknown> {
  requireInput(value && typeof value === "object" && !Array.isArray(value),"claims",index,"抵扣主张需要登记对象");
  const row = value as Record<string,unknown>;
  requireInput(Object.keys(row).length === CLAIM_KEYS.length && CLAIM_KEYS.every(key => Object.hasOwn(row,key)),
    "claims",index,"抵扣主张字段与约定不符");
  return row;
}

/** 读取结算台的抵扣主张清单（查询用，不直接改动台账）。 */
export function readClaims(value: unknown): ClaimRequest[] {
  const list = Array.isArray(value) ? value : (value && typeof value === "object" &&
    Array.isArray((value as Record<string,unknown>).claims) ? (value as {claims:unknown[]}).claims : undefined);
  requireInput(Array.isArray(list) && list.length > 0 && list.length <= 256,"claims",0,"一次需要 1 到 256 笔抵扣主张");
  const claims = list.map((item,index) => {
    const row = claimObject(item,index);
    return {
      source: identifier(row.source,"source",index),
      id: identifier(row.id,"offset_id",index),
      sku: identifier(row.sku,"sku",index),
      language: language(row.language,index),
      site: identifier(row.site,"site",index),
      ticket: identifier(row.ticket,"ticket",index),
      issue: identifier(row.issue,"issue",index),
      copies: whole(row.copies,1,3000,"copies",index),
    };
  });
  const keys = new Set(claims.map(row => row.source + "/" + row.id));
  requireInput(keys.size === claims.length,"claims_repeat",0,"抵扣单号不得重复主张");
  return claims;
}

interface Consumer { key: string; copies: number }

/**
 * 按输入顺序对一批抵扣主张做一次确定性的额度竞争评估：
 * 已登记的 accepted 抵扣先占用额度，同批主张依次竞争，同一退回额度只认可一次。
 * 这是只读评估，返回每笔主张的成败与占用方，供结算台前校验。
 */
export function evaluateClaims(ledger: Ledger, claims: ClaimRequest[]): {
  decisions: ClaimDecision[];
  totals: { claims: number; accepted: number; denied: number; offsetCopies: number; deniedCopies: number };
} {
  const returnConsumers = new Map<string, Consumer[]>();
  const issueConsumers = new Map<string, Consumer[]>();
  const addSeed = (map: Map<string,Consumer[]>, key: string, consumer: Consumer) => {
    const group = map.get(key);
    if (group) group.push(consumer);
    else map.set(key,[consumer]);
  };
  for (const row of ledger.offsetLog()) {
    if (row.status !== "accepted" || row.applied <= 0) continue;
    addSeed(returnConsumers, [row.source,row.ticket].join("/"), {key:row.key,copies:row.applied});
    addSeed(issueConsumers, [row.source,row.issue].join("/"), {key:row.key,copies:row.applied});
  }
  const used = (map: Map<string,Consumer[]>, key: string): number =>
    (map.get(key) ?? []).reduce((n,item) => n + item.copies,0);
  const earliest = (map: Map<string,Consumer[]>, key: string): string | null =>
    map.get(key)?.[0]?.key ?? null;

  const decisions: ClaimDecision[] = [];
  claims.forEach((claim,index) => {
    const at = index;
    const back = ticketOf(ledger,claim.source,claim.ticket);
    const issueTicket = ticketOf(ledger,claim.source,claim.issue);
    requireInput(back,"ticket_missing",at,"抵扣引用的原回执尚未登记");
    requireInput(issueTicket,"offset_issue_missing",at,"抵扣引用的本次新发回执尚未登记");
    requireInput(back.language === claim.language && issueTicket.language === claim.language &&
      back.language === issueTicket.language,"offset_language",at,"抵扣的退回与新发必须是同一语种");
    requireInput(back.site === claim.site && issueTicket.site === claim.site && back.site === issueTicket.site,
      "offset_site",at,"抵扣两侧必须指向同一活动接收点");
    requireInput(claim.sku === back.sku || claim.sku === issueTicket.sku,
      "offset_sku",at,"抵扣书号与退回侧或新发侧回执的书号均不一致");

    const backKey = [claim.source,claim.ticket].join("/");
    const issueKey = [claim.source,claim.issue].join("/");
    const availableReturn = back.cancelled - used(returnConsumers,backKey);
    const issueRoom = issueTicket.total - used(issueConsumers,issueKey);
    const ownKey = [claim.source,claim.id].join("/");
    const base: ClaimRequest & { sequence: number } = {...claim,sequence:index+1};
    if (claim.copies > availableReturn) {
      decisions.push({...base,status:"denied",
        reason:availableReturn <= 0 ? "quota_occupied" : "quota_short",applied:0,
        occupiedBy:earliest(returnConsumers,backKey)});
      return;
    }
    if (claim.copies > issueRoom) {
      decisions.push({...base,status:"denied",reason:"issue_settled",applied:0,
        occupiedBy:earliest(issueConsumers,issueKey)});
      return;
    }
    addSeed(returnConsumers,backKey,{key:ownKey,copies:claim.copies});
    addSeed(issueConsumers,issueKey,{key:ownKey,copies:claim.copies});
    decisions.push({...base,status:"accepted",reason:null,applied:claim.copies,occupiedBy:null});
  });

  const accepted = decisions.filter(row => row.status === "accepted");
  const denied = decisions.filter(row => row.status === "denied");
  return {
    decisions,
    totals: {
      claims: decisions.length,
      accepted: accepted.length,
      denied: denied.length,
      offsetCopies: accepted.reduce((n,row) => n + row.applied,0),
      deniedCopies: denied.reduce((n,row) => n + row.copies,0),
    },
  };
}
