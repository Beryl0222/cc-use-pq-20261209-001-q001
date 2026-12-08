import { requireInput, type Bytes, type Token } from "./markup.js";

export interface Batch {
  source: string;
  id: string;
  edition: number;
  date: string;
}

export interface Book {
  kind: "book";
  sku: string;
  language: string;
  title: string;
  copies: number;
  edition: number;
  bytes: Bytes;
  titleBytes: Bytes;
}

export interface Allocation {
  kind: "send" | "return" | "receive";
  sku: string;
  language: string;
  site: string;
  ticket: string;
  copies: number;
  bytes: Bytes;
}

/**
 * 抵扣来件：以原回执（ticket）上已核对的同语种退回额度，抵本次新发回执（issue）。
 * 标记本身带有独立抵扣单号 id，受理次序与字节凭证都保存在台账中。
 */
export interface OffsetEntry {
  kind: "offset";
  id: string;
  sku: string;
  language: string;
  site: string;
  ticket: string;
  issue: string;
  copies: number;
  /** 可选的阅读活动编号；交换台账本身就是一次完整交换的活动边界。 */
  event: string | null;
  bytes: Bytes;
}

export interface Transfer {
  batch: Batch;
  entries: (Book | Allocation | OffsetEntry)[];
  bytes: Bytes;
  cancelled: boolean;
}

export function identifier(value: unknown, name: string, at: number): string {
  requireInput(typeof value === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(value),name,at,"编号不符合约定");
  return value;
}

export function whole(value: unknown, min: number, max: number, name: string, at: number): number {
  requireInput(typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max,
    name,at,"数值超出允许范围");
  return value;
}

function quantity(value: string, min: number, max: number, name: string, at: number): number {
  requireInput(/^(0|[1-9][0-9]{0,7})$/.test(value),name,at,"数量需要规范的整数");
  return whole(Number(value),min,max,name,at);
}

export function date(value: unknown, at: number): string {
  requireInput(typeof value === "string" && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value),
    "date",at,"需要年月日");
  const day = Date.parse(value);
  requireInput(Number.isFinite(day) && new Date(day).toISOString().slice(0,10) === value,
    "date",at,"日期无效");
  return value;
}

export function language(value: unknown, at: number): string {
  requireInput(typeof value === "string" && /^[a-z]{2,3}(?:-[A-Z]{2})?$/.test(value),
    "language",at,"语种需使用固定简码");
  return value;
}

function shape(token: Token, expected: string[]): Record<string,string> {
  const all = Object.keys(token.fields);
  requireInput(all.length === expected.length && expected.every(key => Object.hasOwn(token.fields,key)),
    "fields",token.bytes.from,"书目标签的字段与交换约定不符");
  return token.fields;
}

function batchFrom(token: Token): Batch {
  const row = shape(token,["source","id","edition","date"]);
  const at = token.bytes.from;
  return {source:identifier(row.source,"source",at),id:identifier(row.id,"batch",at),
    edition:quantity(row.edition,1,9_999_999,"edition",at),date:date(row.date,at)};
}

function allocation(token: Token, kind: Allocation["kind"]): Allocation {
  const row = shape(token,["sku","language","site","ticket","copies"]);
  const at = token.bytes.from;
  return {kind, sku:identifier(row.sku,"sku",at),language:language(row.language,at),
    site:identifier(row.site,"site",at),ticket:identifier(row.ticket,"ticket",at),
    copies:quantity(row.copies,1,3000,"copies",at),bytes:token.bytes};
}

/** 抵扣标记允许的标签名（规范名 offset，其余为同义来件写法）。 */
export const OFFSET_TAGS = new Set(["offset","setoff","set-off","deduct","deduction","settle",
  "settlement","claim","writeoff","write-off","netting","match"]);

const OFFSET_CORE_KEYS: Record<"id"|"sku"|"language"|"site"|"copies",string[]> = {
  id:["id","claim","claim-id","claimId","voucher","code","no","number","offset-id"],
  sku:["sku","book","isbn","book-sku"],
  language:["language","lang","locale"],
  site:["site","station","depot"],
  copies:["copies","count","quantity","qty","amount"],
};
/** 活动/场次归属等可选上下文字段。 */
const OFFSET_CONTEXT_KEYS = ["event","activity","session","campaign","reading","day"];
/** 退回额度侧（原回执）的属性别名；裸 ticket 的朝向在 offsetEntry 中按上下文判定。 */
const OFFSET_BACK_KEYS = ["back","back-ticket","backTicket","return","return-ticket","returnTicket",
  "refund","refund-ticket","old","old-ticket","from","from-ticket","quota","credit","source-ticket","receipt"];
/** 本次新发侧回执的属性别名。 */
const OFFSET_ISSUE_KEYS = ["issue","issue-ticket","issueTicket","new","new-ticket","newTicket",
  "grant","grant-ticket","send","send-ticket","to","to-ticket","target","against","settle-ticket"];

function offsetEntry(token: Token): OffsetEntry {
  const fields = token.fields;
  const at = token.bytes.from;
  const accepted = new Set([
    ...Object.values(OFFSET_CORE_KEYS).flat(),
    ...OFFSET_CONTEXT_KEYS,
    "ticket", ...OFFSET_BACK_KEYS, ...OFFSET_ISSUE_KEYS,
  ]);
  for (const key of Object.keys(fields)) {
    requireInput(accepted.has(key),"fields",at,"抵扣标记含约定之外的字段 "+key);
  }
  const read = (keys: string[]): string | undefined => {
    for (const key of keys) {
      const value = fields[key];
      if (value !== undefined && value !== "") return value;
    }
    return undefined;
  };
  const idText = read(OFFSET_CORE_KEYS.id);
  const skuText = read(OFFSET_CORE_KEYS.sku);
  const localeText = read(OFFSET_CORE_KEYS.language);
  const siteText = read(OFFSET_CORE_KEYS.site);
  const copiesText = read(OFFSET_CORE_KEYS.copies);
  const eventText = read(OFFSET_CONTEXT_KEYS);
  requireInput(idText !== undefined && skuText !== undefined && localeText !== undefined &&
    siteText !== undefined && copiesText !== undefined,"fields",at,"抵扣标记的编号、书号、语种、站点或份数不完整");

  const explicitBack = read(OFFSET_BACK_KEYS);
  const explicitIssue = read(OFFSET_ISSUE_KEYS);
  const bareTicket = fields.ticket;
  let back: string | undefined;
  let issue: string | undefined;
  if (explicitBack !== undefined && explicitIssue !== undefined) {
    back = explicitBack;
    issue = explicitIssue;
    requireInput(bareTicket === undefined || bareTicket === back || bareTicket === issue,
      "fields",at,"抵扣标记的 ticket 与两侧回执引用不一致");
  } else if (explicitBack !== undefined) {
    // 朝向 B：ticket 指向本次新发回执，back* 指向原回执。
    back = explicitBack;
    issue = bareTicket;
  } else if (explicitIssue !== undefined) {
    // 朝向 A（规范写法）：ticket 指向原回执，issue* 指向本次新发回执。
    back = bareTicket;
    issue = explicitIssue;
  } else {
    requireInput(false,"fields",at,"抵扣标记必须同时引用符合原回执的退回额度与本次新发回执");
  }
  requireInput(back !== undefined && issue !== undefined,"fields",at,"抵扣标记缺少原回执或新发回执引用");
  return {
    kind:"offset",
    id:identifier(idText,"offset_id",at),
    sku:identifier(skuText,"sku",at),
    language:language(localeText,at),
    site:identifier(siteText,"site",at),
    ticket:identifier(back,"ticket",at),
    issue:identifier(issue,"issue",at),
    copies:quantity(copiesText,1,3000,"copies",at),
    event: eventText === undefined ? null : identifier(eventText,"event",at),
    bytes:token.bytes,
  };
}

interface Opening {
  batch: Batch;
  entries: Transfer["entries"];
  from: number;
  cancelled: boolean;
}

interface Title {
  sku: string;
  language: string;
  copies: number;
  edition: number;
  start: Bytes;
  value: string;
  valueBytes: Bytes | null;
}

export class Exchange {
  private open: Opening | null = null;
  private book: Title | null = null;

  constructor(private readonly accept: (item: Transfer)=>void) {}

  private beginBook(token: Token) {
    const row = shape(token,["sku","language","copies","edition"]);
    const at = token.bytes.from;
    this.book = {sku:identifier(row.sku,"sku",at),language:language(row.language,at),
      copies:quantity(row.copies,1,3000,"copies",at),edition:quantity(row.edition,1,9999,"book_edition",at),
      start:token.bytes,value:"",valueBytes:null};
  }

  private record(item: Transfer["entries"][number]) {
    const batch = this.open;
    requireInput(batch && !batch.cancelled,"closed",item.bytes.from,"批次已经撤回");
    requireInput(batch.entries.length < 2048,"entry_limit",item.bytes.from,"单批书目超过上限");
    batch.entries.push(item);
  }

  private title(token: Token): void {
    const item = this.book!;
    const at = token.bytes.from;
    if (token.kind === "text") {
      requireInput(!item.valueBytes && Array.from(token.value).length <= 280,"title_limit",at,"书名超出允许长度");
      item.valueBytes = token.bytes;
      item.value = token.value.normalize("NFC");
      return;
    }
    requireInput(token.kind === "close" && token.name === "book","title",at,"书名内不能嵌入其他标记");
    requireInput(item.valueBytes && item.value.trim() && !/[\r\n\t]/.test(item.value),"title",at,"书名为空或跨行");
    this.record({kind:"book",sku:item.sku,language:item.language,copies:item.copies,edition:item.edition,title:item.value,
      bytes:{from:item.start.from,to:token.bytes.to}, titleBytes:item.valueBytes});
    this.book = null;
  }

  step(token: Token): void {
    const at = token.bytes.from;
    if (this.book) {
      this.title(token);
      return;
    }
    if (token.kind === "text") {
      requireInput(/^[\r\n\t ]*$/.test(token.value),"text",at,"只有书名可携带正文");
      return;
    }
    if (token.kind === "open" && token.name === "batch") {
      requireInput(!this.open,"overlap",at,"当前批次尚未收尾");
      this.open = {batch:batchFrom(token),entries:[],from:at,cancelled:false};
      return;
    }
    const current = this.open;
    requireInput(current,"batch",at,"书目记录应在批次内");
    if (token.kind === "close" && token.name === "batch") {
      this.accept({batch:current.batch,entries:current.entries,cancelled:current.cancelled,
        bytes:{from:current.from,to:token.bytes.to}});
      this.open = null;
      return;
    }
    requireInput(!current.cancelled,"cancelled",at,"撤回后不能追加书目");
    if (token.kind === "empty" && token.name === "cancel") {
      shape(token,[]);
      current.cancelled = true;
      return;
    }
    if (token.kind === "open" && token.name === "book") {
      this.beginBook(token);
      return;
    }
    if (token.kind === "empty" && OFFSET_TAGS.has(token.name)) {
      this.record(offsetEntry(token));
      return;
    }
    requireInput(token.kind === "empty" && (token.name === "send" || token.name === "return" || token.name === "receive"),
      "record",at,"交换材料内出现未知的书目记录");
    this.record(allocation(token,token.name));
  }

  finish(at: number): void {
    requireInput(!this.open && !this.book,"open_batch",at,"最后一批材料没有完整收尾");
  }
}
