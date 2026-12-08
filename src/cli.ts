import { Catalog } from "./catalog.js";
import { plan, readDemands, siteReport, statusOption, ticketReport } from "./dispatch.js";
import { certify, currentEvidence, proofList, receiptEvidence, selectionFor, verify } from "./evidence.js";
import { identifier, language, whole } from "./exchange.js";
import { InputError, requireInput } from "./markup.js";
import { format,writeBytes,writeOutput } from "./output.js";
import { reconcile,tallyFrom } from "./reconcile.js";
import { chunkWidth, compareReads, readSmall, scanFile } from "./recovery.js";
import { inspect, inventory,receipts,trace } from "./reports.js";

import { exportMaterials } from "./writer.js";

import { availability,flows,reportWindow } from "./flows.js";
import { dailySettlement, evaluateClaims, findClaim, offsetRecords, offsetReport, offsetStatusOption, quotaReport, quotaRows, readClaims } from "./offset.js";

const commands={
  flows:["source","site","language"],
  availability:["site","sku","language"],
  window:["source","first","last"],
  encode:["material","output"],
  inspect:["partial"],
  compare:["widths"],
  inventory:["source","language","available"],
  tickets:["site","after","limit","status"],
  site:["id"],
  plan:["demand"],
  reconcile:["tally"],
  receipts:["source","after","limit"],
  trace:["from","to"],
  book:["source","sku","language"],
  ticket:["source","id"],
  certify:["selection","save"],
  verify:["certificate"],
  offsets:["site","source","language","status","event","after","limit"],
  claims:["site","source","language","status","event","after","limit"],
  setoffs:["site","source","language","status","event","after","limit"],
  deductions:["site","source","language","status","event","after","limit"],
  daily:["site","source","language","event"],
  settlement:["site","source","language","event"],
  dayclose:["site","source","language","event"],
  offset:["source","id","site","language","status","event","after","limit"],
  claim:["source","id","site","language","status","event","after","limit"],
  "offset-claim":["source","id","site","language","status","event","after","limit"],
  deduct:["source","id","site","language","status","event","after","limit"],
  quota:["source","ticket"],
  credit:["source","ticket"],
  balance:["source","ticket"],
  settle:["claims"],
  evaluate:["claims"],
} as const;

type Command=keyof typeof commands;
const common=["file","catalog","chunk"];

/** 把同义选项名归一到本台约定的选项，兼容不同来件/脚本的调用习惯。 */
function normalizeArgs(args: string[]): string[] {
  const alias: Record<string,string> = {
    "--src":"--source","--source-id":"--source",
    "--claim":"--id","--claim-id":"--id","--claimId":"--id","--voucher":"--id",
    "--code":"--id","--no":"--id","--offset-id":"--id",
    "--back":"--ticket","--back-ticket":"--ticket","--return":"--ticket",
    "--refund":"--ticket","--original":"--ticket","--receipt":"--ticket","--ticket-id":"--ticket",
    "--state":"--status","--claims-file":"--claims","--input":"--claims",
  };
  return args.map(value => alias[value] ?? value);
}

class Options {
  private values=new Map<string,string>();

  constructor(args:string[],allowed:readonly string[]) {
    requireInput(args.length%2===0,"args",0,"每项命令参数都需要一个值");
    for(let index=0;index<args.length;index+=2) {
      const option=args[index];
      const key=option.slice(2);
      const value=args[index+1];
      requireInput(option.startsWith("--") && allowed.includes(key),"args",0,"未知参数 "+option);
      requireInput(value && !value.startsWith("--") && !this.values.has(key),"args",0,"参数缺值或重复");
      this.values.set(key,value);
    }
  }

  optional(name:string) {
    return this.values.get(name);
  }

  get(name:string,fallback?:string) {
    const value=this.values.get(name)??fallback;
    requireInput(value!==undefined,"args",0,"缺少 --"+name);
    return value;
  }

  id(name:string) {
    return identifier(this.get(name),name,0);
  }

  number(name:string,fallback?:number) {
    const text=this.get(name,fallback?.toString());
    requireInput(/^(0|[1-9][0-9]{0,14})$/.test(text),name,0,"参数应为整数");
    return whole(Number(text),0,Number.MAX_SAFE_INTEGER,name,0);
  }

  yes(name:string) {
    const value=this.get(name,"no");
    requireInput(value==="yes" || value==="no",name,0,"参数应为 yes 或 no");
    return value==="yes";
  }
}

async function execute(command:Command,options:Options) {
  const catalog=new Catalog(await readSmall(options.get("catalog"),512*1024));
  if(command==="encode") {
    const material=await readSmall(options.get("material"),10*1024*1024);
    const output=exportMaterials(material,catalog);
    await writeBytes(options.get("output"),output.data);
    return {records:output.records,bytes:output.data.length};
  }
  const file=options.get("file");
  if(command==="compare") {
    const widths=options.get("widths","1,127,4096").split(",").map(value=>{
      requireInput(/^[1-9][0-9]{0,6}$/.test(value),"widths",0,"宽度应为整数");
      return chunkWidth(Number(value));
    });
    return compareReads(file,catalog,widths);
  }
  const result=await scanFile(file,catalog,chunkWidth(options.number("chunk",8192)),command==="inspect" && options.yes("partial"));
  const ledger=result.ledger;
  switch(command) {
    case "flows":
      return flows(ledger,{source:options.optional("source"),site:options.optional("site"),language:options.optional("language")});
    case "availability":
      return availability(ledger,options.id("site"),options.id("sku"),language(options.get("language"),0));
    case "window":
      return reportWindow(ledger,options.id("source"),options.number("first"),options.number("last"));
    case "inspect":
      return inspect(result);
    case "inventory": {
      const locale=options.optional("language");
      return inventory(ledger,{source:options.optional("source"),language:locale?language(locale,0):undefined,
        onlyAvailable:options.yes("available")});
    }
    case "tickets":
      return ticketReport(ledger,{site:options.optional("site"),after:options.optional("after"),
        limit:options.number("limit",20),status:statusOption(options.optional("status"))});
    case "site":
      return siteReport(ledger,options.id("id"));
    case "plan":
      return plan(ledger,readDemands(await readSmall(options.get("demand"),1024*1024)));
    case "reconcile":
      return reconcile(ledger,tallyFrom(await readSmall(options.get("tally"),4*1024*1024)));
    case "receipts":
      return receipts(ledger,{source:options.optional("source"),after:options.number("after",0),limit:options.number("limit",20)});
    case "trace": {
      const from=options.number("from");
      const to=whole(options.number("to"),from+1,result.bytes,"to",from);
      return trace(ledger,{from,to});
    }
    case "book": {
      const entry=currentEvidence(ledger,options.id("source"),options.id("sku"),language(options.get("language"),0));
      return {entry,evidence:await proofList(file,result,[entry.proof])};
    }
    case "ticket": {
      const entry=receiptEvidence(ledger,options.id("source"),options.id("id"));
      return {entry,evidence:await proofList(file,result,[entry.proof,...entry.actions])};
    }
    case "certify": {
      const selection=selectionFor(await readSmall(options.get("selection"),128*1024));
      const certificate=await certify(file,result,selection);
      const save=options.optional("save");
      if(save) await writeOutput(save,certificate);
      return certificate;
    }
    case "verify":
      return verify(file,result,await readSmall(options.get("certificate"),4*1024*1024));
    case "offsets":
    case "claims":
    case "setoffs":
    case "deductions":
      return offsetReport(ledger,{
        source:options.optional("source"),
        site:options.optional("site"),
        language:options.optional("language") ? language(options.get("language"),0) : undefined,
        status:offsetStatusOption(options.optional("status")),
        event:options.optional("event"),
        after:options.number("after",0),
        limit:options.number("limit",20),
      });
    case "daily":
    case "settlement":
    case "dayclose":
      return dailySettlement(ledger,{
        source:options.optional("source"),
        site:options.optional("site"),
        language:options.optional("language") ? language(options.get("language"),0) : undefined,
        event:options.optional("event"),
      });
    case "offset":
    case "claim":
    case "offset-claim":
    case "deduct": {
      const id = options.optional("id");
      if (id === undefined) {
        return offsetReport(ledger,{
          source:options.optional("source"),
          site:options.optional("site"),
          language:options.optional("language") ? language(options.get("language"),0) : undefined,
          status:offsetStatusOption(options.optional("status")),
          event:options.optional("event"),
          after:options.number("after",0),
          limit:options.number("limit",20),
        });
      }
      const entry=findClaim(ledger,options.optional("source"),identifier(id,"id",0));
      return {entry,evidence:await proofList(file,result,[entry.proof,...entry.returnEvidence,...entry.issueEvidence])};
    }
    case "quota":
    case "credit":
    case "balance": {
      const ticket = options.optional("ticket");
      if (ticket === undefined) {
        return {quotas:quotaRows(ledger,offsetRecords(ledger,{source:options.optional("source")}))};
      }
      return quotaReport(ledger,options.optional("source"),options.id("ticket"));
    }
    case "settle":
    case "evaluate": {
      const claims=readClaims(await readSmall(options.get("claims"),1024*1024));
      return evaluateClaims(ledger,claims);
    }
  }
}

try {
  const [command,...args]=process.argv.slice(2);
  if(command===undefined || command==="--help" && !args.length) {
    process.stdout.write(format({usage:"npm start -- COMMAND --file FILE --catalog CONFIG",
      commands:Object.keys(commands),common,options:commands}));
  } else {
    requireInput(Object.hasOwn(commands,command),"args",0,"未知命令");
    const choice=command as Command;
    const normalized=normalizeArgs(args);
    process.stdout.write(format(await execute(choice,new Options(normalized,[...common,...commands[choice]]))));
  }
} catch(error) {
  const diagnostic=error instanceof InputError ? {code:error.code,at:error.at,message:error.message} :
    {code:"operation",message:error instanceof Error?error.message:String(error)};
  process.stderr.write(format(diagnostic));
  process.exitCode=2;
}
