import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { desk } from './server.js';
import type { Role } from '../model.js';

// 跨元旦晚场：北京时区 2027-01-01 00:00（UTC 2026-12-31 16:00）为会计切点。
const C = Math.floor(Date.parse('2026-12-31T16:00:00Z') / 60000);
const S = C - 120;
const E = C + 180;
const P1 = { from: C - 1440, to: C };
const P2 = { from: C, to: C + 200 };

const home = await mkdtemp(join(tmpdir(), 'winter-cross-demo-'));
let now = C - 5000;
const server = desk(join(home, 'desk.sqlite3'), { now: () => now });
try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = 'http://127.0.0.1:' + address.port;
    let key = 0;
    const use = async (path: string, body?: unknown, role: Role = 'office') => {
        const response = await fetch(base + path, {
            method: body === undefined ? 'GET' : 'POST',
            headers: {
                'x-desk-actor': role === 'coach' ? 'lin' : role,
                'x-desk-role': role,
                'content-type': 'application/json',
                'idempotency-key': 'cross-demo-' + ++key,
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const result = await response.json();
        assert.equal(response.status, 200, JSON.stringify(result));
        return result.result;
    };

    await use('/venues', { id: 'nye-venue', name: '跨年雪场', limit: 20 });
    await use('/coaches', {
        id: 'lin', highest: 'independent', endorsements: ['ski'],
        availability: [{ from: C - 20000, to: C + 5000 }],
    });
    await use('/products', {
        id: 'nye', track: 'ski', minimumAge: 9, minimumLevel: 'first',
        stageLabels: ['热身', '转弯', '复盘'], stageWeights: [2000, 5000, 3000],
        seatMaximum: 12, perCoach: 6, cashPrice: 20000, packUnits: 10,
        lateMinutes: 30, lateBps: 2000, noShowBps: 4000, holdMinutes: 20, expected: 0,
    });
    await use('/learners', { id: 'aya', name: '阿雅', birth: '1990-01-01' });
    await use('/lessons', { id: 'nye-class', product: 'nye', venue: 'nye-venue', start: S, end: E, coaches: ['lin'], seatCount: 4 });
    now = C - 2000;
    await use('/packs', {
        id: 'pk-aya', learner: 'aya', track: 'ski', boughtAt: C - 2000, until: C + 5000,
        units: 30, unitPrice: 2000,
    }, 'finance');

    now = S - 10;
    await use('/bookings', { id: 'b-aya', lesson: 'nye-class', learner: 'aya' });
    await use('/bookings/b-aya/confirm', { expected: 1 });

    now = S;
    const roster = await use('/lessons/nye-class/roster');
    const opened = await use('/field/lessons/nye-class/open', { expected: roster.revision }, 'coach');
    now = S + 2;
    await use('/field/bookings/b-aya/checkin', { expected: 1 }, 'coach');

    // 晚班开始登记部分学费：预收 120 元，尚未确认任何收入。
    now = C - 100;
    await use('/prepayments', { id: 'pre-aya', booking: 'b-aya', amount: 12000, at: C - 100, note: '跨年晚场部分学费' }, 'finance');

    // 切点前完整阶段一；另有一张跨过切点的粗区间凭证（粒度不足，挂核对）。
    now = C - 60;
    await use('/field/bookings/b-aya/evidence', {
        id: 'e1', stage: 0, units: 10000, from: C - 115, to: C - 60, at: C - 60, note: '阶段一完整',
    }, 'coach');
    now = C + 80;
    await use('/field/bookings/b-aya/evidence', {
        id: 'e2', stage: 1, units: 6000, from: C - 40, to: C + 80, at: C + 80, note: '跨零点转弯练习',
    }, 'coach');

    // 首次关账：声明切点，只对证据充分的前账段交割 2000bps（40 元），预收结转 40 元。
    now = C + 90;
    await use('/cross/lessons/nye-class/cut-plan', { cuts: [{ id: 'ny', at: C, label: '元旦切点' }] }, 'finance');
    const segP1 = await use('/segment-charges', {
        id: 'seg-p1', booking: 'b-aya', from: P1.from, to: P1.to, at: C - 1,
        prepayment: 'pre-aya', note: '2026 账段交割',
    }, 'finance');
    const p1Preview = await use('/periods/preview?from=' + P1.from + '&to=' + P1.to, undefined, 'finance');
    const p1 = await use('/periods', { id: 'p1', from: P1.from, to: P1.to, expected: p1Preview }, 'finance');
    console.log('第一段交割:', JSON.stringify({
        recognizedBps: segP1.charge.recognized, cash: segP1.charge.cash,
        review: segP1.account.review.map((r: { reference: string; bps: number }) => ({ ref: r.reference, bps: r.bps })),
        period: p1.id,
    }));

    // 关账后补录证明前段授课的细化凭据；差额 1500bps 以调整单入新账段。
    now = C + 95;
    await use('/field/bookings/b-aya/evidence', {
        id: 'e4', stage: 1, units: 3000, from: C, to: C + 80, at: C + 85, refines: 'e2', note: '切点后部分',
    }, 'coach');
    now = C + 120;
    await use('/field/bookings/b-aya/evidence', {
        id: 'e3', stage: 1, units: 3000, from: C - 40, to: C, at: C + 120, refines: 'e2', note: '补录切点前部分',
    }, 'coach');
    now = C + 121;
    const adj = await use('/segment-charges', {
        id: 'seg-adj1', booking: 'b-aya', from: P1.from, to: P1.to, at: C + 121,
        kind: 'adjustment', adjusts: 'seg-p1', basisPeriod: 'p1', evidence: ['e3'], prepayment: 'pre-aya',
    }, 'finance');

    // 后续允许部分改用课包承担：1500bps → 2 课时。
    now = C + 176;
    const segP2 = await use('/segment-charges', {
        id: 'seg-p2', booking: 'b-aya', from: P2.from, to: P2.to, at: C + 175, evidence: ['e4'], pack: 'pk-aya',
    }, 'finance');

    const ledger = await use('/cross/lessons/nye-class/ledger', undefined, 'finance');
    const bLedger = ledger.bookings[0];
    console.log('跨段台账合计:', JSON.stringify(bLedger.totals, null, 2));

    const bookingView = await use('/bookings/b-aya');
    await use('/field/bookings/b-aya/resolve', {
        expected: bookingView.visit.revision, kind: 'interrupted', reason: '天气变化，复盘阶段未进行',
    }, 'coach');
    now = C + 190;
    const closed = await use('/field/lessons/nye-class/cross-close', { expected: opened.lesson.rosterRevision }, 'coach');

    // 退回未履约预收 50 元。
    now = C + 195;
    await use('/prepayments/pre-aya/refunds', { id: 'rf-aya', amount: 5000, at: C + 195, reason: '未上完，退回未履约预收' }, 'finance');

    now = C + 201;
    const p2Preview = await use('/periods/preview?from=' + P2.from + '&to=' + P2.to, undefined, 'finance');
    await use('/periods', { id: 'p2', from: P2.from, to: P2.to, expected: p2Preview }, 'finance');

    const p1Book = await use('/periods/p1', undefined, 'finance');
    const pack = await use('/packs/pk-aya', undefined, 'finance');
    const prepayment = await use('/prepayments/pre-aya', undefined, 'finance');
    const reconcile = await use('/finance/reconcile', undefined, 'finance');

    assert.equal(closed.lesson.status, 'closed');
    assert.equal(p1Book.crossBook.charges[0].recognizedBps, 2000);
    assert.equal(p1Book.crossBook.charges[0].cash, 4000);
    assert.equal(pack.balance.available, 28);
    assert.deepEqual([prepayment.balance.applied, prepayment.balance.refunded, prepayment.balance.unapplied], [7000, 5000, 0]);
    assert.equal(reconcile.ok, true, JSON.stringify(reconcile.problems));

    console.log('旧账段 p1 冻结值:', JSON.stringify({
        charges: p1Book.crossBook.charges.map((c: { invoice: string; recognizedBps: number; cash: number }) =>
            ({ invoice: c.invoice, recognizedBps: c.recognizedBps, cash: c.cash })),
        netCash: p1Book.netCash,
    }));
    console.log('课包余额:', JSON.stringify(pack.balance));
    console.log('预收凭据:', JSON.stringify(prepayment.balance));
    console.log('对账:', JSON.stringify({ ok: reconcile.ok, problems: reconcile.problems }));
    console.log('跨元旦晚场演示完成：预收、证据归属、两段交割、补录差额、课包混合结算与退款释放全部对账一致。');
} finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
    await rm(home, { recursive: true, force: true });
}
