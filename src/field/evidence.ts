import {
    conflict, expectRevision, find, insert, refuse,
    type Actor, type DeliveryEvidence, type Minute, type State,
} from '../model.js';

export interface EvidenceInput {
    id: string;
    stage: number;
    units: number;
    from: Minute;
    to: Minute;
    at: Minute;
    note: string;
    refines?: string;
}

/**
 * 晚场教练按实际区间登记的授课凭证。
 * 与旧的阶段点记录并存：区间凭证携带实际起止，是跨切点归属的依据；
 * 关账后也可以用同样入口补录证明前段授课的细化凭据（refines 指向粗凭证）。
 */
export function registerEvidence(state: State, bookingId: string, expected: number | undefined,
    data: EvidenceInput, actor: Actor, now: Minute): DeliveryEvidence {
    const booking = find(state.bookings, bookingId, 'booking');
    const lesson = find(state.lessons, booking.lesson, 'lesson');
    if (!lesson.coaches.includes(actor.id) || actor.role !== 'coach') {
        refuse('coach_assignment', '只有本次课的教练能够登记授课事实');
    }
    if (lesson.status !== 'running' || booking.status !== 'enrolled') {
        conflict('field_closed', '当前学员未进入可登记授课的课次');
    }
    const field = find(state.field, bookingId, 'field');
    if (expected !== undefined) {
        expectRevision(field.revision, expected);
    }
    if (!field.checkin) {
        conflict('checkin_required', '须先确认现场签到再登记授课区间');
    }
    if (field.resolution) {
        conflict('outcome_written', '已记出勤结果，授课凭证应通过补录调整办理');
    }
    if (data.stage < 0 || data.stage >= lesson.product.stageWeights.length) {
        refuse('unknown_stage', '阶段不在开课时承诺的教学大纲内');
    }
    if (data.units < 1 || data.units > 10000) {
        refuse('stage_units', '阶段完成量必须处于 1 到 10000');
    }
    if (data.to <= data.from) {
        refuse('interval_window', '授课区间结束时间须晚于开始时间');
    }
    if (data.from < lesson.start || data.to > lesson.end) {
        refuse('interval_bounds', '授课区间须落在计划课次时段内');
    }
    if (data.from < field.checkin.at) {
        conflict('interval_before_checkin', '授课区间不能早于现场签到时间');
    }
    if (data.at > now || data.at < field.checkin.at) {
        conflict('evidence_time', '登记时间须在签到之后且不能晚于办理时间');
    }
    if (data.refines !== undefined) {
        const parent = state.deliveryEvidence[data.refines];
        if (!parent || parent.booking !== bookingId) {
            refuse('refine_missing', '被细化的粗粒度凭证不存在或不属于该学员');
        }
    }
    const weight = lesson.product.stageWeights[data.stage]!;
    const evidence: DeliveryEvidence = {
        id: data.id, booking: bookingId, stage: data.stage, units: data.units, weight,
        from: data.from, to: data.to, at: data.at, by: actor.id, note: data.note,
        kind: data.refines ? 'supplement' : 'interval', refines: data.refines, revision: 1,
    };
    insert(state.deliveryEvidence, evidence.id, evidence);
    field.revision += 1;
    return evidence;
}
