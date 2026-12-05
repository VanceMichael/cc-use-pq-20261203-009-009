import {
    addAmounts, conflict, expectRevision, find, insert, interval, participants, refuse,
    type Actor, type CutPoint, type CutPlan, type Invoice, type Minute, type Payment, type State,
} from '../model.js';
import { rounded } from '../model.js';
import { accountingWritable } from '../finance/billing.js';
import { packBalance } from '../sales/entitlements.js';
import { accountWindow, bookingLedger, deliveredBps } from './attribution.js';
import { checkOutcome, closeParticipant } from '../field/delivery.js';

export interface CutInput {
    id?: string;
    at: Minute;
    label?: string;
}

/** 声明一节课跨过的会计切点；切点必须落在课次区间内且互不相同。 */
export function declareCutPlan(state: State, lessonId: string, cuts: CutInput[],
    actor: Actor, now: Minute): CutPlan {
    const lesson = find(state.lessons, lessonId, 'lesson');
    if (lesson.status === 'cancelled') {
        conflict('lesson_cancelled', '已取消的班次不能声明跨账段');
    }
    if (Object.hasOwn(state.cutPlans, lessonId)) {
        conflict('cut_plan_exists', '该课次已声明跨账段切点');
    }
    if (!Array.isArray(cuts) || cuts.length < 1 || cuts.length > 8) {
        refuse('cut_count', '至少声明一个、最多八个切点');
    }
    const points: CutPoint[] = cuts.map((cut, index) => {
        const at = cut.at;
        if (!Number.isSafeInteger(at) || at <= 0) {
            refuse('cut_time', '切点须为有效的分钟整数');
        }
        if (!(lesson.start < at && at < lesson.end)) {
            refuse('cut_outside_lesson', `切点 ${at} 必须落在课次时段 (${lesson.start},${lesson.end}) 内`);
        }
        return { id: cut.id ?? `cut-${index + 1}`, at, label: cut.label };
    });
    const ordered = points.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
    for (let i = 1; i < ordered.length; i += 1) {
        if (ordered[i]!.at === ordered[i - 1]!.at) {
            refuse('cut_duplicate', '切点时间不能重复');
        }
    }
    if (ordered.some(p => p.id === undefined)) {
        refuse('cut_id', '切点编号无效');
    }
    const plan: CutPlan = { lesson: lessonId, cuts: ordered, declaredAt: now, by: actor.id };
    state.cutPlans[lessonId] = plan;
    // 为所有已确认学员建立跨段状态；课包报名者保留整课预留，随后按段扣减。
    for (const entry of participants(state, lessonId, now).filter(row => row.status === 'enrolled')) {
        if (state.crossBookings[entry.id]) {
            continue;
        }
        state.crossBookings[entry.id] = {
            booking: entry.id, lesson: lessonId, learner: entry.learner,
            pack: entry.quote.method === 'pack' ? entry.quote.pack : undefined,
            reservedUnits: entry.quote.method === 'pack' ? entry.quote.packUnits : 0,
            chargedUnits: 0, recognizedBps: 0, status: 'segmenting', declaredAt: now,
        };
    }
    return plan;
}

export interface SegmentChargeInput {
    id: string;
    booking: string;
    from: Minute;
    to: Minute;
    at: Minute;
    note?: string;
    pack?: string;
    prepayment?: string;
    evidence?: string[];
    kind?: 'segment' | 'adjustment';
    adjusts?: string;
    basisPeriod?: string;
}

function ensureCrossState(state: State, bookingId: string, now: Minute) {
    const existing = state.crossBookings[bookingId];
    if (existing) {
        return existing;
    }
    const booking = find(state.bookings, bookingId, 'booking');
    const created = {
        booking: booking.id, lesson: booking.lesson, learner: booking.learner,
        pack: booking.quote.method === 'pack' ? booking.quote.pack : undefined,
        reservedUnits: booking.quote.method === 'pack' ? booking.quote.packUnits : 0,
        chargedUnits: 0, recognizedBps: 0, status: 'segmenting' as const, declaredAt: now,
    };
    state.crossBookings[bookingId] = created;
    return created;
}

/**
 * 阶段交割：按现场区间凭证与冻结课程费用，计算该账段可认可的应收。
 * 现金/课包结算与预收结转在同一事务内落为凭据；粒度不足的片段只挂 review。
 */
export function issueSegmentCharge(state: State, data: SegmentChargeInput,
    actor: Actor, now: Minute): { charge: Invoice; account: ReturnType<typeof accountWindow>; allocation?: Payment } {
    const kind = data.kind ?? 'segment';
    const window = interval(data.from, data.to);
    if (data.at > now) {
        refuse('charge_time', '交割入账时间不能晚于办理时间');
    }
    accountingWritable(state, data.at);
    const booking = find(state.bookings, data.booking, 'booking');
    const lesson = find(state.lessons, booking.lesson, 'lesson');
    if (booking.status !== 'enrolled') {
        conflict('booking_not_enrolled', '只有已确认学位的学员可以办理段交割');
    }
    if (Object.hasOwn(state.invoices, data.id)) {
        conflict('identifier_used', '段账单编号已经使用 ' + data.id);
    }
    const plan = state.cutPlans[lesson.id];
    const cuts = plan ? plan.cuts.map(c => c.at) : [];

    if (kind === 'segment') {
        const duplicate = Object.values(state.invoices).some(inv => inv.cross?.kind === 'segment'
            && inv.booking === booking.id && inv.cross.windowFrom === window.from
            && inv.cross.windowTo === window.to);
        if (duplicate) {
            conflict('segment_exists', '该学员在同一账段窗口已有交割单，差额请用调整单入账');
        }
    } else if (data.adjusts) {
        const original = state.invoices[data.adjusts];
        if (!original || original.booking !== booking.id || !original.cross) {
            refuse('adjust_target', '调整单须指向本学员已有的段账单');
        }
    }
    if (data.basisPeriod !== undefined) {
        find(state.periods, data.basisPeriod, 'period');
    }
    if (data.evidence !== undefined) {
        for (const eid of data.evidence) {
            const evidence = state.deliveryEvidence[eid];
            if (!evidence || evidence.booking !== booking.id) {
                refuse('evidence_missing', '交割凭证不存在或不属于该学员：' + eid);
            }
        }
        // 同一张凭证不得在多张账单中重复认可。
        for (const inv of Object.values(state.invoices)) {
            if (!inv.cross) {
                continue;
            }
            const reused = data.evidence.some(eid => inv.cross!.evidence.includes(eid));
            if (reused) {
                conflict('evidence_reused', '授课凭证已在账单 ' + inv.id + ' 中认可，不能重复计费');
            }
        }
    }

    const alreadyUsed = new Set(Object.values(state.invoices)
        .flatMap(inv => inv.cross?.evidence ?? []));
    const account = accountWindow(state, booking, window.from, window.to, data.evidence, cuts, alreadyUsed);
    const recognizedBps = account.recognizedBps;
    const alreadyRecognized = addAmounts(Object.values(state.invoices)
        .filter(inv => inv.booking === booking.id && inv.cross), inv => inv.recognized);
    if (alreadyRecognized + recognizedBps > 10000) {
        conflict('cross_recognition_limit',
            `累计认可权重 ${alreadyRecognized + recognizedBps} 超过整课 10000，不能重复认可`);
    }

    const packId = data.pack ?? (booking.quote.method === 'pack' ? booking.quote.pack : undefined);
    let unitsDue = 0;
    let cashDue = 0;
    let effective = 0;
    if (packId) {
        const pack = find(state.packs, packId, 'pack');
        if (pack.learner !== booking.learner || pack.track !== lesson.product.track) {
            refuse('pack_ownership', '此课包不属于该学员或板种');
        }
        if (pack.boughtAt > now || pack.until <= now || lesson.end > pack.until) {
            refuse('pack_expiry', '课包有效期须覆盖课程全段');
        }
        unitsDue = rounded(lesson.product.packUnits, recognizedBps);
        if (unitsDue > 0) {
            const balance = packBalance(state, packId, now);
            if (balance.available < unitsDue) {
                conflict('pack_units', `课包剩余可承诺课时不足：需要 ${unitsDue}，可用 ${balance.available}`);
            }
        }
        effective = pack.unitPrice * unitsDue;
    } else {
        cashDue = rounded(booking.quote.cashPrice, recognizedBps);
        effective = cashDue;
    }

    const seq = Object.values(state.invoices)
        .filter(inv => inv.booking === booking.id && inv.cross).length + 1;
    const charge: Invoice = {
        id: data.id, booking: booking.id, lesson: lesson.id, learner: booking.learner,
        reason: 'teaching', amount: effective, cash: cashDue, units: unitsDue,
        recognized: recognizedBps, refunded: 0, createdAt: data.at, issuedBy: actor.id,
        cross: {
            kind, seq,
            windowFrom: window.from, windowTo: window.to, accountingAt: data.at,
            recognizedBps, reviewBps: account.reviewBps, review: account.review,
            evidence: account.used.map(piece => piece.evidence),
            pack: packId,
            adjusts: kind === 'adjustment' ? data.adjusts : undefined,
            basisPeriod: kind === 'adjustment' ? data.basisPeriod : undefined,
        },
    };
    insert(state.invoices, charge.id, charge);

    const crossState = ensureCrossState(state, booking.id, now);
    crossState.recognizedBps += recognizedBps;
    if (packId) {
        crossState.chargedUnits += unitsDue;
        if (crossState.pack === packId) {
            crossState.reservedUnits = Math.max(0, crossState.reservedUnits - unitsDue);
        }
    }

    let allocation: Payment | undefined;
    if (data.prepayment) {
        const prepayment = find(state.prepayments, data.prepayment, 'prepayment');
        if (prepayment.booking !== booking.id) {
            refuse('prepayment_subject', '预收凭据不属于该学员');
        }
        const available = prepayment.amount - prepayment.applied - prepayment.refunded;
        if (available <= 0) {
            conflict('prepayment_balance', '该预收凭据已无可结转余额');
        }
        const applied = Math.min(cashDue, available);
        if (applied > 0) {
            allocation = {
                id: `${data.id}-alloc`, invoice: charge.id, amount: applied, at: data.at,
                clerk: actor.id, source: 'prepayment', prepayment: prepayment.id,
            };
            insert(state.payments, allocation.id, allocation);
            prepayment.applied += applied;
            prepayment.revision += 1;
            charge.cross!.prepayment = prepayment.id;
        }
    }

    return { charge, account, allocation };
}

/**
 * 跨段晚场课的教练终局交割：核对每名学员的出勤结论，
 * 结束课次并释放课包预留；现金退回由财务按台账凭据办理。
 */
export function closeCrossLesson(state: State, lessonId: string, expected: number,
    actor: Actor, now: Minute) {
    const lesson = find(state.lessons, lessonId, 'lesson');
    if (!lesson.coaches.includes(actor.id) || actor.role !== 'coach') {
        refuse('coach_assignment', '只有本次课的教练能够登记授课事实');
    }
    expectRevision(lesson.rosterRevision, expected);
    if (lesson.status !== 'running' || now < lesson.end) {
        conflict('close_window', '仅可结清已过计划结束时间的开课班次');
    }
    const hasCross = Boolean(state.cutPlans[lessonId]
        || Object.values(state.crossBookings).some(cb => cb.lesson === lessonId)
        || Object.values(state.invoices).some(inv => inv.lesson === lessonId && inv.cross)
        || Object.values(state.deliveryEvidence).some(e => state.bookings[e.booking]?.lesson === lessonId));
    if (!hasCross) {
        conflict('not_cross_lesson', '该班次未按跨账段流程办理，请使用普通结课 /field/lessons/:id/close');
    }
    const entries = participants(state, lessonId, now).filter(item => item.status === 'enrolled');
    const finalizations = [];
    for (const entry of entries) {
        const field = find(state.field, entry.id, 'field');
        if (!field.resolution) {
            conflict('roster_unresolved', '名册上还有未核定结果的学员 ' + entry.id);
        }
        const bps = deliveredBps(state, entry);
        checkOutcome(lesson, field, bps, field.resolution.kind, now);
        // 已办理段交割的学员以段账单为准；完全没有账单的学员按出勤结论补一张
        // 常规账单，保证闭班、对账与课包余额的基线不变量成立。
        const hasBill = Object.values(state.invoices).some(inv => inv.booking === entry.id);
        let fallbackInvoice: Invoice | undefined;
        if (!hasBill) {
            fallbackInvoice = closeParticipant(state, entry, lesson, actor, now);
            const fallbackState = state.crossBookings[entry.id];
            if (fallbackState) {
                fallbackState.recognizedBps += fallbackInvoice.recognized;
                fallbackState.chargedUnits += fallbackInvoice.units;
            }
        }
        const crossState = state.crossBookings[entry.id];
        if (crossState) {
            crossState.status = 'finalized';
            crossState.finalizedAt = now;
            crossState.outcome = field.resolution.kind;
            // 未发生的课包课时不再预留，下一次余额查询即体现释放。
            crossState.reservedUnits = 0;
        }
        finalizations.push({
            booking: entry.id,
            outcome: field.resolution.kind,
            deliveredBps: bps,
            invoice: fallbackInvoice?.id,
            ledger: bookingLedger(state, entry.id),
        });
    }
    lesson.status = 'closed';
    lesson.closedAt = now;
    lesson.rosterRevision += 1;
    return { lesson, finalizations };
}
