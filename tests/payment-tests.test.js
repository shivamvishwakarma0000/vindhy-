const test = require('node:test');
const assert = require('node:assert/strict');
const { createGasTestEnv } = require('./gas-mock');

test('TEST 8 & TEST 9: Per-session ₹200 full payment (zero due) and ₹100 partial payment (₹100 due)', () => {
  const env = createGasTestEnv();
  const p1 = env.apiRegisterPatient({
    patientName: 'Full Pay Patient',
    phoneNumber: '9811100001',
    age: 30,
    primaryReason: 'Back strain',
    feeType: 'Per-session',
    agreedFee: 200
  }).data.patient.Patient_ID;

  const fullRes = env.apiMarkAttendance({
    patientId: p1,
    visitDate: '2026-12-01',
    status: 'Present',
    isWalkIn: true,
    paymentAction: 'paid',
    paymentAmount: 200,
    paymentMode: 'Cash',
    idempotencyKey: 'T8_FULL'
  });
  assert.equal(fullRes.ok, true);
  assert.equal(fullRes.data.charge.Charge_Status, 'Paid');
  assert.equal(fullRes.data.financialSummary.outstandingDues, 0);

  const p2 = env.apiRegisterPatient({
    patientName: 'Partial Pay Patient',
    phoneNumber: '9811100002',
    age: 40,
    primaryReason: 'Neck spasm',
    feeType: 'Per-session',
    agreedFee: 200
  }).data.patient.Patient_ID;

  const partRes = env.apiMarkAttendance({
    patientId: p2,
    visitDate: '2026-12-01',
    status: 'Present',
    isWalkIn: true,
    paymentAction: 'paid',
    paymentAmount: 100,
    paymentMode: 'UPI',
    idempotencyKey: 'T9_PARTIAL'
  });
  assert.equal(partRes.ok, true);
  assert.equal(partRes.data.charge.Charge_Status, 'Partially Paid');
  assert.equal(partRes.data.charge.Remaining_Due, 100);
  assert.equal(partRes.data.financialSummary.outstandingDues, 100);
});

test('TEST 10 & TEST 11: Advance deposit ₹1,000 -> ₹200 session leaves ₹800; Absent visit leaves ₹800 unchanged', () => {
  const env = createGasTestEnv();
  const pid = env.apiRegisterPatient({
    patientName: 'Advance Patient',
    phoneNumber: '9811100003',
    age: 36,
    primaryReason: 'Post-fracture rehab',
    feeType: 'Advance/Package',
    agreedFee: 200
  }).data.patient.Patient_ID;

  const dep = env.apiRecordPayment({
    patientId: pid,
    transactionType: 'Advance Deposit',
    paymentMode: 'UPI',
    amount: 1000,
    transactionDate: '2026-12-01',
    notes: 'Initial advance',
    idempotencyKey: 'T10_DEP'
  });
  assert.equal(dep.ok, true);
  assert.equal(dep.data.financialSummary.availableAdvance, 1000);

  // Complete 1 eligible ₹200 session -> remaining advance must be ₹800
  const vis1 = env.apiMarkAttendance({
    patientId: pid,
    visitDate: '2026-12-01',
    status: 'Present',
    isWalkIn: true
  });
  assert.equal(vis1.ok, true);
  assert.equal(vis1.data.advanceApplied, 200);
  assert.equal(vis1.data.charge.Charge_Status, 'Paid');
  assert.equal(vis1.data.financialSummary.availableAdvance, 800);
  assert.equal(vis1.data.financialSummary.outstandingDues, 0);

  // Mark patient Absent on next day -> advance balance must stay ₹800
  const abs = env.apiMarkAttendance({
    patientId: pid,
    visitDate: '2026-12-02',
    status: 'Absent',
    isWalkIn: true,
    absenceReason: 'Fever'
  });
  assert.equal(abs.ok, true);
  assert.equal(abs.data.financialSummary.availableAdvance, 800);
});

test('TEST 12: Pay an existing outstanding due -> due decreases accurately', () => {
  const env = createGasTestEnv();
  const pid = env.apiRegisterPatient({
    patientName: 'Due Settlement Patient',
    phoneNumber: '9811100004',
    age: 48,
    primaryReason: 'Frozen shoulder',
    feeType: 'Per-session',
    agreedFee: 250
  }).data.patient.Patient_ID;

  // Unpaid session 1 (₹250) + session 2 (₹250) = ₹500 due
  env.apiMarkAttendance({ patientId: pid, visitDate: '2026-12-01', status: 'Present', isWalkIn: true, paymentAction: 'unpaid', unpaidReason: 'Forgot money' });
  env.apiMarkAttendance({ patientId: pid, visitDate: '2026-12-02', status: 'Present', isWalkIn: true, paymentAction: 'unpaid', unpaidReason: 'Will pay tomorrow' });

  let prof = env.apiGetPatientProfile(pid).data;
  assert.equal(prof.financialSummary.outstandingDues, 500);

  // Pay ₹350 -> should settle charge 1 (₹250) and ₹100 of charge 2, leaving ₹150 due
  const payRes = env.apiRecordPayment({
    patientId: pid,
    transactionType: 'Payment',
    paymentMode: 'Cash',
    amount: 350,
    transactionDate: '2026-12-03',
    idempotencyKey: 'T12_SETTLE'
  });
  assert.equal(payRes.ok, true);
  assert.equal(payRes.data.financialSummary.outstandingDues, 150);
  assert.equal(payRes.data.financialSummary.totalDirectPayments, 350);
});

test('TEST 13: Monthly charge uniqueness across repeated visits & instalment support', () => {
  const env = createGasTestEnv();
  const pid = env.apiRegisterPatient({
    patientName: 'Monthly Patient',
    phoneNumber: '9811100005',
    age: 52,
    primaryReason: 'Stroke rehab',
    feeType: 'Monthly',
    agreedFee: 4000
  }).data.patient.Patient_ID;

  // Attend 3 times in December 2026
  env.apiMarkAttendance({ patientId: pid, visitDate: '2026-12-01', status: 'Present', isWalkIn: true });
  env.apiMarkAttendance({ patientId: pid, visitDate: '2026-12-03', status: 'Present', isWalkIn: true });
  env.apiMarkAttendance({ patientId: pid, visitDate: '2026-12-05', status: 'Present', isWalkIn: true });

  const charges = env.Database.readSheetObjects('Charges').filter(c => c.Patient_ID === pid && c.Charge_Type === 'Monthly');
  assert.equal(charges.length, 1);
  assert.equal(charges[0].Net_Amount, 4000);
  assert.equal(charges[0].Billing_Period, '2026-12');

  // Calling ensureMonthlyCharge explicitly also does not duplicate
  const dupMonthly = env.apiCreateMonthlyCharge({ patientId: pid, billingPeriod: '2026-12' });
  assert.equal(dupMonthly.ok, true);
  assert.equal(dupMonthly.data.created, false);

  // Pay in two instalments (₹2500 + ₹1500)
  env.apiRecordPayment({ patientId: pid, transactionType: 'Payment', paymentMode: 'UPI', amount: 2500, transactionDate: '2026-12-05', idempotencyKey: 'M_1' });
  const m2 = env.apiRecordPayment({ patientId: pid, transactionType: 'Payment', paymentMode: 'Cash', amount: 1500, transactionDate: '2026-12-10', idempotencyKey: 'M_2' });
  assert.equal(m2.data.financialSummary.outstandingDues, 0);
});

test('TEST 16: Duplicate payment submission with same idempotencyKey is prevented', () => {
  const env = createGasTestEnv();
  const pid = env.apiRegisterPatient({
    patientName: 'Idemp Patient',
    phoneNumber: '9811100006',
    age: 25,
    primaryReason: 'Sports injury',
    feeType: 'Per-session',
    agreedFee: 300
  }).data.patient.Patient_ID;

  env.apiMarkAttendance({ patientId: pid, visitDate: '2026-12-01', status: 'Present', isWalkIn: true });

  const first = env.apiRecordPayment({
    patientId: pid,
    transactionType: 'Payment',
    paymentMode: 'UPI',
    amount: 300,
    transactionDate: '2026-12-01',
    idempotencyKey: 'DOUBLE_CLICK_KEY_1'
  });
  assert.equal(first.ok, true);
  assert.equal(first.data.duplicatePrevented, false);

  const second = env.apiRecordPayment({
    patientId: pid,
    transactionType: 'Payment',
    paymentMode: 'UPI',
    amount: 300,
    transactionDate: '2026-12-01',
    idempotencyKey: 'DOUBLE_CLICK_KEY_1'
  });
  assert.equal(second.ok, true);
  assert.equal(second.data.duplicatePrevented, true);

  const txRows = env.Database.readSheetObjects('Payments').filter(p => p.Patient_ID === pid);
  assert.equal(txRows.length, 1);
});

test('Session Package tracking & decimal precision checks', () => {
  const env = createGasTestEnv();
  const pid = env.apiRegisterPatient({
    patientName: 'Package Patient',
    phoneNumber: '9811100007',
    age: 44,
    primaryReason: 'Disc bulge',
    feeType: 'Advance/Package',
    agreedFee: 200
  }).data.patient.Patient_ID;

  const pkg = env.apiCreateSessionPackage({
    patientId: pid,
    packageName: '5-Session Rehab',
    totalSessions: 5,
    packageAmount: 900.50,
    amountPaidNow: 500.25,
    paymentMode: 'Card',
    startDate: '2026-12-01',
    idempotencyKey: 'PKG_1'
  });
  assert.equal(pkg.ok, true);
  assert.equal(pkg.data.pkg.Sessions_Remaining, 5);
  assert.equal(pkg.data.charge.Remaining_Due, 400.25);

  // Attend 1 session -> package decrements to 4 remaining, no extra per-session charge created
  const att = env.apiMarkAttendance({ patientId: pid, visitDate: '2026-12-01', status: 'Present', isWalkIn: true });
  assert.equal(att.ok, true);
  assert.equal(att.data.packageUsed.Sessions_Remaining, 4);
  assert.equal(att.data.charge, null);

  // Update package sessions/notes/status via CRUD edit
  const pkgEdit = env.apiUpdateSessionPackage(pkg.data.pkg.Package_ID, {
    packageName: '5-Session Rehab Updated',
    sessionsUsed: 2,
    notes: 'Manual session sync'
  });
  assert.equal(pkgEdit.ok, true);
  assert.equal(pkgEdit.data.Sessions_Remaining, 3);
});

test('CRUD operations: custom charge, charge discount/cancel, void payment, and treatment record edit', () => {
  const env = createGasTestEnv();
  const pid = env.apiRegisterPatient({
    patientName: 'CRUD Patient',
    phoneNumber: '9811100099',
    age: 37,
    primaryReason: 'Cervical pain',
    feeType: 'Per-session',
    agreedFee: 200
  }).data.patient.Patient_ID;

  // Create custom charge
  const chg = env.apiCreateCustomCharge({
    patientId: pid,
    chargeType: 'Other agreed fee',
    chargeDate: '2026-12-02',
    grossAmount: 500,
    discount: 50,
    description: 'Home visit assessment'
  });
  assert.equal(chg.ok, true);
  assert.equal(chg.data.Net_Amount, 450);

  // Adjust charge discount
  const adj = env.apiAdjustCharge(chg.data.Charge_ID, {
    actionType: 'discount',
    grossAmount: 500,
    discount: 100,
    reason: 'Senior citizen discount'
  });
  assert.equal(adj.ok, true);
  assert.equal(adj.data.Remaining_Due, 400);

  // Pay ₹400 then void payment traceably
  const pay = env.apiRecordPayment({
    patientId: pid,
    transactionType: 'Payment',
    paymentMode: 'UPI',
    amount: 400,
    transactionDate: '2026-12-02',
    idempotencyKey: 'CRUD_PAY_1'
  });
  assert.equal(pay.ok, true);
  assert.equal(pay.data.financialSummary.outstandingDues, 0);

  const voidRes = env.apiVoidPayment(pay.data.transaction.Transaction_ID, 'Wrongly recorded against this patient');
  assert.equal(voidRes.ok, true);
  assert.equal(voidRes.data.transaction.Correction_Status, 'Voided');
  assert.equal(voidRes.data.financialSummary.outstandingDues, 400);

  // Create & edit treatment record
  const trCreate = env.apiSaveTreatmentRecord({
    patientId: pid,
    recordDate: '2026-12-02',
    treatmentProvided: 'IFT 15 mins',
    exerciseNotes: 'Chin tucks 3x10',
    progressNotes: 'Mild relief'
  });
  assert.equal(trCreate.ok, true);

  const trEdit = env.apiSaveTreatmentRecord({
    patientId: pid,
    treatmentRecordId: trCreate.data.Treatment_Record_ID,
    recordDate: '2026-12-02',
    treatmentProvided: 'IFT 15 mins + Ultrasound',
    exerciseNotes: 'Chin tucks + scapular retraction',
    progressNotes: 'Good improvement'
  });
  assert.equal(trEdit.ok, true);
  assert.equal(trEdit.data.Treatment_Provided, 'IFT 15 mins + Ultrasound');
});

test('Payments overview: Monthly summary & multi-day mode breakdown (UPI, Cash, Card)', () => {
  const env = createGasTestEnv();
  const pid = env.apiRegisterPatient({
    patientName: 'Mode Filter Patient',
    phoneNumber: '9811100088',
    age: 35,
    primaryReason: 'Shoulder rehab',
    feeType: 'Per-session',
    agreedFee: 300
  }).data.patient.Patient_ID;

  env.apiRecordPayment({ patientId: pid, transactionType: 'Advance Deposit', amount: 500, paymentMode: 'UPI', transactionDate: '2026-12-01', idempotencyKey: 'M_UPI' });
  env.apiRecordPayment({ patientId: pid, transactionType: 'Advance Deposit', amount: 300, paymentMode: 'Cash', transactionDate: '2026-11-28', idempotencyKey: 'M_CASH' });
  env.apiRecordPayment({ patientId: pid, transactionType: 'Advance Deposit', amount: 200, paymentMode: 'Card', transactionDate: '2026-11-10', idempotencyKey: 'M_OLD_CARD' });

  const overview = env.apiGetPaymentsOverview({ month: '2026-12', days: 10, endDate: '2026-12-02' });
  assert.equal(overview.ok, true);
  assert.equal(overview.data.monthSummary.totalEarning, 500);
  assert.equal(overview.data.monthSummary.modeBreakdown.UPI, 500);
  assert.equal(overview.data.periodSummary.startDate, '2026-11-23');
  assert.equal(overview.data.periodSummary.totalEarning, 800);
  assert.equal(overview.data.periodSummary.modeBreakdown.UPI, 500);
  assert.equal(overview.data.periodSummary.modeBreakdown.Cash, 300);
  assert.equal(overview.data.periodSummary.modeBreakdown.Card, 0);
});
