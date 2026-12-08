# 多语书屋增补材料台

用本地命令接收合成的捐赠书目，核对指定来源是否可以投放、书屋实收及尚未到达份数，并按字节查回所引用的材料。示例里包含中文和高棉文图册。

```sh
npm ci
npm run build
npm start -- --help
npm test
npm run acceptance
```

## 从清单生成交换材料

```sh
npm start -- encode --catalog samples/catalog.json --material samples/material.json --output /tmp/books.exchange
npm start -- inspect --catalog samples/catalog.json --file /tmp/books.exchange --chunk 13
npm start -- compare --catalog samples/catalog.json --file /tmp/books.exchange --widths 1,57,4096
```

输入是受限的标记格式。一个材料包由若干 `batch` 依次组成，包含来源、批次号、递增版次与日期。每条 `book` 包含书号、语种、版次及份数，正文为书名，允许五种基本实体转义。调拨、点收和撤销尚未点收的部分分别用 `send`、`receive`、`return` 空标记，引用同一书号、语种、目的站和回执号。阅读活动的退回抵扣用 `offset` 空标记：带独立抵扣单号 `id`，以 `ticket` 引用符合原回执的已核对退回、以 `issue` 引用本次新发回执，`sku/language/site/copies` 描述抵扣行（两侧必须同语种、同站点，书号可以不同）。只在批次完整收尾后更新库存；批次尾前的 `cancel` 记取消回执。原始文字和范围是半开的 UTF-8 字节位置。

`inspect --partial yes` 保留坏材料之前已经正式收齐的状态和停止原因。通常读入失败会将诊断写到标准错误并返回状态码 2。生成材料与保存证明需要独立的新路径，以防覆盖既有文件。

## 查看可发范围和收件

所有查询需要 `--catalog` 和 `--file`。`site --id sun` 可查站点未收数量和容量。`tickets` 按站点、来源和回执排序，支持按 `--status` 筛选及用 `--after` 接续。可用 `plan --demand samples/demand.json` 看建议，以输入顺序分配余量；`reconcile --tally samples/tally.json` 按书架材料核对实收。建议和盘点报告是查询，实际变动通过新交换批次记录。

`book` 可回看当前书名的原文，`ticket` 返回正式调拨和相关动作的原始范围。`certify --selection samples/selection.json --save /tmp/books.proof` 保存供复算的证明，再用 `verify --certificate /tmp/books.proof` 检查所使用的材料及有效的库存与回执。证明的哈希用于检查一致性，证据源和登记仍应由值班员保管。

`trace` 按字节区间反查关联状态，`receipts` 按原接收顺序分页，`inventory` 查书目库存，`flows` 汇总各站点往返，`availability` 判断某目的地实际可收的书目份数，`window` 检查已登记版次中的缺口。

## 阅读活动的退回抵扣与日结

一次阅读活动同时有旧书返还和新书发放时，结算台用 `offset` 记录把“已核对的同语种退回额度”实际抵到“本次新发”上。抵扣只做结算链接与额度占用登记，不改写 `send/receive/return` 已形成的回执数量：已点收的回执不会被撤去，未参与抵扣的承诺继续按原余额履行。

```sh
npm start -- encode --catalog samples/catalog.json --material samples/offset-material.json --output /tmp/reading.exchange
npm start -- daily   --catalog samples/catalog.json --file /tmp/reading.exchange
npm start -- offsets --catalog samples/catalog.json --file /tmp/reading.exchange --status denied
npm start -- claim   --catalog samples/catalog.json --file /tmp/reading.exchange --source donor --id Setoff-02
npm start -- quota   --catalog samples/catalog.json --file /tmp/reading.exchange --source donor --ticket OldTicket
npm start -- settle  --catalog samples/catalog.json --file /tmp/reading.exchange --claims samples/offset-claims.json
npm run offset-acceptance
```

规则与查询口径：

- **仅限本次完整交换**：抵扣只能引用同一交换文件中已经完整收尾批次里的原回执退回；另一活动（另一个台账/文件）和尚未到达（未收尾或截断）批次的退回不可预用。批次按流顺序事务提交，同一批内允许先发后退、再抵扣。
- **同语种、同站点、符合原回执**：退回侧回执的书号/语种/站点与标记一致，新发侧与退回侧语种、站点一致；两侧书号允许不同。结构或范围不符返回 `ticket_missing`、`offset_issue_missing`、`offset_language`、`offset_site`、`offset_sku` 等诊断并拒绝该批。
- **同一退回额度只认可一次**：多份相互关联的来件按实际受理次序竞争；首个主张 `accepted` 并占用额度，后续主张落为 `denied`（`quota_occupied` / `quota_short` / `issue_settled`），记录仍随批次正式留档。失败方用 `claim --id` 可查 `status`、`reason` 与 `occupiedBy`（占用它的抵扣单号键），`quota` 列出额度的 `verifiedReturned/consumed/available` 及全部 `occupants/attempts`。
- **两边留证**：`claim`/`offset` 返回抵扣标记自身、退回侧原 `send` 及其 `receive/return` 动作、新发侧 `send` 的半开字节范围与逐字节原文校验和，争议时两侧证据都可回读。
- **重复与边界一致**：同一抵扣单号同内容重复到达记 `duplicate` 且不二次占用，内容改变报 `offset_identity`；相同材料按任意分块边界重读，受理次序、序号、哈希与凭证一致（`compare --widths` 的指纹已包含抵扣台账）。只收到一段（截断）或批次在确认前 `cancel` 时，已收尾状态保留，未确认的抵扣与两侧状态都不变。
- `settle --claims` 是只读的主张评估：输入 `samples/offset-claims.json` 那样的主张清单，按输入顺序结合台账已占用额度给出每笔成败与占用方，供结算前核对；实际变动仍由新的交换批次记录。命令别名：`claims`/`setoffs` 等同 `offsets`，`settlement`/`dayclose` 等同 `daily`，`credit` 等同 `quota`。
