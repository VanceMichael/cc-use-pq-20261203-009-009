import {
    conflict, find, insert, refuse,
    type Actor, type Minute, type Prepayment, type PrepaymentRefund, type State,
} from '../model.js';
import { accountingWritable } from './billing.js';

export interface PrepaymentInput {
    id: string;
    booking: string;
    amount: number;
    at: Minute;
    note?: string;
}

/**
 * 晚班开始时登记部分学费。钱已收到但服务尚未提供，
 * 只形成预收款负债，不产生任何阶段收入或账单认可。
 */
export function registerPrepayment(state: State, value: PrepaymentInput, actor: Actor, now: Minute): Prepayment {
    if (!Number.isSafeInteger(value.amount) || value.amount <= 0 || value.amount > 2_000_000) {
        refuse('prepayment_amount', '预收金额须为 1 到 2000000 的整数分');
    }
    if (value.at > now) {
        refuse('prepayment_time', '预收时间不能晚于办理时间');
    }
    const booking = find(state.bookings, value.booking, 'booking');
    const lesson = find(state.lessons, booking.lesson, 'lesson');
    if (booking.status !== 'enrolled') {
        conflict('booking_not_enrolled', '只有已确认学位的学员才能登记预收');
    }
    if (lesson.status === 'cancelled') {
        conflict('lesson_cancelled', '班次已取消，不能登记预收');
    }
    accountingWritable(state, value.at);
    const prepayment: Prepayment = {
        id: value.id, booking: booking.id, lesson: lesson.id, learner: booking.learner,
        amount: value.amount, at: value.at, clerk: actor.id, note: value.note,
        refunded: 0, applied: 0, revision: 1,
    };
    return insert(state.prepayments, prepayment.id, prepayment);
}

export function prepaymentUnapplied(p: Prepayment) {
    return p.amount - p.applied - p.refunded;
}

export interface PrepaymentRefundInput {
    id: string;
    amount: number;
    at: Minute;
    reason: string;
}

/** 退回尚未结转核销的预收现金（未履约部分）。 */
export function refundPrepayment(state: State, prepaymentId: string, data: PrepaymentRefundInput,
    actor: Actor, now: Minute): PrepaymentRefund {
    if (!Number.isSafeInteger(data.amount) || data.amount <= 0 || data.amount > 2_000_000) {
        refuse('refund_fields', '退款金额须为正整数分');
    }
    if (data.at > now) {
        refuse('refund_fields', '退款时间不能晚于办理时间');
    }
    const prepayment = find(state.prepayments, prepaymentId, 'prepayment');
    if (data.at < prepayment.at) {
        refuse('before_prepayment', '退款不能早于预收登记时间');
    }
    accountingWritable(state, data.at);
    const available = prepaymentUnapplied(prepayment);
    if (data.amount > available) {
        conflict('prepayment_refund_excess',
            `可退预收只有 ${available} 分（总额 ${prepayment.amount}，已结转 ${prepayment.applied}，已退 ${prepayment.refunded}）`);
    }
    const refund: PrepaymentRefund = {
        id: data.id, prepayment: prepayment.id, booking: prepayment.booking,
        amount: data.amount, at: data.at, reason: data.reason, clerk: actor.id,
    };
    insert(state.prepaymentRefunds, refund.id, refund);
    prepayment.refunded += refund.amount;
    prepayment.revision += 1;
    return refund;
}

/**
 * 按学员自动退回全部（或指定金额）未履约预收：
 * 逐张预收凭据生成退款记录，保证每张凭据的收付可对应。
 */
export function refundUnperformed(state: State, bookingId: string, requestId: string,
    amount: number | undefined, at: Minute, reason: string, actor: Actor, now: Minute) {
    const booking = find(state.bookings, bookingId, 'booking');
    const prepayments = Object.values(state.prepayments)
        .filter(p => p.booking === booking.id)
        .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
    const totalAvailable = addAmountsSafe(prepayments, prepaymentUnapplied);
    const wanted = amount === undefined ? totalAvailable : amount;
    if (!Number.isSafeInteger(wanted) || wanted <= 0) {
        refuse('refund_fields', '退款金额须为正整数分');
    }
    if (wanted > totalAvailable) {
        conflict('prepayment_refund_excess', `该学员可退未履约预收合计 ${totalAvailable} 分`);
    }
    if (at > now) {
        refuse('refund_fields', '退款时间不能晚于办理时间');
    }
    accountingWritable(state, at);
    const refunds: PrepaymentRefund[] = [];
    let remaining = wanted;
    for (const p of prepayments) {
        if (remaining <= 0) {
            break;
        }
        const available = prepaymentUnapplied(p);
        if (available <= 0) {
            continue;
        }
        const take = Math.min(available, remaining);
        const refundId = prepayments.length === 1 && amount === undefined ? requestId : `${requestId}-${p.id}`;
        if (Object.hasOwn(state.prepaymentRefunds, refundId)) {
            conflict('identifier_used', '退款编号已经使用 ' + refundId);
        }
        const refund: PrepaymentRefund = {
            id: refundId, prepayment: p.id, booking: booking.id,
            amount: take, at, reason, clerk: actor.id,
        };
        state.prepaymentRefunds[refund.id] = refund;
        p.refunded += take;
        p.revision += 1;
        refunds.push(refund);
        remaining -= take;
    }
    return { refunds, total: addAmountsSafe(refunds, r => r.amount) };
}

function addAmountsSafe<T>(values: T[], value: (item: T) => number) {
    return values.reduce((total, row) => total + value(row), 0);
}
