# 冬季滑雪团课履约台

教务可以安排滑雪团课、查看实际可用名额并为学员留位。教练按冻结的大纲记录当班实际授课，财务核对现金或课包扣除。模型中的人员、场地、价格和业务规则属于合成案例，服务仅管理课程承诺及现场记录。

## 运行

需要 Node.js 22.16 或更新版本。依赖安装完成后执行：

```sh
npm run build
npm test
npm run demo
npm start
```

演示通过本机 HTTP 从开班一直办理到部分授课结课和归还课时。服务监听 `127.0.0.1`，默认端口 3000。环境变量 `PORT` 和 `DESK_FILE` 指定端口和 SQLite 文件。此工作台的岗位来自可信本机业务客户端，操作请求带 `X-Desk-Actor` 与 `X-Desk-Role`（`office`、`coach`、`finance`）。写入请求需使用 `Content-Type: application/json` 与 `Idempotency-Key`。同一员工、岗位和请求编号重发原请求时可以取回原回执。不同请求内容须使用新编号。

另有 `npm run demo:cross` 演示跨元旦晚场：预收 120 元、跨切点区间证据粒度不足挂核对、前账段交割并关账、关账后补录凭证形成差额调整单、后续阶段改用课包、中断后退回未履约预收并释放课时、两段账段凭据对账一致。

业务时间统一传 Unix 分钟整数；年龄用北京时间开课日期判定。课程、课包、账段和时段采用开始包含、结束不含的区间，要求覆盖整段时，结束点可以相等。金额使用整数分，课包用整数最小课时单位。权重使用 0–10000，现金或课时收费最终按一次四舍五入。正常教学记录仅允许末项是部分履约，结课时保存真实授课依据及费用。预约暂留到期、取消和全班关闭会适时释放预留；已生成费用及旧收付凭据可以继续回查。

## 教务

- 用 `POST /venues`、`POST /coaches` 与 `POST /products` 登记场地、教练和课型。教练有 `endorsements`、最高可教等级 `highest` 与 `availability`。课型用 `stageLabels`、`stageWeights`、`seatMaximum`、`perCoach`、`cashPrice`、`packUnits`、`lateMinutes`、`lateBps`、`noShowBps`、`holdMinutes` 定义人数和履约规则。板种为 `ski` 或 `board`。等级是 `first`、`foundation`、`turns`、`independent`。
- `GET /lessons/planning` 根据场地、课型、起止时间、课长和人数试算一名教练能承担的窗口。 `POST /lessons` 按 `venue`、`product`、`start`、`end`、`coaches` 和 `seatCount` 开班。可选 `productVersion` 使用已发布的指定版本。 `GET /lessons/:id/roster` 查名册、余量和版本。
- `POST /learners` 登记姓名与 `birth`（YYYY-MM-DD）。 `POST /learners/:id/consents` 登记监护人编号、从何时生效及到何时结束，`revoke-consent` 撤回指定授权。教练可在 `POST /learners/:id/assessments` 提交本人有资质的评定。
- `GET /lessons/options` 可按学员、时段和可选课包查询可报名课程及阻塞。现场用 `POST /bookings` 暂留一席，可填 `pack`。确认操作 `POST /bookings/:id/confirm` 需要当前预留版本 `expected`。该字段在换排班、退出、缩班、开课及出勤更正中也用来防止覆盖已有操作。
- `POST /lessons/:id/capacity` 调整名额时可提交明确要释放的暂留编号；正在授课的班不能直接取消。 `GET /learners/:id/itinerary` 查本人的预约、交付结果与课时余额。

## 教学与收款

- 到开课时间后由该班授权教练调用 `POST /field/lessons/:id/open` 冻结已确认名册。 `POST /field/bookings/:id/checkin` 确认现场资格。 `stages` 接受阶段（从 0 开始）、完成量、时间和备注。 `correct-stage` 可更正本人登记的末项阶段。 `resolve` 按实际情况写入 `taught`、`interrupted`、`excused`、`absent`。
- 班次结束后调用 `POST /field/lessons/:id/close`。所有已确认学员必须有出勤结论；结账失败会撤销该次操作中的所有账单。 `GET /lessons/:id/brief` 可看到尚缺哪一项资料。
- 财务用 `POST /packs` 登记个人课包。用 `POST /payments` 按账单收款，`POST /credits` 根据原付款登记退款。已封存账段不能补写旧业务时间。预览及关账由 `GET /periods/preview` 与 `POST /periods` 提供。关账输入包括起止时间和当前预览的应收、实收、退款、课时与跨段实收。
- `GET /invoices/:id/explain` 展开冻结价格、计算依据、阶段结果和实收记录。 `GET /finance/reconcile` 核查凭据、课包和闭班有无不一致。 `GET /periods/:id` 查当时归入账段的票据。 `GET /audit` 可按 `subject`、`after`、`limit` 查操作索引。

## 跨账段晚场与现金预收

跨元旦等会计切点营业的晚场课（课次区间跨过切点，第一教学段在关账切点之前、后续段落在下一账段）走独立的跨段流程；普通当天课仍用上面的开班—登记—`/field/lessons/:id/close` 整课一次账单流程，互不影响。

纪律约定：预收只是收到钱，在段账单认可前始终是负债，不计收入；认可只能来自现场区间凭证与开课时冻结的阶段费用权重，证据粒度不足的片段挂 `review` 待核对，绝不把整课现金或课时按时间平均拆到两段；同一张凭证不得在多张段账单重复认可，同一学员累计认可权重不得超过 10000；已用现金（含预收结转）或课包结清的权重不能再收费。

办理顺序与接口：

1. 照常 `POST /lessons`、`POST /bookings`、`/confirm`，教练 `/field/lessons/:id/open` 与签到。晚场可现金报名，也可在后续段临时指定课包做混合结算。
2. 财务在晚班开始时 `POST /prepayments`（`finance`）登记部分学费：`{id,booking,amount,at,note?}`。金额为整数分，`at` 为业务分钟且不晚于办理时间，所在业务时间不得已封存。`GET /prepayments` 可按 `learner`、`booking` 过滤；`GET /prepayments/:id` 返回预收、结转分配、退款与余额（`amount/applied/refunded/unapplied`）。
3. 授权教练用 `POST /field/bookings/:id/evidence`（`coach`）按实际区间登记授课凭证：`{id,stage,units,at,from,to,note,refines?}`。`stage` 为大纲阶段序号，`units` 是该阶段完成量 1–10000，`from/to` 是实际授课区间（半开，须落在课次与签到之后）。关账后补录证明前段的更细凭证时，用新 `id` 并以 `refines` 指向被细化的粗凭证；粗凭证在定量汇总中由细化凭证替代，其历史挂账仍保留在已签发段单上。
4. 财务用 `POST /cross/lessons/:id/cut-plan`（`finance`）声明切点 `{cuts:[{id?,at,label?}]}`，切点必须落在课次区间内；声明同时为已确认学员建立跨段状态与课包预留。该步骤也可省略——首张段账单按所给窗口计算，台账按切点计划切片展示。
5. 阶段交割用 `POST /segment-charges`（`finance`；别名 `/segments`、`/cross/segment-charges`、`/cross/segments`、`/cross/settlements`）：`{id,booking,from,to,at,evidence?,pack?,prepayment?,kind?:'segment'|'adjustment',adjusts?,basisPeriod?,note?}`。系统对窗口内完整落区的凭证按 `Σ units×stageWeight` 折算认可权重 `recognizedBps`（向下取整到整课 bps），跨过窗口边界又无分段完成量的凭证进入 `review`（`code=crossing_interval_unsplit`，含凭证号、区间、切点、待核 bps 与 `needed`）。现金段单按冻结 `cashPrice` 一次四舍五入（`rounded`）；带 `pack`（或报名本身是课包）时按冻结 `product.packUnits` 折算课时并校验课包余额。`prepayment` 给出预收号时，在同一事务内按段单应收生成 `source:'prepayment'` 的结转收款（编号 `<段单id>-alloc`）并增加预收 `applied`，不足部分仍可用 `POST /payments` 补收。同一学员同一窗口只允许一张 `segment` 单，差额用 `kind:'adjustment'` 新单入账。
6. 关账仍用 `GET /periods/preview` 与 `POST /periods`；预览在原五项口径外增加 `advances/advanceReceived`（本期预收现金）、`advanceRefunds/advanceReturned`、`advanceApplied`（预收结转内部核销）、`crossCharges/crossAdjustments/crossReviewBps`。`expected` 可带这些新数值做预核（旧五项仍必填）。关账会把本期段账单的当时认可值、复核项与收付固化进 `Period.cross` 证明，并给段单盖 `period/frozenAt`；课次结束点落在窗口内且仍 running 的普通拦截规则不变，因此跨零点课在切点后、结束前即可先封前账段。`GET /periods/:id` 的 `crossBook` 即冻结证明；关账后补录的差额调整单按其入账时间归入下一账段，旧账段数值与收付不变。
7. 课次结束后教练对每名学员照旧 `POST /field/bookings/:id/resolve`（中断/完整等结论现在同时核算阶段点与区间凭证），再用 `POST /field/lessons/:id/cross-close`（`coach`；别名 `/cross/lessons/:id/close`）终局：核对结论、结束课次、把课包报名的未用预留清零释放，并返回每人台账。已进入跨段流程的课调用普通 `/field/lessons/:id/close` 会得到 `cross_close_required`；普通课调用跨段终局得到 `not_cross_lesson`。
8. 未履约现金用 `POST /prepayments/:id/refunds`（`finance`，`{id,amount,at,reason}`）退回未核销预收；或用 `POST /cross/bookings/:id/refund-unperformed`（`finance`，`{id,amount?,at,reason}`）按预收凭据逐张 FIFO 生成退款记录。已结转段单的现金如需退回，走原有 `POST /credits` 对结转收款退款。未发生的课包课时在 cross-close 时释放预留，`GET /packs/:id` 与 `GET /learners/:id/itinerary` 下一次查询即体现 `consumed/held/available` 与 `advances[].unapplied`。

凭据对应查询：

- `GET /cross/lessons/:id/ledger`（`office/finance/coach`，教练限本班）与别名 `GET /lessons/:id/cross-ledger`、`GET /cross/bookings/:id/ledger`：逐学员给出切点切片的证据归属、每张段单/调整单的认可 bps、现金与课时、付款（含预收结转）与退款、每张预收的应用/退款/未用、`refundableCash`、`releasableUnits` 与待核对项。
- `GET /invoices/:id/explain` 对段账单返回区间凭证、窗口、冻结价格核对与全部收付；`GET /lessons/:id/charges` 聚合同一预约的多张段单。
- `GET /finance/reconcile` 新增预收应用/退款小计、预收超额、凭证复用/缺失、累计认可超 10000、段单价格重算、课包跨段扣减与跨段终局完整性核查；无跨段数据时结果与旧口径一致。
- `GET /learners/:id/itinerary` 的日程增加 `cross` 段状态，顶层增加 `advances` 预收余额。

`tests/crossperiod.test.ts` 覆盖全链路：跨元旦切点的预收与证据不足挂核、两段交割、关账后补录差额、现金+课包混合结算、凭证复用拒绝、超额退款、课包预留释放与余额查询、旧账段冻结不变、幂等重放，以及普通当天课回归。

源码按课型资格与排班（`src/program`）、学位和课包（`src/sales`）、现场授课（`src/field`）、财务凭据与账段（`src/finance`）、跨账段证据归属与段交割（`src/cross`）、本地 HTTP 接入（`src/desk`）和 SQLite 回执（`src/storage`）组织。SQLite 事务在同一提交中保存业务状态和原请求回执。测试包括并发预约、授权撤回、部分履约、迟到退款、跨账段预收与段交割，以及服务重开后按原请求取回回执。
