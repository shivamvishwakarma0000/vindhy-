const test = require('node:test');
const assert = require('node:assert/strict');
const { createGasTestEnv } = require('./gas-mock');

test('TEST 3, 4, 5: New vs Existing patient classification based on actual attended visits', () => {
  const env = createGasTestEnv();

  // Patient A registers on 2026-12-01 and attends on 2026-12-01 -> New patient
  const regA = env.apiRegisterPatient({
    patientName: 'Patient A',
    phoneNumber: '9800000001',
    age: 30,
    registrationDate: '2026-12-01',
    nextFollowupDate: '2026-12-01',
    primaryReason: 'Neck pain',
    feeType: 'Per-session',
    agreedFee: 200
  });
  const idA = regA.data.patient.Patient_ID;

  // Patient B registers on 2026-11-10, attended previously on 2026-11-10, attends again on 2026-12-01 -> Existing patient
  const regB = env.apiRegisterPatient({
    patientName: 'Patient B',
    phoneNumber: '9800000002',
    age: 45,
    registrationDate: '2026-11-10',
    primaryReason: 'Knee rehab',
    feeType: 'Per-session',
    agreedFee: 200
  });
  const idB = regB.data.patient.Patient_ID;
  env.apiMarkAttendance({
    patientId: idB,
    visitDate: '2026-11-10',
    status: 'Present',
    isWalkIn: true
  });

  // Patient C registers on 2026-12-01 but does NOT attend -> NOT counted as new attending patient
  env.apiRegisterPatient({
    patientName: 'Patient C',
    phoneNumber: '9800000003',
    age: 28,
    registrationDate: '2026-12-01',
    nextFollowupDate: '2026-12-01',
    primaryReason: 'Shoulder stiffness',
    feeType: 'Per-session',
    agreedFee: 200
  });

  // Before Patient A or C attend on 2026-12-01, newPatientsToday should be 0!
  let dash = env.apiGetDashboard('2026-12-01').data;
  assert.equal(dash.newPatientsToday, 0);
  assert.equal(dash.existingPatientsToday, 0);
  assert.equal(dash.pendingAttendance, 3); // All Active patients (A, B, C) visible on Daily Attendance

  // Now mark Patient A Present on 2026-12-01 -> New patient count increases to 1
  const attA = env.apiMarkAttendance({
    patientId: idA,
    appointmentId: regA.data.appointment.Appointment_ID,
    visitDate: '2026-12-01',
    status: 'Present',
    isUpdatingPending: true
  });
  assert.equal(attA.data.attendance.Visit_Type, 'New');
  assert.equal(attA.data.attendance.Session_Number, 1);

  dash = env.apiGetDashboard('2026-12-01').data;
  assert.equal(dash.newPatientsToday, 1);
  assert.equal(dash.existingPatientsToday, 0);

  // Now mark Patient B Present on 2026-12-01 -> Existing patient count increases to 1
  const attB = env.apiMarkAttendance({
    patientId: idB,
    visitDate: '2026-12-01',
    status: 'Present',
    isWalkIn: true
  });
  assert.equal(attB.data.attendance.Visit_Type, 'Existing');
  assert.equal(attB.data.attendance.Session_Number, 2);

  dash = env.apiGetDashboard('2026-12-01').data;
  assert.equal(dash.newPatientsToday, 1);
  assert.equal(dash.existingPatientsToday, 1);
  assert.equal(dash.presentToday, 2);
  assert.equal(dash.pendingAttendance, 1); // Patient C still pending
});

test('TEST 6: Mark an appointment absent -> no automatic charge & First_Visit_Date stays blank', () => {
  const env = createGasTestEnv();
  const reg = env.apiRegisterPatient({
    patientName: 'Absent Patient',
    phoneNumber: '9800000010',
    age: 38,
    registrationDate: '2026-12-01',
    nextFollowupDate: '2026-12-01',
    primaryReason: 'Back pain',
    feeType: 'Per-session',
    agreedFee: 250
  });

  const absRes = env.apiMarkAttendance({
    patientId: reg.data.patient.Patient_ID,
    appointmentId: reg.data.appointment.Appointment_ID,
    visitDate: '2026-12-01',
    status: 'Absent',
    absenceReason: 'Travelling',
    isUpdatingPending: true
  });
  assert.equal(absRes.ok, true);
  assert.equal(absRes.data.charge, null);
  assert.equal(absRes.data.financialSummary.totalCharges, 0);
  assert.equal(absRes.data.financialSummary.outstandingDues, 0);

  const prof = env.apiGetPatientProfile(reg.data.patient.Patient_ID).data;
  assert.equal(prof.patient.First_Visit_Date, '');
  assert.equal(prof.sessionStats.completedSessions, 0);
  assert.equal(prof.sessionStats.absentCount, 1);
});

test('TEST 7: Schedule a follow-up for tomorrow & reschedule preserving history', () => {
  const env = createGasTestEnv();
  const today = env.Validation.todayIST();
  const tomorrow = env.Validation.addDaysIST(today, 1);
  const dayAfter = env.Validation.addDaysIST(today, 2);

  const reg = env.apiRegisterPatient({
    patientName: 'Followup Patient',
    phoneNumber: '9800000020',
    age: 41,
    primaryReason: 'Tennis elbow',
    feeType: 'Per-session',
    agreedFee: 200
  });
  const pid = reg.data.patient.Patient_ID;

  // Mark present today and schedule follow-up for tomorrow
  env.apiMarkAttendance({
    patientId: pid,
    visitDate: today,
    status: 'Present',
    isWalkIn: true,
    nextFollowupDate: tomorrow
  });

  const fu = env.apiGetFollowups(today).data;
  assert.equal(fu.tomorrow.length, 1);
  assert.equal(fu.tomorrow[0].Patient_ID, pid);

  // Reschedule tomorrow's appointment to dayAfter -> preserves historical appointment
  const appId = fu.tomorrow[0].Appointment_ID;
  const resched = env.apiRescheduleAppointment(appId, dayAfter, 'Patient requested shift');
  assert.equal(resched.ok, true);

  const allApps = env.Database.readSheetObjects('Appointments').filter(a => a.Patient_ID === pid);
  const oldApp = allApps.find(a => a.Appointment_ID === appId);
  assert.equal(oldApp.Appointment_Status, 'Rescheduled');

  const fuAfter = env.apiGetFollowups(today).data;
  assert.equal(fuAfter.tomorrow.length, 0);
  assert.equal(fuAfter.upcoming.some(u => u.Patient_ID === pid && u.Appointment_Date === dayAfter), true);
});

test('TEST 17 & Duplicate Attendance Guard: Correct attendance with audit trace and recalculate', () => {
  const env = createGasTestEnv();
  const reg = env.apiRegisterPatient({
    patientName: 'Correction Patient',
    phoneNumber: '9800000030',
    age: 33,
    primaryReason: 'Post-op knee',
    feeType: 'Per-session',
    agreedFee: 200
  });
  const pid = reg.data.patient.Patient_ID;

  const att = env.apiMarkAttendance({
    patientId: pid,
    visitDate: '2026-12-01',
    status: 'Present',
    isWalkIn: true
  });
  const attId = att.data.attendance.Attendance_ID;

  // Accidental duplicate attendance on same day is prevented cleanly without creating a second row
  const dupAtt = env.apiMarkAttendance({
    patientId: pid,
    visitDate: '2026-12-01',
    status: 'Present'
  });
  assert.equal(dupAtt.ok, true);
  assert.equal(dupAtt.data.duplicatePrevented, true);
  assert.equal(env.Database.readSheetObjects('Attendance').filter(a => a.Patient_ID === pid).length, 1);

  // Correct Present -> Absent with mandatory reason
  const noReason = env.apiCorrectAttendance(attId, 'Absent', '');
  assert.equal(noReason.ok, false);

  const corr = env.apiCorrectAttendance(attId, 'Absent', 'Marked wrong patient by mistake');
  assert.equal(corr.ok, true);
  assert.equal(corr.data.attendance.Attendance_Status, 'Absent');
  assert.equal(corr.data.attendance.Correction_Reason, 'Marked wrong patient by mistake');
  assert.equal(corr.data.visitMetrics.firstVisitDate, '');
  assert.equal(corr.data.financialSummary.outstandingDues, 0);

  const audits = env.Database.readSheetObjects('Audit_Logs');
  assert.equal(audits.some(a => a.Action === 'CORRECT_ATTENDANCE' && a.Entity_ID === attId), true);
});

test('End-of-Day Summary: registered today, auto-close pending after cutoff, and Completed/Dropped outcomes', () => {
  const env = createGasTestEnv();
  const today = env.Validation.todayIST();
  const pastDate = env.Validation.addDaysIST(today, -1);

  const r1 = env.apiRegisterPatient({
    patientName: 'Morning Walkin',
    phoneNumber: '9822200011',
    age: 34,
    primaryReason: 'Neck stiffness',
    feeType: 'Per-session',
    agreedFee: 250,
    nextFollowupDate: pastDate
  });
  const p1 = r1.data.patient.Patient_ID;

  const r2 = env.apiRegisterPatient({
    patientName: 'No-Show Scheduled',
    phoneNumber: '9822200022',
    age: 46,
    primaryReason: 'Knee pain',
    feeType: 'Per-session',
    agreedFee: 200,
    nextFollowupDate: pastDate
  });
  const p2 = r2.data.patient.Patient_ID;

  // Registered today (no appointment today)
  const rToday = env.apiRegisterPatient({
    patientName: 'Registered Today Patient',
    phoneNumber: '9822200033',
    age: 29,
    primaryReason: 'Back pain',
    feeType: 'Per-session',
    agreedFee: 200
  });
  const p3 = rToday.data.patient.Patient_ID;

  // Mark p1's appointment Present on pastDate, leave p2 Pending -> End of Day with autoCloseIfPastCutoff marks p2 Absent automatically
  env.apiMarkAttendance({
    patientId: p1,
    appointmentId: r1.data.appointment.Appointment_ID,
    visitDate: pastDate,
    status: 'Present',
    isWalkIn: false,
    paymentAction: 'paid',
    paymentAmount: 250,
    paymentMode: 'UPI'
  });
  const eodPast = env.apiGetEndOfDaySummary(pastDate, true);
  assert.equal(eodPast.ok, true);
  assert.equal(eodPast.data.autoClosedCount, 1);
  assert.equal(eodPast.data.counts.present, 1);
  assert.equal(eodPast.data.counts.absent, 1);
  assert.equal(eodPast.data.counts.pending, 0);
  assert.equal(eodPast.data.financials.upi, 250);

  // Registered today count includes p1, p2, p3
  const eodToday = env.apiGetEndOfDaySummary(today, false);
  assert.equal(eodToday.ok, true);
  assert.equal(eodToday.data.counts.registeredToday, 3);
  assert.equal(eodToday.data.registeredPatients.some(p => p.Patient_ID === p3), true);

  // Patient outcome updates: Completed & Dropped
  const markComp = env.apiUpdatePatient(p1, { patientStatus: 'Completed' });
  assert.equal(markComp.ok, true);
  assert.equal(markComp.data.Patient_Status, 'Completed');

  const markDrop = env.apiUpdatePatient(p2, { patientStatus: 'Dropped' });
  assert.equal(markDrop.ok, true);
  assert.equal(markDrop.data.Patient_Status, 'Dropped');
});
