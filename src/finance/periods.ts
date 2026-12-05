import { addAmounts, conflict, find, insert, interval, overlapping, refuse,
    type Actor,type CrossPeriodProof,type CrossPeriodProofCharge,type Minute,type Period,type State } from '../model.js';

function byDate<T>(items:T[], when:(row:T)=>Minute,from:Minute,to:Minute) {
    return items.filter(row=>from<=when(row) && when(row)<to);
}

export function previewPeriod(state:State,from:Minute,to:Minute) {
    interval(from,to);
    const invoices=byDate(Object.values(state.invoices),i=>i.createdAt,from,to);
    const payments=byDate(Object.values(state.payments),p=>p.at,from,to);
    const credits=byDate(Object.values(state.credits),c=>c.at,from,to);
    const carry=addAmounts(payments.filter(row=>find(state.invoices,row.invoice,'invoice').createdAt<from),row=>row.amount)
        -addAmounts(credits.filter(row=>find(state.invoices,row.invoice,'invoice').createdAt<from),row=>row.amount);
    const advances=byDate(Object.values(state.prepayments),p=>p.at,from,to);
    const advanceRefunds=byDate(Object.values(state.prepaymentRefunds),r=>r.at,from,to);
    const advanceApplied=payments.filter(p=>p.source==='prepayment');
    const crossInvoices=invoices.filter(i=>i.cross);
    return {
        from,to,
        invoices:invoices.map(row=>row.id).sort(),
        payments:payments.map(row=>row.id).sort(),
        credits:credits.map(row=>row.id).sort(),
        cashBilled:addAmounts(invoices,row=>row.cash),
        cashReceived:addAmounts(payments,row=>row.amount),
        cashReturned:addAmounts(credits,row=>row.amount),
        packageUnits:addAmounts(invoices,row=>row.units),
        carries:carry,
        // 跨账段专项口径：预收是负债，结转只是预收与段账单之间的内部核销。
        advances:advances.map(row=>row.id).sort(),
        advanceReceived:addAmounts(advances,row=>row.amount),
        advanceRefunds:advanceRefunds.map(row=>row.id).sort(),
        advanceReturned:addAmounts(advanceRefunds,row=>row.amount),
        advanceApplied:addAmounts(advanceApplied,row=>row.amount),
        crossCharges:crossInvoices.filter(i=>i.cross!.kind==='segment').map(i=>i.id).sort(),
        crossAdjustments:crossInvoices.filter(i=>i.cross!.kind==='adjustment').map(i=>i.id).sort(),
        crossReviewBps:addAmounts(crossInvoices,i=>i.cross!.reviewBps),
    };
}

type Preview = ReturnType<typeof previewPeriod>;

function verifyPreview(actual:Preview, issued:Record<string, number>) {
    if (Object.entries(issued).some(([key,count]) => (actual as Record<string,unknown>)[key] !== count)) {
        conflict('reconcile_preview','预核中的应收、实收、退款或课时变化，请重看账段');
    }
}

function buildCrossProof(state:State, snapshot:Preview): CrossPeriodProof {
    const advanceRows=snapshot.advances.map(id=>{
        const p=find(state.prepayments,id,'prepayment');
        const appliedInPeriod=addAmounts(Object.values(state.payments)
            .filter(pay=>pay.prepayment===id && pay.source==='prepayment'
                && snapshot.payments.includes(pay.id)),pay=>pay.amount);
        const refundedInPeriod=addAmounts(Object.values(state.prepaymentRefunds)
            .filter(r=>r.prepayment===id && snapshot.advanceRefunds.includes(r.id)),r=>r.amount);
        return {id:p.id,amount:p.amount,at:p.at,appliedInPeriod,refundedInPeriod};
    });
    const refundRows=snapshot.advanceRefunds.map(id=>{
        const r=find(state.prepaymentRefunds,id,'prepayment_refund');
        return {id:r.id,prepayment:r.prepayment,amount:r.amount,at:r.at};
    });
    const chargeRows: CrossPeriodProofCharge[]=snapshot.invoices
        .map(id=>find(state.invoices,id,'invoice'))
        .filter(inv=>inv.cross)
        .map(inv=>{
            const meta=inv.cross!;
            return {
                invoice:inv.id, booking:inv.booking, kind:meta.kind,
                windowFrom:meta.windowFrom, windowTo:meta.windowTo,
                recognizedBps:inv.recognized, reviewBps:meta.reviewBps,
                cash:inv.cash, units:inv.units, review:structuredClone(meta.review),
                payments:Object.values(state.payments).filter(p=>p.invoice===inv.id)
                    .map(p=>({id:p.id,amount:p.amount,at:p.at,source:p.source,prepayment:p.prepayment})),
            };
        });
    return {
        advances:advanceRows,
        advanceRefunds:refundRows,
        charges:chargeRows,
        reviewBps:addAmounts(chargeRows,row=>row.reviewBps),
    };
}

export function closePeriod(state:State,id:string,from:Minute,to:Minute,expected:Record<string,number>,
    actor:Actor,now:Minute) {
    const window=interval(from,to);
    if (to>now || to-from>31*1440) {
        refuse('period_length','只能关账已经结束且不超过 31 天的账段');
    }
    if (Object.values(state.periods).some(row=>overlapping(row,window))) {
        conflict('period_overlap','已有重叠的结账周期');
    }
    const unfinished=Object.values(state.lessons).filter(row=>row.end<to && row.end>=from
        && row.status==='running');
    if (unfinished.length) {
        conflict('field_open','账段内课程尚未交割 ' + unfinished.map(row=>row.id).join(','));
    }
    const snapshot=previewPeriod(state,from,to);
    verifyPreview(snapshot,expected);
    const cross=buildCrossProof(state,snapshot);
    // 冻结本账段内段账单的当时认可值与收付；之后的补录差额只能另开调整单入账。
    for (const charge of cross.charges) {
        const invoice=find(state.invoices,charge.invoice,'invoice');
        if (invoice.cross) {
            invoice.cross.period=id;
            invoice.cross.frozenAt=now;
        }
    }
    const period:Period={
        id,...snapshot,closedAt:now,issuedBy:actor.id,
        prepayments:snapshot.advances,
        prepaymentRefunds:snapshot.advanceRefunds,
        cross,
    };
    return insert(state.periods,id,period);
}

export function receiptBook(state:State,id:string) {
    const period=find(state.periods,id,'period');
    // Invoice/refund totals may evolve after closing; the period proof retains exactly
    // the booked invoice cash and performance units covered by the archived lists.
    const invoices=period.invoices.map(key=>{
        const {refunded:_future,...issued}=find(state.invoices,key,'invoice');
        return issued;
    });
    return {
        period,
        invoices,
        payments:period.payments.map(key=>find(state.payments,key,'payment')),
        credits:period.credits.map(key=>find(state.credits,key,'credit')),
        prepayments:period.prepayments.map(key=>find(state.prepayments,key,'prepayment')),
        prepaymentRefunds:period.prepaymentRefunds.map(key=>find(state.prepaymentRefunds,key,'prepayment_refund')),
        crossBook:period.cross,
        netCash:period.cashReceived-period.cashReturned,
    };
}
