import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { classEnd, classStart, day, fixture, slot } from './support.js';

type App = Awaited<ReturnType<typeof fixture>>;

// 北京时区 2027-01-01 00:00 = UTC 2026-12-31 16:00，作为跨元旦切点。
const C = Math.floor(Date.parse('2026-12-31T16:00:00Z') / 60000);
const S = C - 120;   // 北京 2026-12-31 22:00 晚场开始
const E = C + 180;   // 北京 2027-01-01 03:00 计划结束
const P1 = { from: C - 1440, to: C };   // 12 月 31 日账段
const P2 = { from: C, to: C + 200 };    // 次年账段（覆盖课后）

async function configureCross(app: App) {
    app.setTime(C - 5000);
    await app.command('/venues', { id: 'nye', name: '跨年雪场', limit: 20 });
    await app.command('/coaches', {
        id: 'lin', highest: 'independent', endorsements: ['ski'],
        availability: [{ from: day, to: C + 5000 }],
    });
    await app.command('/products', {
        id: 'nye', track: 'ski', minimumAge: 9, minimumLevel: 'first',
        stageLabels: ['热身', '转弯', '复盘'], stageWeights: [2000, 5000, 3000],
        seatMaximum: 12, perCoach: 6, cashPrice: 20000, packUnits: 10,
        lateMinutes: 30, lateBps: 2000, noShowBps: 4000, holdMinutes: 20,
        expected: 0,
    });
    await app.command('/learners', { id: 'aya', name: '阿雅', birth: '1990-01-01' });
    await app.command('/learners', { id: 'bo', name: '小波', birth: '1991-02-02' });
    await app.command('/learners', { id: 'co', name: '可可', birth: '1992-03-03' });
    await app.command('/lessons', {
        id: 'cls', product: 'nye', venue: 'nye', start: S, end: E,
        coaches: ['lin'], seatCount: 6,
    });
    return { C, S, E, P1, P2 };
}

async function enrollCash(app: App, booking: string, learner: string) {
    app.setTime(S - 10);
    await app.command('/bookings', { id: booking, lesson: 'cls', learner });
    return app.command('/bookings/' + booking + '/confirm', { expected: 1 });
}

async function openAndCheckin(app: App, booking: string) {
    app.setTime(S);
    const opened = await app.openClass('cls');
    app.setTime(S + 2);
    await app.command('/field/bookings/' + booking + '/checkin', { expected: 1 }, { role: 'coach' });
    return opened;
}

test('跨元旦晚场：预收不确认收入，证据不足挂核对，两段交割+课包混合结算+补录差额+退款释放全链路', async (t: TestContext) => {
    const app = await fixture(t);
    await configureCross(app);

    // 学员阿雅以现金报名；另购课包，准备承担跨年后的后续部分。
    await enrollCash(app, 'b-aya', 'aya');
    await app.command('/packs', {
        id: 'pk-aya', learner: 'aya', track: 'ski', boughtAt: day, until: C + 5000,
        units: 30, unitPrice: 2000,
    }, { role: 'finance' });
    const opened = await openAndCheckin(app, 'b-aya');

    // 晚班开始时登记部分学费 120 元——只是预收款。
    app.setTime(C - 100);
    const advance = await app.command('/prepayments', {
        id: 'pre-aya', booking: 'b-aya', amount: 12000, at: C - 100, note: '跨年晚场部分学费',
    }, { role: 'finance' });
    assert.equal(advance.amount, 12000);

    // 切点前完整完成阶段一（权重 2000）：区间凭证充分。
    app.setTime(C - 60);
    await app.command('/field/bookings/b-aya/evidence', {
        id: 'e1', stage: 0, units: 10000, from: C - 115, to: C - 60, at: C - 60,
        note: '阶段一热身完整完成',
    }, { role: 'coach' });

    // 一张区间凭证跨过切点（22:50–01:20），只登记了阶段二 60% 完成量，
    // 没有切点两侧的分段完成量——粒度不足，不能平均拆钱。
    app.setTime(C + 80);
    await app.command('/field/bookings/b-aya/evidence', {
        id: 'e2', stage: 1, units: 6000, from: C - 40, to: C + 80, at: C + 80,
        note: '转弯练习跨零点进行',
    }, { role: 'coach' });

    // 首次关账（课次仍在 running，结束点在次账段）：声明元旦切点并为前账段做阶段交割。
    app.setTime(C + 90);
    await app.command('/cross/lessons/cls/cut-plan', {
        cuts: [{ id: 'ny', at: C, label: '元旦会计切点' }],
    }, { role: 'finance' });
    const seg1 = await app.command('/segment-charges', {
        id: 'seg-p1', booking: 'b-aya', from: P1.from, to: P1.to, at: C - 1,
        prepayment: 'pre-aya', note: '2026 账段交割',
    }, { role: 'finance' });
    assert.equal(seg1.charge.recognized, 2000);
    assert.equal(seg1.charge.cash, 4000);           // 20000 * 2000bps 一次四舍五入
    assert.equal(seg1.charge.units, 0);
    assert.equal(seg1.account.review.length, 1);
    assert.equal(seg1.account.review[0]!.reference, 'e2');
    assert.equal(seg1.account.review[0]!.bps, 3000);
    assert.match(seg1.account.review[0]!.message, /不能按时间或现金平均拆分/);
    assert.equal(seg1.allocation?.amount, 4000);    // 预收结转 40 元
    const preAfterP1 = await app.query('/prepayments/pre-aya', 'finance');
    assert.deepEqual([preAfterP1.balance.applied, preAfterP1.balance.unapplied], [4000, 8000]);

    const p1Preview = await app.query('/periods/preview?from=' + P1.from + '&to=' + P1.to, 'finance');
    assert.equal(p1Preview.advanceReceived, 12000);  // 预收现金计入本期实收凭据
    assert.equal(p1Preview.cashBilled, 4000);       // 只有充分证据的 2000bps 被认可
    assert.equal(p1Preview.cashReceived, 4000);     // 结转核销凭据（内部，非新现金）
    const p1 = await app.command('/periods', { id: 'p1', from: P1.from, to: P1.to, expected: p1Preview },
        { role: 'finance' });
    assert.equal(p1.id, 'p1');
    const briefRunning = await app.query('/lessons/cls/brief');
    assert.equal(briefRunning.state, 'running');    // 首次关账时后续是否继续尚不确定

    // 关账后教练补录两张细化凭证：e3 证明切点前实际授课（新凭据），e4 证明切点后部分。
    app.setTime(C + 95);
    await app.command('/field/bookings/b-aya/evidence', {
        id: 'e4', stage: 1, units: 3000, from: C, to: C + 80, at: C + 85,
        note: '切点后转弯练习', refines: 'e2',
    }, { role: 'coach' });
    app.setTime(C + 120);
    await app.command('/field/bookings/b-aya/evidence', {
        id: 'e3', stage: 1, units: 3000, from: C - 40, to: C, at: C + 120,
        note: '关账后补录：切点前实际完成的转弯练习', refines: 'e2',
    }, { role: 'coach' });

    // 差额以新的调整业务记录入当前账段，指向旧账段与原段单；旧账段不被改写。
    app.setTime(C + 121);
    const adj = await app.command('/segment-charges', {
        id: 'seg-adj1', booking: 'b-aya', from: P1.from, to: P1.to, at: C + 121,
        kind: 'adjustment', adjusts: 'seg-p1', basisPeriod: 'p1', evidence: ['e3'],
        prepayment: 'pre-aya', note: '补录前段凭证的认可差额',
    }, { role: 'finance' });
    assert.equal(adj.charge.recognized, 1500);
    assert.equal(adj.charge.cash, 3000);
    assert.equal(adj.allocation?.amount, 3000);

    // 后续允许部分学员改用课包承担（混合结算）；已用现金结清的前段不再收费。
    app.setTime(C + 176);
    const segP2 = await app.command('/segment-charges', {
        id: 'seg-p2', booking: 'b-aya', from: P2.from, to: P2.to, at: C + 175,
        evidence: ['e4'], pack: 'pk-aya', note: '跨年后阶段以课包结算',
    }, { role: 'finance' });
    assert.equal(segP2.charge.recognized, 1500);
    assert.equal(segP2.charge.units, 2);            // round(10 * 1500bps)
    assert.equal(segP2.charge.cash, 0);
    assert.equal(segP2.charge.amount, 4000);        // 课包单价 2000 * 2 课时

    // 同一张凭证不能在另一张账单重复认可（用不与段单窗口重复的窗口命中凭证复用检查）。
    const reused = await app.request('/segment-charges', {
        id: 'seg-dup-ev', booking: 'b-aya', from: C + 100, to: C + 199, at: C + 175, evidence: ['e4'],
    }, { role: 'finance', expected: 409 });
    assert.equal(reused.code, 'evidence_reused');

    // 台账：各段应收/实收/预收/可退凭据一一对应。
    const ledger = await app.query('/cross/lessons/cls/ledger', 'finance');
    const bl = ledger.bookings.find((row: { booking: string }) => row.booking === 'b-aya')!;
    assert.equal(bl.cross, true);
    assert.deepEqual(bl.cuts.map((c: { at: number }) => c.at), [C]);
    assert.deepEqual([bl.totals.recognizedBps, bl.totals.billedCash, bl.totals.billedUnits],
        [5000, 7000, 2]);
    assert.deepEqual([bl.totals.prepaymentReceived, bl.totals.prepaymentApplied,
        bl.totals.unappliedPrepayment, bl.totals.refundableCash], [12000, 7000, 5000, 5000]);
    assert.equal(bl.review.length, 0);              // 粗凭证已被 e3/e4 细化替代
    assert.deepEqual(bl.charges.map((c: { id: string }) => c.id), ['seg-p1', 'seg-adj1', 'seg-p2']);
    const p1Charge = bl.charges[0]!;
    assert.equal(p1Charge.status, 'frozen');
    assert.equal(p1Charge.period, 'p1');
    assert.equal(p1Charge.payments[0]?.source, 'prepayment');

    // 课包余额立即体现已扣 2 课时（现金报名、后续临时用包，无预留）。
    const packAfter = await app.query('/packs/pk-aya', 'finance');
    assert.deepEqual([packAfter.balance.held, packAfter.balance.consumed, packAfter.balance.available],
        [0, 2, 28]);

    // 教练登记中断结论并终局跨段课。
    const bookingView = await app.query('/bookings/b-aya', 'office');
    await app.command('/field/bookings/b-aya/resolve', {
        expected: bookingView.visit.revision, kind: 'interrupted', reason: '跨年后天气变化，复盘阶段未进行',
    }, { role: 'coach' });
    app.setTime(C + 190);
    const closed = await app.command('/field/lessons/cls/cross-close', {
        expected: opened.lesson.rosterRevision,
    }, { role: 'coach' });
    assert.equal(closed.lesson.status, 'closed');
    const finalization = closed.finalizations.find((f: { booking: string }) => f.booking === 'b-aya')!;
    assert.equal(finalization.outcome, 'interrupted');
    assert.equal(finalization.deliveredBps, 5000);
    assert.equal(finalization.ledger.totals.refundableCash, 5000);

    // 退回未履约的 50 元预收；超额退款被拒。
    app.setTime(C + 195);
    const refund = await app.command('/prepayments/pre-aya/refunds', {
        id: 'rf-aya', amount: 5000, at: C + 195, reason: '课程未上完，退回未履约预收',
    }, { role: 'finance' });
    assert.equal(refund.amount, 5000);
    app.setTime(C + 197);
    const overRefund = await app.request('/prepayments/pre-aya/refunds', {
        id: 'rf-over', amount: 1, at: C + 196, reason: '超额',
    }, { role: 'finance', expected: 409 });
    assert.equal(overRefund.code, 'prepayment_refund_excess');
    const preFinal = await app.query('/prepayments/pre-aya', 'finance');
    assert.deepEqual([preFinal.balance.applied, preFinal.balance.refunded, preFinal.balance.unapplied],
        [7000, 5000, 0]);

    // 学员行程与课包余额在下一次查询时体现退款与课时结果。
    const itinerary = await app.query('/learners/aya/itinerary', 'office');
    const calendarEntry = itinerary.calendar.find((row: { lesson: string }) => row.lesson === 'cls')!;
    assert.equal(calendarEntry.cross.status, 'finalized');
    assert.equal(calendarEntry.cross.recognizedBps, 5000);
    assert.equal(calendarEntry.cross.reservedUnits, 0);
    assert.equal(itinerary.packs[0].available, 28);
    assert.equal(itinerary.advances[0].unapplied, 0);

    // 封存次账段：调整单与课包段单按入账时间归入本期。
    app.setTime(C + 201);
    const p2Preview = await app.query('/periods/preview?from=' + P2.from + '&to=' + P2.to, 'finance');
    assert.deepEqual(p2Preview.invoices, ['seg-adj1', 'seg-p2']);
    assert.equal(p2Preview.cashBilled, 3000);
    assert.equal(p2Preview.packageUnits, 2);
    assert.equal(p2Preview.cashReceived, 3000);      // 调整单的预收结转
    assert.equal(p2Preview.advanceReturned, 5000);
    await app.command('/periods', { id: 'p2', from: P2.from, to: P2.to, expected: p2Preview },
        { role: 'finance' });

    // 旧账段保存关账当时的认可数值与收付，补录差额没有改写它。
    const p1Book = await app.query('/periods/p1', 'finance');
    assert.deepEqual(p1Book.period.invoices, ['seg-p1']);
    assert.equal(p1Book.crossBook.charges[0].recognizedBps, 2000);
    assert.equal(p1Book.crossBook.charges[0].cash, 4000);
    assert.equal(p1Book.crossBook.charges[0].review[0].reference, 'e2');
    assert.equal(p1Book.crossBook.advances[0].appliedInPeriod, 4000);
    assert.deepEqual(p1Book.payments.map((p: { id: string }) => p.id), ['seg-p1-alloc']);
    assert.equal(p1Book.netCash, 4000);
    const p2Book = await app.query('/periods/p2', 'finance');
    assert.deepEqual(p2Book.crossBook.charges.map((c: { invoice: string }) => c.invoice),
        ['seg-adj1', 'seg-p2']);

    const reconcile = await app.query('/finance/reconcile', 'finance');
    assert.equal(reconcile.ok, true, JSON.stringify(reconcile.problems, null, 2));

    // 班级账单视图把同一学员的多张段单聚合为一行，且无遗留异常标记。
    const classCharges = await app.query('/lessons/cls/charges', 'finance');
    const chargeRow = classCharges.rows.find((row: { booking: string }) => row.booking === 'b-aya')!;
    assert.equal(chargeRow.cross, true);
    assert.deepEqual(chargeRow.invoiceIds, ['seg-p1', 'seg-adj1', 'seg-p2']);
    assert.equal(chargeRow.invoiced, 7000);
    assert.equal(chargeRow.units, 2);
    assert.equal(chargeRow.remaining, 0);
    assert.deepEqual(classCharges.flagged, []);

    // 新写操作同样受请求编号幂等与内容摘要约束。
    const replayBody = { id: 'pre-rep', booking: 'b-aya', amount: 100, at: C + 200, note: '重放' };
    const first = await app.request('/prepayments', replayBody, { role: 'finance', key: 'pre-replay-key', expected: 200 });
    assert.equal(first.replayed, false);
    const again = await app.request('/prepayments', replayBody, { role: 'finance', key: 'pre-replay-key', expected: 200 });
    assert.equal(again.replayed, true);
    const changed = await app.request('/prepayments', { ...replayBody, amount: 200 },
        { role: 'finance', key: 'pre-replay-key', expected: 409 });
    assert.equal(changed.code, 'request_reused');
});

test('课包报名的跨段课按段扣课时，中断终局释放未发生课时并在余额体现', async (t: TestContext) => {
    const app = await fixture(t);
    await configureCross(app);
    app.setTime(C - 300);
    await app.command('/packs', {
        id: 'pk-bo', learner: 'bo', track: 'ski', boughtAt: day, until: C + 5000,
        units: 40, unitPrice: 1000,
    }, { role: 'finance' });
    app.setTime(S - 10);
    await app.enroll('b-bo', 'bo', 'cls', 'pk-bo');
    // 报名即课包承诺：整课 10 课时被预留。
    const heldAtBooking = await app.query('/packs/pk-bo', 'finance');
    assert.deepEqual([heldAtBooking.balance.held, heldAtBooking.balance.consumed, heldAtBooking.balance.available],
        [10, 0, 30]);

    const opened = await openAndCheckin(app, 'b-bo');
    app.setTime(C - 60);
    await app.command('/field/bookings/b-bo/evidence', {
        id: 'e-bo', stage: 0, units: 10000, from: C - 115, to: C - 60, at: C - 60,
        note: '阶段一完整',
    }, { role: 'coach' });

    app.setTime(C + 10);
    const plan = await app.command('/cross/lessons/cls/cut-plan', {
        cuts: [{ id: 'ny', at: C, label: '元旦切点' }],
    }, { role: 'finance' });
    assert.equal(plan.cuts[0].at, C);

    // 段交割默认沿用报名课包：认可 2000bps → 2 课时。
    app.setTime(C + 40);
    const seg = await app.command('/segment-charges', {
        id: 'seg-bo-p1', booking: 'b-bo', from: P1.from, to: P1.to, at: C - 1,
        note: '前账段课包交割',
    }, { role: 'finance' });
    assert.equal(seg.charge.units, 2);
    assert.equal(seg.charge.cash, 0);
    const afterCharge = await app.query('/packs/pk-bo', 'finance');
    assert.deepEqual([afterCharge.balance.held, afterCharge.balance.consumed, afterCharge.balance.available],
        [8, 2, 30]);

    const bv = await app.query('/bookings/b-bo', 'office');
    await app.command('/field/bookings/b-bo/resolve', {
        expected: bv.visit.revision, kind: 'interrupted', reason: '仅完成阶段一即中断',
    }, { role: 'coach' });
    app.setTime(C + 190);
    const closed = await app.command('/field/lessons/cls/cross-close', {
        expected: opened.lesson.rosterRevision,
    }, { role: 'coach' });
    assert.equal(closed.lesson.status, 'closed');

    // 未发生的 8 个预留课时释放：consumed 仍为 2，available 回到 38。
    const afterClose = await app.query('/packs/pk-bo', 'finance');
    assert.deepEqual([afterClose.balance.held, afterClose.balance.consumed, afterClose.balance.available],
        [0, 2, 38]);
    const itinerary = await app.query('/learners/bo/itinerary', 'office');
    const entry = itinerary.calendar.find((row: { lesson: string }) => row.lesson === 'cls')!;
    assert.equal(entry.cross.status, 'finalized');
    assert.equal(entry.cross.reservedUnits, 0);

    app.setTime(C + 201);
    const preview = await app.query('/periods/preview?from=' + P1.from + '&to=' + P1.to, 'finance');
    assert.equal(preview.packageUnits, 2);
    await app.command('/periods', { id: 'p1-bo', from: P1.from, to: P1.to, expected: preview },
        { role: 'finance' });
    const explain = await app.query('/invoices/seg-bo-p1/explain', 'finance');
    assert.deepEqual(explain.issues, []);
    assert.equal(explain.teaching.evidence[0].id, 'e-bo');
    const reconcile = await app.query('/finance/reconcile', 'finance');
    assert.equal(reconcile.ok, true, JSON.stringify(reconcile.problems));

    // 服务重开后跨段状态、课包余额与冻结账段仍从 SQLite 快照完整恢复。
    await app.restart();
    const packRestart = await app.query('/packs/pk-bo', 'finance');
    assert.deepEqual([packRestart.balance.held, packRestart.balance.consumed, packRestart.balance.available],
        [0, 2, 38]);
    const p1Restart = await app.query('/periods/p1-bo', 'finance');
    assert.equal(p1Restart.crossBook.charges[0].invoice, 'seg-bo-p1');
    const ledgerRestart = await app.query('/cross/lessons/cls/ledger', 'finance');
    const boLedger = ledgerRestart.bookings.find((row: { booking: string }) => row.booking === 'b-bo')!;
    assert.equal(boLedger.crossState.status, 'finalized');
    assert.equal(boLedger.totals.billedUnits, 2);
});

test('凭证粒度不足时台账指出待核对片段且不平均摊分，细化证据后才认可', async (t: TestContext) => {
    const app = await fixture(t);
    await configureCross(app);
    await enrollCash(app, 'b-co', 'co');
    const openedCo = await openAndCheckin(app, 'b-co');

    // 只有一张跨切点的粗区间凭证（阶段二 50%，权重 5000 → 2500bps）。
    app.setTime(C + 30);
    await app.command('/field/bookings/b-co/evidence', {
        id: 'x1', stage: 1, units: 5000, from: C - 30, to: C + 30, at: C + 30,
        note: '跨零点的整段练习，未分段',
    }, { role: 'coach' });
    app.setTime(C + 40);
    await app.command('/cross/lessons/cls/cut-plan', { cuts: [{ at: C }] }, { role: 'finance' });

    const ledgerBefore = await app.query('/cross/bookings/b-co/ledger', 'finance');
    assert.equal(ledgerBefore.charges.length, 0);
    assert.equal(ledgerBefore.totals.billedCash, 0);
    const preSlice = ledgerBefore.slices.find((s: { to: number }) => s.to === C)!;
    assert.equal(preSlice.recognizedBps, 0);
    assert.equal(preSlice.review.length, 1);
    assert.equal(preSlice.review[0].reference, 'x1');
    assert.equal(preSlice.review[0].bps, 2500);
    assert.equal(preSlice.review[0].needed, 'split_interval');

    // 教练补两张按切点切开的细化凭证。
    app.setTime(C + 50);
    await app.command('/field/bookings/b-co/evidence', {
        id: 'x2', stage: 1, units: 2500, from: C - 30, to: C, at: C + 50, refines: 'x1',
        note: '切点前 25%',
    }, { role: 'coach' });
    app.setTime(C + 51);
    await app.command('/field/bookings/b-co/evidence', {
        id: 'x3', stage: 1, units: 2500, from: C, to: C + 30, at: C + 51, refines: 'x1',
        note: '切点后 25%',
    }, { role: 'coach' });

    const ledgerAfter = await app.query('/cross/bookings/b-co/ledger', 'finance');
    const slicePre = ledgerAfter.slices.find((s: { to: number }) => s.to === C)!;
    assert.equal(slicePre.review.length, 0);
    assert.equal(slicePre.recognizedBps, 1250);   // 2500 units * 5000 weight / 10000
    assert.equal(ledgerAfter.review.length, 0);

    app.setTime(C + 60);
    const charge = await app.command('/segment-charges', {
        id: 'seg-co-p1', booking: 'b-co', from: P1.from, to: P1.to, at: C - 1, evidence: ['x2'],
    }, { role: 'finance' });
    assert.equal(charge.charge.recognized, 1250);
    assert.equal(charge.charge.cash, 2500);        // 按证据权重，不是整课半价 10000

    const duplicate = await app.request('/segment-charges', {
        id: 'seg-co-dup', booking: 'b-co', from: P1.from, to: P1.to, at: C - 1,
    }, { role: 'finance', expected: 409 });
    assert.equal(duplicate.code, 'segment_exists');

    // 已进入跨段流程的课不能走普通整课结课，防止重复出一张整课账单。
    app.setTime(E);
    const legacyOnCross = await app.request('/field/lessons/cls/close', {
        expected: openedCo.lesson.rosterRevision,
    }, { role: 'coach', expected: 409 });
    assert.equal(legacyOnCross.code, 'cross_close_required');
});

test('跨段课中未办段交割的学员终局时按出勤结论补常规账单，对账仍一致', async (t: TestContext) => {
    const app = await fixture(t);
    await configureCross(app);
    // 可可报名后始终未签到、无任何授课证据。
    app.setTime(S - 10);
    await app.command('/bookings', { id: 'b-co', lesson: 'cls', learner: 'co' });
    await app.command('/bookings/b-co/confirm', { expected: 1 });
    app.setTime(S);
    const opened = await app.openClass('cls');
    app.setTime(C + 40);
    await app.command('/cross/lessons/cls/cut-plan', { cuts: [{ at: C }] }, { role: 'finance' });
    app.setTime(E);
    await app.command('/field/bookings/b-co/resolve', {
        expected: 1, kind: 'absent', reason: '未到场',
    }, { role: 'coach' });
    app.setTime(E + 1);
    const closed = await app.command('/field/lessons/cls/cross-close', {
        expected: opened.lesson.rosterRevision,
    }, { role: 'coach' });
    assert.equal(closed.lesson.status, 'closed');
    assert.equal(closed.finalizations[0].invoice, 'b-co');
    const bill = await app.query('/invoices/b-co', 'finance');
    assert.equal(bill.invoice.reason, 'absent');
    assert.equal(bill.invoice.cash, 8000);          // noShowBps 4000 * 20000
    assert.equal(bill.remaining, 8000);
    const reconcile = await app.query('/finance/reconcile', 'finance');
    assert.equal(reconcile.ok, true, JSON.stringify(reconcile.problems));
    const charges = await app.query('/lessons/cls/charges', 'finance');
    assert.equal(charges.invoiced, 8000);
    assert.deepEqual(charges.flagged, []);
});

test('普通当天课程仍走整课一次账单，跨段台账对普通课给出零跨段视图', async (t: TestContext) => {
    const app = await fixture(t);
    await app.defaults();
    await app.command('/lessons', slot);
    await app.enroll('normal', 'a');
    app.setTime(classStart);
    const opened = await app.openClass();
    await app.command('/field/bookings/normal/checkin', { expected: 1 }, { role: 'coach' });
    app.setTime(classStart + 5);
    await app.stage('normal', 2, 0, 10000);
    await app.resolve('normal', 3, 'interrupted');
    app.setTime(classEnd);
    // 普通课调用跨段终局入口会被拒绝并引导回普通结课。
    const crossOnNormal = await app.request('/field/lessons/one/cross-close', {
        expected: opened.lesson.rosterRevision,
    }, { role: 'coach', expected: 409 });
    assert.equal(crossOnNormal.code, 'not_cross_lesson');
    const result = await app.command('/field/lessons/one/close', {
        expected: opened.lesson.rosterRevision,
    }, { role: 'coach' });
    assert.equal(result.invoices[0].id, 'normal');
    assert.equal(result.invoices[0].recognized, 2500);
    assert.equal(result.invoices[0].cash, 5000);

    const ledger = await app.query('/cross/lessons/one/ledger', 'office');
    assert.equal(ledger.bookings.length, 1);
    assert.equal(ledger.bookings[0].cross, false);
    assert.equal(ledger.totals.billedCash, 0);
    const advances = await app.query('/prepayments', 'finance');
    assert.deepEqual(advances, []);
    const reconcile = await app.query('/finance/reconcile', 'finance');
    assert.equal(reconcile.ok, true, JSON.stringify(reconcile.problems));
});
