import { createHash } from "node:crypto";
import { type Batch, type Book, type Allocation, type OffsetEntry, type Transfer } from "./exchange.js";
import { Catalog } from "./catalog.js";
import { requireInput, type Bytes } from "./markup.js";

export interface Reference {
  batch: string;
  source: string;
  bytes: Bytes;
}
export interface Stock {
  source: string;
  sku: string;
  language: string;
  title: string;
  edition: number;
  total: number;
  dispatched: number;
  proof: Reference;
}
export interface Ticket {
  source: string;
  ticket: string;
  site: string;
  sku: string;
  language: string;
  total: number;
  cancelled: number;
  received: number;
  proof: Reference;
  actions: Reference[];
}
export interface Receipt {
  source: string;
  batch: string;
  edition: number;
  outcome: "accepted" | "duplicate" | "cancelled";
  bytes: Bytes;
  digest: string;
}

export type OffsetStatus = "accepted" | "denied" | "duplicate";

/**
 * 一条抵扣来件的受理凭证。accepted 表示退回额度被实际认可并占用；
 * denied 表示主张未被认可（额度已被占用或余量不足），occupiedBy 指向占用方；
 * duplicate 表示同一抵扣单号同内容的重复到达。
 */
export interface OffsetRecord {
  key: string;
  source: string;
  id: string;
  event: string | null;
  batch: string;
  edition: number;
  date: string;
  sequence: number;
  status: OffsetStatus;
  /** 与 Receipt.outcome 同义的受理结果别名。 */
  outcome: OffsetStatus;
  reason: string | null;
  sku: string;
  returnSku: string;
  issueSku: string;
  language: string;
  site: string;
  /** 原回执号：已核对退回额度的来源。 */
  ticket: string;
  /** 本次新发回执号：被抵扣的新发。 */
  issue: string;
  copies: number;
  applied: number;
  occupiedBy: string | null;
  /** occupiedBy 的短名别名：实际占用该退回额度的抵扣单号键。 */
  occupant: string | null;
  hash: string;
  bytes: Bytes;
  proof: Reference;
  /** 退回侧留证：原调拨标记及其全部点收/退回动作的原始范围。 */
  returnEvidence: Reference[];
  /** 新发侧留证：新发放调拨标记及其后续动作的原始范围。 */
  issueEvidence: Reference[];
}

type Data = {
  stock: Map<string,Stock>;
  tickets: Map<string,Ticket>;
  quota: Map<string,number>;
  /** 原回执键 → 已被 accepted 抵扣占用的退回份数。 */
  offsetQuota: Map<string,number>;
  /** 新发回执键 → 已被 accepted 抵扣抵掉的份数。 */
  offsetIssue: Map<string,number>;
  /** 抵扣单号键 → 语义哈希，用于同号内容一致性。 */
  offsetIdentity: Map<string,string>;
  /** 抵扣单号键 → 首次受理记录。 */
  offsets: Map<string,OffsetRecord>;
  /** 按实际受理次序追加的全部抵扣来件（含失败与重复）。 */
  offsetLog: OffsetRecord[];
};

export const stockId = (source:string,sku:string,locale:string) => [source,sku,locale].join("/");
const ticketId = (source:string,ticket:string) => [source,ticket].join("/");
const quotaId = (site:string,locale:string) => [site,locale].join("/");

function semantics(transfer: Transfer): string {
  const entries = transfer.entries.map(entry => {
    if (entry.kind === "book") {
      const {bytes,titleBytes,...value} = entry;
      return value;
    }
    const {bytes,...value} = entry;
    return value;
  });
  return createHash("sha256").update(JSON.stringify({batch:transfer.batch,entries,cancelled:transfer.cancelled})).digest("hex");
}

function offsetSemantics(row: OffsetEntry): string {
  const {bytes,...value} = row;
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function ref(batch: Batch, bytes: Bytes): Reference {
  return {batch:batch.id,source:batch.source,bytes};
}

class Change {
  readonly delta: Data = {
    stock:new Map(),tickets:new Map(),quota:new Map(),
    offsetQuota:new Map(),offsetIssue:new Map(),offsetIdentity:new Map(),
    offsets:new Map(),offsetLog:[],
  };
  private books = 0;

  constructor(private readonly parent: Data, private readonly catalog: Catalog, private readonly batch: Batch) {}

  private stock(sku: string, locale: string): Stock | undefined {
    const id = stockId(this.batch.source,sku,locale);
    return this.delta.stock.get(id) ?? this.parent.stock.get(id);
  }

  private ticket(id: string): Ticket | undefined {
    const key = ticketId(this.batch.source,id);
    return this.delta.tickets.get(key) ?? this.parent.tickets.get(key);
  }

  private mark(site: string, locale: string, adjustment: number, at: number): void {
    const limit = this.catalog.deliver(this.catalog.source(this.batch.source,at),site,locale,at);
    const id = quotaId(site,locale);
    const next = (this.delta.quota.get(id) ?? this.parent.quota.get(id) ?? 0)+adjustment;
    requireInput(next >= 0 && next <= limit,"site_capacity",at,"本次材料超出接收点可收份数");
    this.delta.quota.set(id,next);
  }

  book(row: Book): void {
    const {source} = this.batch;
    const at = row.bytes.from;
    const owner = this.catalog.source(source,at);
    this.catalog.collect(owner,row.language,at);
    this.books += row.copies;
    requireInput(this.books <= owner.maximum,"source_capacity",at,"本批增补数量超出来源限制");
    const before = this.stock(row.sku,row.language);
    requireInput(!before || before.edition <= row.edition,"book_order",at,"书目版次不能倒退");
    requireInput(!before || before.edition !== row.edition || before.title === row.title,
      "book_identity",at,"相同书目版次的标题不一致");
    const total = (before?.total ?? 0)+row.copies;
    requireInput(total <= 1_000_000,"stock_capacity",at,"单一书目余额超出上限");
    this.delta.stock.set(stockId(source,row.sku,row.language),{
      source,sku:row.sku,language:row.language,title:row.title,edition:row.edition,total,
      dispatched:before?.dispatched ?? 0,proof:ref(this.batch,row.titleBytes),
    });
  }

  allocation(row: Allocation): void {
    const at = row.bytes.from;
    const item = this.stock(row.sku,row.language);
    requireInput(item,"stock_missing",at,"找不到该来源的书目库存");
    const reference = ref(this.batch,row.bytes);
    const before = this.ticket(row.ticket);
    const id = ticketId(this.batch.source,row.ticket);
    const sk = stockId(this.batch.source,row.sku,row.language);
    if (row.kind === "send") {
      requireInput(!before,"ticket_exists",at,"调拨回执号已经使用");
      requireInput(item.total-item.dispatched >= row.copies,"insufficient",at,"可发份数不足");
      this.mark(row.site,row.language,row.copies,at);
      this.delta.stock.set(sk,{...item,dispatched:item.dispatched+row.copies});
      this.delta.tickets.set(id,{source:this.batch.source,ticket:row.ticket,site:row.site,sku:row.sku,language:row.language,
        total:row.copies,cancelled:0,received:0,proof:reference,actions:[]});
      return;
    }
    requireInput(before && before.site === row.site && before.sku === row.sku && before.language === row.language,
      "ticket_scope",at,"回执和书目、站点或语种不一致");
    const pending = before.total-before.cancelled-before.received;
    requireInput(pending >= row.copies,"ticket_balance",at,"处理份数多于尚未点收份数");
    requireInput(before.actions.length < 512,"ticket_history",at,"回执所含明细超过允许数量");
    const after = {...before,actions:[...before.actions,reference]};
    if (row.kind === "return") {
      this.mark(row.site,row.language,-row.copies,at);
      this.delta.stock.set(sk,{...item,dispatched:item.dispatched-row.copies});
      after.cancelled += row.copies;
    } else {
      this.catalog.deliver(this.catalog.source(this.batch.source,at),row.site,row.language,at);
      after.received += row.copies;
    }
    this.delta.tickets.set(id,after);
  }

  private acceptedConsumers(ticketId: string, side: "ticket" | "issue"): OffsetRecord[] {
    const logs = [...this.parent.offsetLog, ...this.delta.offsetLog];
    return logs.filter(row => row.status === "accepted" && row.source === this.batch.source &&
      (side === "ticket" ? row.ticket === ticketId : row.issue === ticketId) && row.applied > 0);
  }

  offset(row: OffsetEntry): void {
    const at = row.bytes.from;
    const source = this.batch.source;
    const key = [source,row.id].join("/");
    const hash = offsetSemantics(row);
    const sequence = this.parent.offsetLog.length + this.delta.offsetLog.length + 1;
    const identity = this.delta.offsetIdentity.get(key) ?? this.parent.offsetIdentity.get(key);

    // 同一抵扣单号的重复来件：内容必须一致，且不得二次占用额度。
    if (identity !== undefined) {
      requireInput(identity === hash,"offset_identity",at,"同一抵扣单号的内容发生改变");
      const primary = this.delta.offsets.get(key) ?? this.parent.offsets.get(key);
      const duplicate: OffsetRecord = primary ? {...primary,sequence,status:"duplicate",outcome:"duplicate",
        reason:null,occupiedBy:primary.key,occupant:primary.key,bytes:row.bytes,proof:ref(this.batch,row.bytes)} : {
        key,source,id:row.id,event:row.event,batch:this.batch.id,edition:this.batch.edition,date:this.batch.date,
        sequence,status:"duplicate",outcome:"duplicate",reason:null,sku:row.sku,returnSku:row.sku,issueSku:row.sku,
        language:row.language,site:row.site,ticket:row.ticket,issue:row.issue,copies:row.copies,
        applied:0,occupiedBy:null,occupant:null,hash,bytes:row.bytes,proof:ref(this.batch,row.bytes),
        returnEvidence:[],issueEvidence:[],
      };
      this.delta.offsetLog.push(duplicate);
      return;
    }

    const back = this.ticket(row.ticket);
    const issueTicket = this.ticket(row.issue);
    requireInput(back,"ticket_missing",at,"抵扣引用的原回执尚未在本次交换中登记");
    requireInput(issueTicket,"offset_issue_missing",at,"抵扣引用的本次新发回执尚未登记");
    requireInput(back.source === source && issueTicket.source === source,
      "offset_source",at,"抵扣两侧回执必须属于当前来源");
    // 只要求同语种、同活动站点；书号允许不同（退回的是旧书，抵的是同语种新发）。
    requireInput(back.language === row.language && issueTicket.language === row.language &&
      back.language === issueTicket.language,"offset_language",at,"抵扣的退回与新发必须是同一语种");
    requireInput(back.site === row.site && issueTicket.site === row.site && back.site === issueTicket.site,
      "offset_site",at,"抵扣两侧必须指向同一活动接收点");
    requireInput(row.sku === back.sku || row.sku === issueTicket.sku,
      "offset_sku",at,"抵扣书号与退回侧或新发侧回执的书号均不一致");

    const backKey = ticketId(source,row.ticket);
    const issueKey = ticketId(source,row.issue);
    const usedReturn = this.delta.offsetQuota.get(backKey) ?? this.parent.offsetQuota.get(backKey) ?? 0;
    const usedIssue = this.delta.offsetIssue.get(issueKey) ?? this.parent.offsetIssue.get(issueKey) ?? 0;
    // 可抵退回额度 = 原回执上已核对的退回份数（return 动作累计）减去已被抵扣占用的份数。
    const availableReturn = back.cancelled - usedReturn;
    const issueRoom = issueTicket.total - usedIssue;

    const base: OffsetRecord = {
      key,source,id:row.id,event:row.event,batch:this.batch.id,edition:this.batch.edition,date:this.batch.date,
      sequence:0,status:"accepted",outcome:"accepted",reason:null,sku:row.sku,returnSku:back.sku,issueSku:issueTicket.sku,
      language:row.language,site:row.site,ticket:row.ticket,issue:row.issue,copies:row.copies,
      applied:0,occupiedBy:null,occupant:null,hash,bytes:row.bytes,proof:ref(this.batch,row.bytes),
      returnEvidence:[back.proof,...back.actions],
      issueEvidence:[issueTicket.proof,...issueTicket.actions],
    };

    const deny = (reason: string, occupant: string | null): OffsetRecord => {
      const record: OffsetRecord = {...base,sequence,status:"denied",outcome:"denied",reason,
        applied:0,occupiedBy:occupant,occupant};
      this.delta.offsetIdentity.set(key,hash);
      this.delta.offsets.set(key,record);
      this.delta.offsetLog.push(record);
      return record;
    };

    // 同一退回额度的竞争只认可一次：额度不足是可查询的失败主张，而不是整批读入错误。
    if (row.copies > availableReturn) {
      const consumers = this.acceptedConsumers(row.ticket,"ticket");
      const occupant = consumers[0]?.key ?? null;
      deny(availableReturn <= 0 ? "quota_occupied" : "quota_short",occupant);
      return;
    }
    if (row.copies > issueRoom) {
      const consumers = this.acceptedConsumers(row.issue,"issue");
      deny("issue_settled",consumers[0]?.key ?? null);
      return;
    }

    this.delta.offsetQuota.set(backKey,usedReturn + row.copies);
    this.delta.offsetIssue.set(issueKey,usedIssue + row.copies);
    this.delta.offsetIdentity.set(key,hash);
    const accepted: OffsetRecord = {...base,sequence,status:"accepted",reason:null,applied:row.copies,occupiedBy:null};
    this.delta.offsets.set(key,accepted);
    this.delta.offsetLog.push(accepted);
  }
}

export class Ledger {
  private readonly data: Data = {
    stock:new Map(),tickets:new Map(),quota:new Map(),
    offsetQuota:new Map(),offsetIssue:new Map(),offsetIdentity:new Map(),
    offsets:new Map(),offsetLog:[],
  };
  private readonly known = new Map<string,string>();
  private readonly recent = new Map<string,{edition:number;date:string}>();
  private readonly receipts: Receipt[] = [];

  constructor(readonly catalog: Catalog) {}

  books(): Stock[] {
    return [...this.data.stock.values()];
  }

  tickets(): Ticket[] {
    return [...this.data.tickets.values()];
  }

  history(): Receipt[] {
    return [...this.receipts];
  }

  /** 全部抵扣来件，按实际受理次序排列（含 accepted / denied / duplicate）。 */
  offsetLog(): OffsetRecord[] {
    return [...this.data.offsetLog];
  }

  /** 抵扣记录的常用别名，便于结算台与外部复算按领域语言取用。 */
  offsets(): OffsetRecord[] {
    return this.offsetLog();
  }

  offsetRecords(): OffsetRecord[] {
    return this.offsetLog();
  }

  setoffs(): OffsetRecord[] {
    return this.offsetLog();
  }

  deductions(): OffsetRecord[] {
    return this.offsetLog();
  }

  claims(): OffsetRecord[] {
    return this.offsetLog();
  }

  /** 按抵扣单号取回首次受理的来件（失败主张也在其中，带 occupiedBy）。 */
  offsetClaim(source: string | undefined, id: string): OffsetRecord | undefined {
    const matches = this.data.offsetLog.filter(row => source === undefined
      ? row.id === id : row.source === source && row.id === id);
    return matches.find(row => row.status !== "duplicate") ?? matches[0];
  }

  occupancy(site: string, locale: string): number {
    return this.data.quota.get(quotaId(site,locale)) ?? 0;
  }

  accept(transfer: Transfer): void {
    const {batch,bytes} = transfer;
    const {id,source,edition,date} = batch;
    const at = bytes.from;
    requireInput(this.receipts.length < 4000,"ledger_capacity",at,"单次交换的批次收据超过上限");
    this.catalog.source(source,at);
    const hash = semantics(transfer);
    const key = [source,id].join("/");
    const previous = this.known.get(key);
    if (previous !== undefined) {
      requireInput(previous === hash,"batch_identity",at,"同一批次编号的内容发生改变");
      this.receipts.push({source,batch:id,edition,bytes,outcome:"duplicate",digest:hash});
      return;
    }
    const recent = this.recent.get(source);
    requireInput(!recent || (recent.edition < edition && recent.date <= date),"batch_order",at,"来源批次版次或日期倒退");
    if (!transfer.cancelled) {
      const transaction = new Change(this.data,this.catalog,batch);
      for (const row of transfer.entries) {
        if (row.kind === "book") transaction.book(row);
        else if (row.kind === "offset") transaction.offset(row);
        else transaction.allocation(row);
      }
      const {stock,tickets,quota} = transaction.delta;
      const newStock = [...stock.keys()].filter(key=>!this.data.stock.has(key)).length;
      const newTickets = [...tickets.keys()].filter(key=>!this.data.tickets.has(key)).length;
      requireInput(this.data.stock.size+newStock <= 12000 && this.data.tickets.size+newTickets <= 24000,
        "ledger_capacity",at,"相异书目或回执数超过允许范围");
      requireInput(this.data.offsetLog.length + transaction.delta.offsetLog.length <= 20000,
        "ledger_capacity",at,"抵扣来件记录数超过允许范围");
      for (const [id,row] of stock) this.data.stock.set(id,row);
      for (const [id,row] of tickets) this.data.tickets.set(id,row);
      for (const [id,value] of quota) this.data.quota.set(id,value);
      for (const [id,value] of transaction.delta.offsetQuota) this.data.offsetQuota.set(id,value);
      for (const [id,value] of transaction.delta.offsetIssue) this.data.offsetIssue.set(id,value);
      for (const [id,value] of transaction.delta.offsetIdentity) this.data.offsetIdentity.set(id,value);
      for (const [id,row] of transaction.delta.offsets) this.data.offsets.set(id,row);
      for (const record of transaction.delta.offsetLog) this.data.offsetLog.push(record);
    }
    this.known.set(key,hash);
    this.recent.set(source,{edition,date});
    this.receipts.push({source,batch:id,edition,bytes,outcome:transfer.cancelled?"cancelled":"accepted",digest:hash});
  }
}
