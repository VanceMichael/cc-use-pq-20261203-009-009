import {
    addAmounts, find, type Booking, type DeliveryEvidence, type Invoice,
    type Minute, type ReviewItem, type State,
} from '../model.js';

/**
 * 跨账段授课的证据归属计算。
 *
 * 核心纪律：
 * - 只有“区间凭证”能把授课事实映射到账段窗口；
 * - 一张区间凭证完整落在某窗口内，其全部权重才计入该窗口；
 * - 区间跨过切点却没有分段完成量时，整笔贡献进入 review（待核对），
 *   绝不按时间或金额平均拆分；
 * - 被细化凭证（refines）替代的粗粒度凭证不再参与定量汇总，
 *   其历史快照仍保存在已签发的段账单上。
 */

export interface AttributedPiece {
    evidence: string;
    stage: number;
    weight: number;
    units: number;
    raw: number;
    bps: number;
    from: Minute;
    to: Minute;
}

export interface WindowAccount {
    from: Minute;
    to: Minute;
    used: AttributedPiece[];
    review: ReviewItem[];
    raw: number;
    recognizedBps: number;
    reviewBps: number;
    sufficient: boolean;
}

export function evidenceRaw(e: Pick<DeliveryEvidence, 'units' | 'weight'>) {
    return e.units * e.weight;
}

export function bpsFromRaw(raw: number) {
    return Math.floor(raw / 10000);
}

export function overlapsWindow(from: Minute, to: Minute, w: { from: Minute; to: Minute }) {
    return from < w.to && w.from < to;
}

/** 存在细化子凭证的粗凭证视为已被更细证据替代。 */
export function refinedParentIds(state: State, booking: string): Set<string> {
    const parents = new Set<string>();
    for (const e of Object.values(state.deliveryEvidence)) {
        if (e.booking === booking && e.refines) {
            parents.add(e.refines);
        }
    }
    return parents;
}

export function evidenceForBooking(state: State, booking: string): DeliveryEvidence[] {
    const refined = refinedParentIds(state, booking);
    return Object.values(state.deliveryEvidence)
        .filter(e => e.booking === booking && !refined.has(e.id))
        .sort((a, b) => a.from - b.from || a.at - b.at || a.id.localeCompare(b.id));
}

function reviewItem(e: DeliveryEvidence, window: { from: Minute; to: Minute }, cutoff?: Minute): ReviewItem {
    const raw = evidenceRaw(e);
    return {
        code: 'crossing_interval_unsplit',
        reference: e.id,
        stage: e.stage,
        from: e.from,
        to: e.to,
        raw,
        bps: bpsFromRaw(raw),
        cutoff,
        message: `凭证 ${e.id} 的实际区间 [${e.from},${e.to}) 跨过账段切点`
            + (cutoff !== undefined ? ` ${cutoff}` : `（窗口 [${window.from},${window.to}) 边界）`)
            + '，但未登记切点两侧各自的完成量，不能按时间或现金平均拆分',
        needed: 'split_interval',
    };
}

/**
 * 计算某学员在指定账段窗口内、由区间凭证可明确认可的权重。
 * onlyIds 用于调整单只采用新补录的特定凭证。
 */
export function accountWindow(
    state: State,
    booking: Booking,
    from: Minute,
    to: Minute,
    onlyIds?: string[],
    cutoffs: Minute[] = [],
    excludeIds?: Set<string>,
): WindowAccount {
    if (to <= from) {
        throw new Error('window');
    }
    const only = onlyIds ? new Set(onlyIds) : undefined;
    const used: AttributedPiece[] = [];
    const review: ReviewItem[] = [];
    let raw = 0;
    let reviewRaw = 0;
    for (const e of Object.values(state.deliveryEvidence)) {
        if (e.booking !== booking.id) {
            continue;
        }
        if (excludeIds?.has(e.id)) {
            continue;
        }
        if (only && !only.has(e.id)) {
            continue;
        }
        if (only === undefined && refinedParentIds(state, booking.id).has(e.id)) {
            continue;
        }
        const contained = e.from >= from && e.to <= to;
        if (contained) {
            const pieceRaw = evidenceRaw(e);
            raw += pieceRaw;
            used.push({
                evidence: e.id, stage: e.stage, weight: e.weight, units: e.units,
                raw: pieceRaw, bps: bpsFromRaw(pieceRaw), from: e.from, to: e.to,
            });
        } else if (overlapsWindow(e.from, e.to, { from, to })) {
            const cutoff = cutoffs.find(c => e.from < c && c < e.to);
            review.push(reviewItem(e, { from, to }, cutoff));
            reviewRaw += evidenceRaw(e);
        }
    }
    const recognizedBps = Math.min(10000, bpsFromRaw(raw));
    const reviewBps = bpsFromRaw(reviewRaw);
    return {
        from, to, used, review, raw, recognizedBps, reviewBps,
        sufficient: review.length === 0,
    };
}

/** 供出勤结论校验使用的累计交付权重（含阶段点记录与有效区间凭证）。 */
export function deliveredBps(state: State, booking: Booking): number {
    const lesson = find(state.lessons, booking.lesson, 'lesson');
    const field = state.field[booking.id];
    let raw = 0;
    if (field) {
        for (const mark of field.marks) {
            raw += mark.units * (lesson.product.stageWeights[mark.stage] ?? 0);
        }
    }
    for (const e of evidenceForBooking(state, booking.id)) {
        raw += evidenceRaw(e);
    }
    return Math.min(10000, bpsFromRaw(raw));
}

export interface ChargeView {
    id: string;
    kind: 'segment' | 'adjustment';
    seq: number;
    window: { from: Minute; to: Minute };
    accountingAt: Minute;
    status: 'issued' | 'frozen';
    period?: string;
    adjusts?: string;
    basisPeriod?: string;
    recognizedBps: number;
    reviewBps: number;
    review: ReviewItem[];
    evidence: string[];
    cash: number;
    units: number;
    amount: number;
    pack?: string;
    prepayment?: string;
    payments: { id: string; amount: number; at: Minute; source?: 'cash' | 'prepayment'; prepayment?: string; returned: number }[];
    credits: { id: string; payment: string; amount: number; at: Minute; reason: string }[];
    paid: number;
    returned: number;
    remaining: number;
}

export interface PrepaymentView {
    id: string;
    amount: number;
    at: Minute;
    note?: string;
    applied: number;
    refunded: number;
    unapplied: number;
    allocations: { payment: string; invoice: string; amount: number; at: Minute }[];
    refunds: { id: string; amount: number; at: Minute; reason: string }[];
}

export interface BookingLedger {
    booking: string;
    learner: string;
    lesson: string;
    cross: boolean;
    quote: {
        method: 'cash' | 'pack';
        cashPrice: number;
        packUnits: number;
        pack?: string;
        productVersion: number;
    };
    cuts: { id: string; at: Minute; label?: string }[];
    slices: WindowAccount[];
    charges: ChargeView[];
    prepayments: PrepaymentView[];
    crossState?: State['crossBookings'][string];
    totals: {
        recognizedBps: number;
        billedCash: number;
        billedUnits: number;
        prepaymentReceived: number;
        prepaymentApplied: number;
        prepaymentRefunded: number;
        unappliedPrepayment: number;
        externalPaid: number;
        creditsReturned: number;
        refundableCash: number;
        releasableUnits: number;
    };
    review: ReviewItem[];
    issues: string[];
}

function chargeView(state: State, invoice: Invoice): ChargeView {
    const meta = invoice.cross!;
    const payments = Object.values(state.payments).filter(p => p.invoice === invoice.id);
    const credits = Object.values(state.credits).filter(c => c.invoice === invoice.id);
    const returnedByPayment = new Map<string, number>();
    for (const c of credits) {
        returnedByPayment.set(c.payment, (returnedByPayment.get(c.payment) ?? 0) + c.amount);
    }
    const paid = addAmounts(payments, p => p.amount);
    const returned = addAmounts(credits, c => c.amount);
    return {
        id: invoice.id,
        kind: meta.kind,
        seq: meta.seq,
        window: { from: meta.windowFrom, to: meta.windowTo },
        accountingAt: meta.accountingAt,
        status: meta.period ? 'frozen' : 'issued',
        period: meta.period,
        adjusts: meta.adjusts,
        basisPeriod: meta.basisPeriod,
        recognizedBps: invoice.recognized,
        reviewBps: meta.reviewBps,
        review: meta.review,
        evidence: [...meta.evidence],
        cash: invoice.cash,
        units: invoice.units,
        amount: invoice.amount,
        pack: meta.pack,
        prepayment: meta.prepayment,
        payments: payments.map(p => ({
            id: p.id, amount: p.amount, at: p.at, source: p.source, prepayment: p.prepayment,
            returned: returnedByPayment.get(p.id) ?? 0,
        })),
        credits: credits.map(c => ({ id: c.id, payment: c.payment, amount: c.amount, at: c.at, reason: c.reason })),
        paid,
        returned,
        remaining: invoice.cash - invoice.refunded - (paid - returned),
    };
}

function prepaymentView(state: State, id: string): PrepaymentView {
    const p = find(state.prepayments, id, 'prepayment');
    const allocations = Object.values(state.payments)
        .filter(pay => pay.prepayment === id && pay.source === 'prepayment')
        .map(pay => ({ payment: pay.id, invoice: pay.invoice, amount: pay.amount, at: pay.at }));
    const refunds = Object.values(state.prepaymentRefunds)
        .filter(r => r.prepayment === id)
        .map(r => ({ id: r.id, amount: r.amount, at: r.at, reason: r.reason }));
    return {
        id: p.id, amount: p.amount, at: p.at, note: p.note,
        applied: p.applied, refunded: p.refunded,
        unapplied: p.amount - p.applied - p.refunded,
        allocations, refunds,
    };
}

/** 学员×课程的完整凭据对应账：各段应收、实收、预收、可退与待核对。 */
export function bookingLedger(state: State, bookingId: string): BookingLedger {
    const booking = find(state.bookings, bookingId, 'booking');
    const lesson = find(state.lessons, booking.lesson, 'lesson');
    const plan = state.cutPlans[lesson.id];
    const cuts = plan ? [...plan.cuts].sort((a, b) => a.at - b.at) : [];
    const cutMinutes = cuts.map(c => c.at);

    const boundaries = [lesson.start, ...cuts.map(c => c.at).filter(at => at > lesson.start && at < lesson.end), lesson.end]
        .sort((a, b) => a - b);
    const uniqueBounds = boundaries.filter((v, i) => i === 0 || v !== boundaries[i - 1]);
    const slices: WindowAccount[] = [];
    for (let i = 0; i < uniqueBounds.length - 1; i += 1) {
        slices.push(accountWindow(state, booking, uniqueBounds[i]!, uniqueBounds[i + 1]!, undefined, cutMinutes));
    }
    if (!slices.length) {
        slices.push(accountWindow(state, booking, lesson.start, lesson.end, undefined, cutMinutes));
    }

    const charges = Object.values(state.invoices)
        .filter(inv => inv.booking === booking.id && inv.cross)
        .sort((a, b) => a.cross!.seq - b.cross!.seq || a.createdAt - b.createdAt || a.id.localeCompare(b.id))
        .map(inv => chargeView(state, inv));
    const prepayments = Object.values(state.prepayments)
        .filter(p => p.booking === booking.id)
        .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
        .map(p => prepaymentView(state, p.id));
    const crossState = state.crossBookings[booking.id];

    const review = slices.flatMap(s => s.review);
    const issues: string[] = [];
    if (review.length) {
        issues.push('evidence_granularity');
    }
    for (const c of charges) {
        if (c.review.length && c.status === 'issued') {
            issues.push('charge_review_open:' + c.id);
        }
    }
    const unapplied = addAmounts(prepayments, p => p.unapplied);
    const externalPaid = addAmounts(charges, c => c.payments
        .filter(p => p.source !== 'prepayment')
        .reduce((sum, p) => sum + p.amount, 0));
    const creditsReturned = addAmounts(charges, c => c.returned);
    const recognizedBps = addAmounts(charges, c => c.recognizedBps);
    const billedCash = addAmounts(charges, c => c.cash);
    const billedUnits = addAmounts(charges, c => c.units);
    const prepaymentReceived = addAmounts(prepayments, p => p.amount);
    const prepaymentApplied = addAmounts(prepayments, p => p.applied);
    const prepaymentRefunded = addAmounts(prepayments, p => p.refunded);

    return {
        booking: booking.id,
        learner: booking.learner,
        lesson: lesson.id,
        cross: Boolean(plan || crossState || charges.length || prepayments.length
            || Object.values(state.deliveryEvidence).some(e => e.booking === booking.id)),
        quote: {
            method: booking.quote.method,
            cashPrice: booking.quote.cashPrice,
            packUnits: lesson.product.packUnits,
            pack: booking.quote.pack,
            productVersion: booking.quote.productVersion,
        },
        cuts: cuts.map(c => ({ ...c })),
        slices,
        charges,
        prepayments,
        crossState,
        totals: {
            recognizedBps,
            billedCash,
            billedUnits,
            prepaymentReceived,
            prepaymentApplied,
            prepaymentRefunded,
            unappliedPrepayment: unapplied,
            externalPaid,
            creditsReturned,
            // 未核销预收就是尚未匹配任何段账单的现金，可按凭据退回。
            refundableCash: Math.max(0, unapplied),
            // 课包报名时预留、终局仍未扣减的课时可释放。
            releasableUnits: crossState?.status === 'finalized' ? 0 : (crossState?.reservedUnits ?? 0),
        },
        review,
        issues: [...new Set(issues)],
    };
}

export interface LessonLedger {
    lesson: string;
    status: State['lessons'][string]['status'];
    start: Minute;
    end: Minute;
    cuts: CutPlanLike;
    bookings: BookingLedger[];
    totals: {
        recognizedBps: number;
        billedCash: number;
        billedUnits: number;
        prepaymentReceived: number;
        prepaymentApplied: number;
        prepaymentRefunded: number;
        refundableCash: number;
        releasableUnits: number;
        reviewBps: number;
    };
    reviewCount: number;
}

type CutPlanLike = { lesson: string; cuts: { id: string; at: Minute; label?: string }[] } | null;

export function lessonLedger(state: State, lessonId: string): LessonLedger {
    const lesson = find(state.lessons, lessonId, 'lesson');
    const plan = state.cutPlans[lessonId] ?? null;
    const bookingIds = new Set([
        ...Object.values(state.bookings).filter(b => b.lesson === lessonId).map(b => b.id),
        ...Object.values(state.prepayments).filter(p => p.lesson === lessonId).map(p => p.booking),
        ...Object.values(state.invoices).filter(i => i.lesson === lessonId && i.cross).map(i => i.booking),
        ...Object.values(state.deliveryEvidence).filter(e => {
            const b = state.bookings[e.booking];
            return b?.lesson === lessonId;
        }).map(e => e.booking),
    ]);
    const bookings = [...bookingIds]
        .map(id => bookingLedger(state, id))
        .sort((a, b) => a.booking.localeCompare(b.booking));
    const sum = (key: keyof BookingLedger['totals']) =>
        bookings.reduce((total, row) => total + row.totals[key], 0);
    return {
        lesson: lesson.id,
        status: lesson.status,
        start: lesson.start,
        end: lesson.end,
        cuts: plan ? { lesson: plan.lesson, cuts: [...plan.cuts].sort((a, b) => a.at - b.at) } : null,
        bookings,
        totals: {
            recognizedBps: sum('recognizedBps'),
            billedCash: sum('billedCash'),
            billedUnits: sum('billedUnits'),
            prepaymentReceived: sum('prepaymentReceived'),
            prepaymentApplied: sum('prepaymentApplied'),
            prepaymentRefunded: sum('prepaymentRefunded'),
            refundableCash: sum('refundableCash'),
            releasableUnits: sum('releasableUnits'),
            reviewBps: addAmounts(bookings.flatMap(b => b.slices), s => s.reviewBps),
        },
        reviewCount: bookings.reduce((n, b) => n + b.review.length, 0),
    };
}
