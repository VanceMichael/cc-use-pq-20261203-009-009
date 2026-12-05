export type Track = 'ski' | 'board';
export type Level = 'first' | 'foundation' | 'turns' | 'independent';
export type Role = 'office' | 'coach' | 'finance';
export type Minute = number;
export type BookingStatus = 'held' | 'enrolled' | 'cancelled' | 'expired' | 'bumped';
export type SessionStatus = 'open' | 'running' | 'closed' | 'cancelled';
export type Outcome = 'taught' | 'interrupted' | 'excused' | 'absent';

export interface Actor {
    id: string;
    role: Role;
}

export interface Product {
    id: string;
    version: number;
    track: Track;
    minimumAge: number;
    minimumLevel: Level;
    stageLabels: string[];
    stageWeights: number[];
    seatMaximum: number;
    perCoach: number;
    cashPrice: number;
    packUnits: number;
    lateMinutes: number;
    lateBps: number;
    noShowBps: number;
    holdMinutes: number;
}

export interface Venue {
    id: string;
    name: string;
    limit: number;
    closed: { from: Minute; to: Minute; reason: string }[];
}

export interface Coach {
    id: string;
    endorsements: Track[];
    highest: Level;
    availability: { from: Minute; to: Minute }[];
}

export interface Assessment {
    id: string;
    track: Track;
    level: Level;
    at: Minute;
    coach: string;
    source: string;
}

export interface Consent {
    id: string;
    guardian: string;
    from: Minute;
    until: Minute;
    revokedAt?: Minute;
}

export interface Learner {
    id: string;
    name: string;
    birth: string;
    assessments: Assessment[];
    consents: Consent[];
}

export interface Lesson {
    id: string;
    product: Product;
    venue: string;
    start: Minute;
    end: Minute;
    coaches: string[];
    seatCount: number;
    status: SessionStatus;
    rosterRevision: number;
    openedAt?: Minute;
    closedAt?: Minute;
    cancellation?: string;
}

export interface Eligibility {
    assessment?: Assessment;
    age: number;
    consent?: Consent;
}

export interface Pack {
    id: string;
    learner: string;
    track: Track;
    boughtAt: Minute;
    until: Minute;
    units: number;
    unitPrice: number;
    revision: number;
}

export interface Quote {
    productVersion: number;
    cashPrice: number;
    packUnits: number;
    method: 'cash' | 'pack';
    pack?: string;
    total: number;
    stageWeights: number[];
    lateMinutes: number;
    lateBps: number;
    noShowBps: number;
}

export interface Booking {
    id: string;
    lesson: string;
    learner: string;
    status: BookingStatus;
    createdAt: Minute;
    expiresAt: Minute;
    eligibility: Eligibility;
    quote: Quote;
    revision: number;
    confirmedAt?: Minute;
    endedAt?: Minute;
    disposition?: string;
}

export interface Checkin {
    booking: string;
    by: string;
    at: Minute;
    eligibility: Eligibility;
}

export interface Mark {
    stage: number;
    units: number;
    by: string;
    at: Minute;
    note: string;
}

export interface FieldRecord {
    booking: string;
    checkin?: Checkin;
    marks: Mark[];
    resolution?: {
        kind: Outcome;
        at: Minute;
        by: string;
        reason: string;
    };
    revision: number;
}

export interface Payment {
    id: string;
    invoice: string;
    amount: number;
    at: Minute;
    clerk: string;
    /** 普通收款为 cash；由预收凭据结转核销段账单时标记为 prepayment。 */
    source?: 'cash' | 'prepayment';
    /** source=prepayment 时对应的预收凭据编号。 */
    prepayment?: string;
}
export interface Credit {
    id: string;
    invoice: string;
    payment: string;
    amount: number;
    at: Minute;
    reason: string;
    clerk: string;
}

/** 证据粒度不足时待核对的片段（不允许按时间平均分账）。 */
export interface ReviewItem {
    code: 'crossing_interval_unsplit' | 'evidence_outside_window' | 'supplement_missing_parent';
    reference: string;
    stage?: number;
    from: Minute;
    to: Minute;
    /** 凭证原始权重乘积 units*stageWeight（bps^2）。 */
    raw: number;
    /** 折算到整课的权重 bps（floor(raw/10000)）。 */
    bps: number;
    cutoff?: Minute;
    message: string;
    needed: 'split_interval' | 'supplement_evidence';
}

/** 晚场教练按实际区间登记的授课凭证（跨账段拆分的现场依据）。 */
export interface DeliveryEvidence {
    id: string;
    booking: string;
    stage: number;
    /** 该阶段完成量 1..10000（阶段内 bps）。 */
    units: number;
    /** 登记时冻结的阶段费用权重（整课 bps）。 */
    weight: number;
    /** 实际授课区间（开始含、结束不含）。 */
    from: Minute;
    to: Minute;
    /** 凭证登记业务时间（可晚于区间结束，允许关账后补录）。 */
    at: Minute;
    by: string;
    note: string;
    kind: 'interval' | 'supplement';
    /** 本条是对某张粗粒度跨切点凭证的细化补录。 */
    refines?: string;
    revision: number;
}

export interface CutPoint {
    id: string;
    at: Minute;
    label?: string;
}

/** 一节课的跨账段切点声明（通常是元旦等会计切点）。 */
export interface CutPlan {
    lesson: string;
    cuts: CutPoint[];
    declaredAt: Minute;
    by: string;
}

/** 晚班开始时登记的部分学费：收到的钱是未履约预收款，不是收入。 */
export interface Prepayment {
    id: string;
    booking: string;
    lesson: string;
    learner: string;
    amount: number;
    at: Minute;
    clerk: string;
    note?: string;
    /** 已直接退回的未核销预收。 */
    refunded: number;
    /** 已结转核销到段账单（source=prepayment 的收款凭据合计）。 */
    applied: number;
    revision: number;
}

export interface PrepaymentRefund {
    id: string;
    prepayment: string;
    booking: string;
    amount: number;
    at: Minute;
    reason: string;
    clerk: string;
}

/** 跨段学员在本课上的段交割状态与课包预留。 */
export interface CrossBookingState {
    booking: string;
    lesson: string;
    learner: string;
    /** 报名时即以课包承诺的课包（混合结算中后续另用课包不写这里）。 */
    pack?: string;
    /** 仍为后续阶段预留的课包课时（交割扣减，终局释放剩余）。 */
    reservedUnits: number;
    /** 已通过段账单扣除的课包课时。 */
    chargedUnits: number;
    /** 段账单累计认可的整课权重 bps（含调整差额）。 */
    recognizedBps: number;
    status: 'segmenting' | 'finalized';
    declaredAt: Minute;
    finalizedAt?: Minute;
    outcome?: Outcome;
}

/** 段账单（跨段交割单 / 关账后差额调整单）在 Invoice 上的扩展。 */
export interface CrossInvoiceMeta {
    kind: 'segment' | 'adjustment';
    seq: number;
    /** 本次认可对应的授课账段窗口（经济归属）。 */
    windowFrom: Minute;
    windowTo: Minute;
    /** 入账业务时间（普通交割落在窗口内；调整单落在当前开放账段）。 */
    accountingAt: Minute;
    recognizedBps: number;
    reviewBps: number;
    review: ReviewItem[];
    /** 本单实际采用的授课凭证编号。 */
    evidence: string[];
    /** 本单以课包结算时的课包编号。 */
    pack?: string;
    /** 本单结转使用的预收凭据（同时生成 source=prepayment 的 Payment）。 */
    prepayment?: string;
    /** 封存该单的账段编号。 */
    period?: string;
    frozenAt?: Minute;
    /** 调整单对应的原段账单。 */
    adjusts?: string;
    /** 调整单所补充证明的旧账段。 */
    basisPeriod?: string;
}

export interface Invoice {
    id: string;
    booking: string;
    lesson: string;
    learner: string;
    reason: 'teaching' | 'withdrawal' | 'operator' | 'absent';
    amount: number;
    cash: number;
    units: number;
    recognized: number;
    refunded: number;
    createdAt: Minute;
    issuedBy: string;
    cross?: CrossInvoiceMeta;
}

export interface CrossPeriodProofCharge {
    invoice: string;
    booking: string;
    kind: 'segment' | 'adjustment';
    windowFrom: Minute;
    windowTo: Minute;
    recognizedBps: number;
    reviewBps: number;
    cash: number;
    units: number;
    review: ReviewItem[];
    payments: { id: string; amount: number; at: Minute; source?: 'cash' | 'prepayment'; prepayment?: string }[];
}

export interface CrossPeriodProof {
    advances: { id: string; amount: number; at: Minute; appliedInPeriod: number; refundedInPeriod: number }[];
    advanceRefunds: { id: string; prepayment: string; amount: number; at: Minute }[];
    charges: CrossPeriodProofCharge[];
    reviewBps: number;
}

export interface Period {
    id: string;
    from: Minute;
    to: Minute;
    closedAt: Minute;
    issuedBy: string;
    invoices: string[];
    payments: string[];
    credits: string[];
    cashBilled: number;
    cashReceived: number;
    cashReturned: number;
    packageUnits: number;
    carries: number;
    prepayments: string[];
    prepaymentRefunds: string[];
    cross: CrossPeriodProof;
}

export interface State {
    products: Record<string, Product[]>;
    venues: Record<string, Venue>;
    coaches: Record<string, Coach>;
    learners: Record<string, Learner>;
    lessons: Record<string, Lesson>;
    packs: Record<string, Pack>;
    bookings: Record<string, Booking>;
    field: Record<string, FieldRecord>;
    invoices: Record<string, Invoice>;
    payments: Record<string, Payment>;
    credits: Record<string, Credit>;
    periods: Record<string, Period>;
    prepayments: Record<string, Prepayment>;
    prepaymentRefunds: Record<string, PrepaymentRefund>;
    deliveryEvidence: Record<string, DeliveryEvidence>;
    cutPlans: Record<string, CutPlan>;
    crossBookings: Record<string, CrossBookingState>;
}

export function emptyState(): State {
    return {
        products: {},
        venues: {},
        coaches: {},
        learners: {},
        lessons: {},
        packs: {},
        bookings: {},
        field: {},
        invoices: {},
        payments: {},
        credits: {},
        periods: {},
        prepayments: {},
        prepaymentRefunds: {},
        deliveryEvidence: {},
        cutPlans: {},
        crossBookings: {},
    };
}

export const levels: Level[] = ['first', 'foundation', 'turns', 'independent'];

export class DeskError extends Error {
    constructor(readonly status: number, readonly code: string, message: string) {
        super(message);
    }
}

export function refuse(code: string, message: string): never {
    throw new DeskError(422, code, message);
}

export function conflict(code: string, message: string): never {
    throw new DeskError(409, code, message);
}

export function missing(code: string, message: string): never {
    throw new DeskError(404, code, message);
}

export function authorize(actor: Actor, ...roles: Role[]): void {
    if (!roles.includes(actor.role)) {
        throw new DeskError(403, 'role', '该岗位无权办理');
    }
}

export function find<T>(index: Record<string, T>, id: string, name: string): T {
    if (!Object.hasOwn(index, id)) {
        return missing('missing_' + name, '找不到记录 ' + id);
    }
    return index[id];
}

export function insert<T>(index: Record<string, T>, id: string, value: T): T {
    if (Object.hasOwn(index, id)) {
        conflict('identifier_used', '编号已经使用 ' + id);
    }
    index[id] = value;
    return value;
}

export function overlapping(a: {from: Minute; to: Minute}, b: {from: Minute; to: Minute}) {
    return a.from < b.to && b.from < a.to;
}

export function active(b: Booking, now: Minute) {
    return b.status === 'enrolled' || (b.status === 'held' && now < b.expiresAt);
}

export function participants(state: State, lesson: string, now: Minute) {
    return Object.values(state.bookings).filter(value => value.lesson === lesson && active(value, now));
}

export function expectRevision(actual: number, expected: number) {
    if (actual !== expected) {
        conflict('revision', '资料已有更新，请重新读取');
    }
}

export function addAmounts<T>(values: T[], value: (item: T) => number) {
    return values.reduce((total, row) => total + value(row), 0);
}

export function rounded(amount: number, bps: number) {
    return Math.floor((amount * bps + 5000) / 10000);
}

export function same<T>(value: T[]): T[] {
    return [...new Set(value)];
}

export interface Clock {
    now(): Minute;
}

export const actualClock: Clock = {
    now() { return Math.floor(Date.now() / 60000); },
};

export function interval(from: Minute, to: Minute) {
    if (to <= from) {
        refuse('window', '结束时间须晚于开始时间');
    }
    return { from, to };
}
