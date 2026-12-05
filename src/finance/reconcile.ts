import { addAmounts, find, rounded, type State } from '../model.js';

interface Discrepancy {
    code:string;
    reference:string;
    actual?:number|string;
    expected?:number|string;
}

export function reconcile(state:State) {
    const problems:Discrepancy[]=[];
    const cashByInvoice=new Map<string,number>();
    const returnedByInvoice=new Map<string,number>();
    const returnedByPayment=new Map<string,number>();
    const invoiceByBooking=new Map<string,number>();
    for (const row of Object.values(state.payments)) {
        const invoice=state.invoices[row.invoice];
        if (!invoice) {
            problems.push({code:'receipt_without_invoice',reference:row.id});
            continue;
        }
        if (row.at<invoice.createdAt) {
            problems.push({code:'receipt_before_invoice',reference:row.id});
        }
        cashByInvoice.set(invoice.id,(cashByInvoice.get(invoice.id)??0)+row.amount);
    }
    for (const row of Object.values(state.credits)) {
        const payment=state.payments[row.payment];
        if (!payment || payment.invoice!==row.invoice) {
            problems.push({code:'refund_without_payment',reference:row.id});
            continue;
        }
        if (row.at<payment.at) {
            problems.push({code:'refund_before_receipt',reference:row.id});
        }
        returnedByInvoice.set(row.invoice,(returnedByInvoice.get(row.invoice)??0)+row.amount);
        const sum=(returnedByPayment.get(payment.id)??0)+row.amount;
        returnedByPayment.set(payment.id,sum);
    }
    for (const [id,returned] of returnedByPayment) {
        const original=state.payments[id].amount;
        if (returned>original) {
            problems.push({code:'refund_over_paid',reference:id,actual:returned,expected:original});
        }
    }
    const crossBookings=new Set<string>();
    for (const row of Object.values(state.invoices)) {
        const booking=state.bookings[row.booking];
        if (!booking || row.lesson!==booking.lesson || row.learner!==booking.learner) {
            problems.push({code:'invoice_without_booking',reference:row.id});
            continue;
        }
        if (row.cross) {
            crossBookings.add(row.booking);
        }
        // 跨段账单允许同一预约多张（段单+调整单），且每张可按现金或课包分别结算。
        if (!row.cross) {
            if (booking.quote.method==='pack' && row.cash!==0 || booking.quote.method==='cash' && row.units!==0) {
                problems.push({code:'invoice_method',reference:row.id});
            }
        }
        const occurrences=(invoiceByBooking.get(row.booking)??0)+1;
        invoiceByBooking.set(row.booking,occurrences);
        if (occurrences>1 && !crossBookings.has(row.booking)
            && !Object.values(state.invoices).some(other=>other.booking===row.booking&&other.cross)) {
            problems.push({code:'multiple_invoices',reference:row.booking,actual:occurrences,expected:1});
        }
        const collected=cashByInvoice.get(row.id)??0;
        const refunded=returnedByInvoice.get(row.id)??0;
        if (collected>row.cash) {
            problems.push({code:'payment_over_charge',reference:row.id,actual:collected,expected:row.cash});
        }
        if (refunded!==row.refunded) {
            problems.push({code:'refund_sum',reference:row.id,actual:refunded,expected:row.refunded});
        }
        if (row.cross) {
            const meta=row.cross;
            const lesson=state.lessons[row.lesson];
            const expectCash=meta.pack?0:rounded(booking.quote.cashPrice,row.recognized);
            const expectUnits=meta.pack&&lesson?rounded(lesson.product.packUnits,row.recognized):0;
            if (row.cash!==expectCash||row.units!==expectUnits) {
                problems.push({code:'cross_price_mismatch',reference:row.id,actual:row.cash+':'+row.units,
                    expected:expectCash+':'+expectUnits});
            }
        }
    }
    const packUsed=new Map<string,number>();
    for (const row of Object.values(state.invoices).filter(item=>item.units>0)) {
        const pack=row.cross?.pack ?? state.bookings[row.booking]?.quote.pack;
        if (!pack || !Object.hasOwn(state.packs,pack)) {
            problems.push({code:'pack_missing',reference:row.id});
            continue;
        }
        packUsed.set(pack,(packUsed.get(pack)??0)+row.units);
    }
    for (const [id,used] of packUsed) {
        const limit=state.packs[id].units;
        if (used>limit) {
            problems.push({code:'pack_overdraw',reference:id,actual:used,expected:limit});
        }
    }
    for (const lesson of Object.values(state.lessons).filter(row=>row.status==='closed')) {
        const absent=Object.values(state.bookings).filter(row=>row.lesson===lesson.id && row.status==='enrolled'
            && (!state.field[row.id]?.resolution || !invoiceByBooking.has(row.id)));
        for (const booking of absent) {
            problems.push({code:'closed_without_resolution',reference:booking.id});
        }
    }

    // ---- 跨账段预收与段交割一致性 ----
    for (const p of Object.values(state.prepayments)) {
        const alloc=Object.values(state.payments)
            .filter(pay=>pay.prepayment===p.id&&pay.source==='prepayment')
            .reduce((sum,pay)=>sum+pay.amount,0);
        if (alloc!==p.applied) {
            problems.push({code:'prepayment_applied_sum',reference:p.id,actual:p.applied,expected:alloc});
        }
        const refunded=Object.values(state.prepaymentRefunds)
            .filter(r=>r.prepayment===p.id).reduce((sum,r)=>sum+r.amount,0);
        if (refunded!==p.refunded) {
            problems.push({code:'prepayment_refund_sum',reference:p.id,actual:p.refunded,expected:refunded});
        }
        if (p.applied+p.refunded>p.amount) {
            problems.push({code:'prepayment_overuse',reference:p.id,actual:p.applied+p.refunded,expected:p.amount});
        }
        if (!state.bookings[p.booking] || !state.lessons[p.lesson]) {
            problems.push({code:'prepayment_subject_missing',reference:p.id});
        }
    }
    for (const r of Object.values(state.prepaymentRefunds)) {
        if (!state.prepayments[r.prepayment]) {
            problems.push({code:'prepayment_refund_without_receipt',reference:r.id});
        }
    }
    const evidenceUsed=new Map<string,string>();
    for (const inv of Object.values(state.invoices).filter(item=>item.cross)) {
        for (const eid of inv.cross!.evidence) {
            if (!state.deliveryEvidence[eid]) {
                problems.push({code:'evidence_missing',reference:eid});
                continue;
            }
            const owner=evidenceUsed.get(eid);
            if (owner && owner!==inv.id) {
                problems.push({code:'evidence_reused',reference:eid,actual:inv.id,expected:owner});
            }
            evidenceUsed.set(eid,inv.id);
        }
        const bookingInvoices=Object.values(state.invoices)
            .filter(other=>other.booking===inv.booking&&other.cross);
        const recognized=bookingInvoices.reduce((sum,other)=>sum+other.recognized,0);
        if (recognized>10000) {
            problems.push({code:'cross_recognition_overrun',reference:inv.booking,actual:recognized,expected:10000});
        }
    }
    for (const cb of Object.values(state.crossBookings)) {
        if (cb.reservedUnits<0 || cb.chargedUnits<0) {
            problems.push({code:'cross_state_negative',reference:cb.booking});
        }
        if (!state.bookings[cb.booking] || !state.lessons[cb.lesson]) {
            problems.push({code:'cross_state_subject_missing',reference:cb.booking});
        }
        const lesson=state.lessons[cb.lesson];
        if (lesson?.status==='closed' && cb.status!=='finalized') {
            problems.push({code:'cross_close_incomplete',reference:cb.booking});
        }
    }
    for (const plan of Object.values(state.cutPlans)) {
        const lesson=state.lessons[plan.lesson];
        if (!lesson) {
            problems.push({code:'cut_plan_without_lesson',reference:plan.lesson});
        }
    }

    return {
        ok:!problems.length,
        problems:problems.sort((a,b)=>a.code.localeCompare(b.code)||a.reference.localeCompare(b.reference)),
        cashCollected:addAmounts(Object.values(state.payments),row=>row.amount),
        cashReturned:addAmounts(Object.values(state.credits),row=>row.amount),
        unitsCharged:addAmounts(Object.values(state.invoices),row=>row.units),
        advanceReceived:addAmounts(Object.values(state.prepayments),row=>row.amount),
        advanceReturned:addAmounts(Object.values(state.prepaymentRefunds),row=>row.amount),
    };
}
