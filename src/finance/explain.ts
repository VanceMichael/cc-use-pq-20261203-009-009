import {
    addAmounts, find, type Booking,type FieldRecord,type Invoice,type Lesson,type State,
} from '../model.js';
import { priced } from '../sales/entitlements.js';
import { balanceInvoice } from './billing.js';
import { rounded } from '../model.js';

interface Proof {
    type:'stage'|'charged_absence'|'withdrawal'|'provider_stop';
    recognized:number;
    explanation:string;
    at:number;
    actor?:string;
}

function attendance(lesson:Lesson,field:FieldRecord) {
    const marks=field.marks.map(mark=>({
        ...mark,
        label:lesson.product.stageLabels[mark.stage],
        weight:lesson.product.stageWeights[mark.stage],
        rawRecognition:mark.units*lesson.product.stageWeights[mark.stage],
    }));
    return {
        stages:marks,
        total:Math.floor(addAmounts(marks,m=>m.rawRecognition)/10000),
        outcome:field.resolution,
        checkin:field.checkin,
    };
}

function reasonFor(invoice:Invoice,booking:Booking,lesson:Lesson,field?:FieldRecord):Proof {
    if (invoice.reason==='withdrawal') {
        const ended=booking.endedAt??invoice.createdAt;
        return {
            type:'withdrawal',
            recognized:lesson.start-ended<=booking.quote.lateMinutes?booking.quote.lateBps:0,
            explanation:booking.disposition??'学员退出',
            at:ended,
        };
    }
    if (invoice.reason==='operator') {
        return {
            type:'provider_stop',recognized:0,explanation:lesson.cancellation??'未开课取消',
            at:lesson.closedAt??invoice.createdAt,
        };
    }
    if (invoice.reason==='absent') {
        return {
            type:'charged_absence',recognized:booking.quote.noShowBps,
            explanation:field?.resolution?.reason??'教学记录缺少已判缺勤',
            at:field?.resolution?.at??invoice.createdAt,
            actor:field?.resolution?.by,
        };
    }
    return {
        type:'stage',
        recognized:field?attendance(lesson,field).total:0,
        explanation:field?.resolution?.reason??'教学记录缺少出勤结果',
        at:field?.resolution?.at??invoice.createdAt,
        actor:field?.resolution?.by,
    };
}

function crossTeaching(state:State,invoice:Invoice,lesson:Lesson) {
    const meta=invoice.cross!;
    const evidence=meta.evidence.map(id=>state.deliveryEvidence[id]).filter(Boolean)
        .map(e=>({
            id:e!.id,stage:e!.stage,label:lesson.product.stageLabels[e!.stage],
            weight:e!.weight,units:e!.units,from:e!.from,to:e!.to,at:e!.at,by:e!.by,note:e!.note,
            rawRecognition:e!.units*e!.weight,
        }));
    return {
        kind:'interval_evidence' as const,
        window:{from:meta.windowFrom,to:meta.windowTo},
        accountingAt:meta.accountingAt,
        evidence,
        review:meta.review,
        total:invoice.recognized,
    };
}

export function explainCharge(state:State,id:string) {
    const view=balanceInvoice(state,id);
    const invoice=view.invoice;
    const booking=find(state.bookings,invoice.booking,'booking');
    const lesson=find(state.lessons,invoice.lesson,'lesson');
    const field=state.field[booking.id];
    const issues:string[]=[];

    if (invoice.cross) {
        const meta=invoice.cross;
        const expectedCash=meta.pack?0:rounded(booking.quote.cashPrice,invoice.recognized);
        const expectedUnits=meta.pack?rounded(lesson.product.packUnits,invoice.recognized):0;
        if (invoice.cash!==expectedCash||invoice.units!==expectedUnits) {
            issues.push('frozen_price_changed');
        }
        const missingEvidence=meta.evidence.filter(eid=>!state.deliveryEvidence[eid]);
        if (missingEvidence.length) {
            issues.push('evidence_missing:'+missingEvidence.join(','));
        }
        if (meta.review.length && meta.kind==='segment' && !meta.period) {
            issues.push('evidence_granularity');
        }
        if (invoice.learner!==booking.learner||invoice.lesson!==booking.lesson) {
            issues.push('subject_changed');
        }
        return {
            quote:booking.quote,
            enrollment:{booking:booking.id,learner:booking.learner,lesson:booking.lesson,status:booking.status},
            teaching:crossTeaching(state,invoice,lesson),
            proof:{
                type:'stage' as const,
                recognized:invoice.recognized,
                explanation:meta.kind==='adjustment'
                    ? `关账后补录凭证形成的差额调整单，对应账段 [${meta.windowFrom},${meta.windowTo})`
                    : `跨账段阶段交割，窗口 [${meta.windowFrom},${meta.windowTo})，按区间凭证认可 ${invoice.recognized} bps`,
                at:meta.accountingAt,
                actor:invoice.issuedBy,
            },
            cross:meta,
            cash:view.paid-view.returned,
            remaining:view.remaining,
            issues,
            invoice,
            payments:view.payments.map(payment=>({
                ...payment,
                returned:addAmounts(view.credits.filter(credit=>credit.payment===payment.id),row=>row.amount),
            })),
            credits:view.credits,
        };
    }

    const proof=reasonFor(invoice,booking,lesson,field);
    const expected=priced(booking.quote,proof.recognized);
    if (invoice.reason==='teaching'&&!field?.resolution) {
        issues.push('missing_outcome');
    }
    if (invoice.reason==='absent'&&field?.resolution?.kind!=='absent') {
        issues.push('missing_absence');
    }
    if (invoice.recognized!==proof.recognized) {
        issues.push('recognition_changed');
    }
    if (invoice.cash!==expected.cash||invoice.units!==expected.units||invoice.amount!==expected.effective) {
        issues.push('frozen_price_changed');
    }
    if (invoice.learner!==booking.learner||invoice.lesson!==booking.lesson) {
        issues.push('subject_changed');
    }
    return {
        quote:booking.quote,
        enrollment:{booking:booking.id,learner:booking.learner,lesson:booking.lesson,status:booking.status},
        teaching:field?attendance(lesson,field):undefined,
        proof,
        cash:view.paid-view.returned,
        remaining:view.remaining,
        issues,
        invoice,
        payments:view.payments.map(payment=>({
            ...payment,
            returned:addAmounts(view.credits.filter(credit=>credit.payment===payment.id),row=>row.amount),
        })),
        credits:view.credits,
    };
}

export function classCharges(state:State,id:string) {
    const lesson=find(state.lessons,id,'lesson');
    const bookings=Object.values(state.bookings).filter(booking=>booking.lesson===id);
    const results=bookings.map(booking=>{
        const invoices=Object.values(state.invoices).filter(item=>item.booking===booking.id)
            .sort((a,b)=>a.createdAt-b.createdAt||a.id.localeCompare(b.id));
        const details=invoices.map(invoice=>explainCharge(state,invoice.id));
        const field=state.field[booking.id];
        const aggregateCash=addAmounts(invoices,inv=>inv.cash);
        const aggregateUnits=addAmounts(invoices,inv=>inv.units);
        const outstanding=addAmounts(details,d=>d.remaining);
        const issues=[...new Set(details.flatMap(d=>d.issues))];
        const primary=details[0];
        return {
            booking:booking.id,
            learner:booking.learner,
            enrollment:booking.status,
            outcome:field?.resolution?.kind,
            reason:primary?.proof.type,
            invoiceIds:invoices.map(inv=>inv.id),
            cross:Boolean(invoices.some(inv=>inv.cross)),
            invoiced:aggregateCash,
            units:aggregateUnits,
            paid:addAmounts(details,d=>d.cash),
            remaining:outstanding,
            issues:issues.length?issues:(lesson.status==='closed'&&booking.status==='enrolled'&&!invoices.length?['missing_invoice']:[]),
        };
    }).sort((a,b)=>a.booking.localeCompare(b.booking));
    return {
        lesson:id,
        phase:lesson.status,
        rows:results,
        invoiced:addAmounts(results,row=>row.invoiced),
        units:addAmounts(results,row=>row.units),
        outstanding:addAmounts(results,row=>row.remaining),
        flagged:results.filter(row=>row.issues.length).map(row=>row.booking),
    };
}
