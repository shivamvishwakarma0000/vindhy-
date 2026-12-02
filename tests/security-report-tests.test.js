const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createGasTestEnv } = require('./gas-mock');

test('TEST 14: Historical date reports & monthly report separation of collections, charges, advances, and refunds', () => {
  const env = createGasTestEnv();

  const p1 = env.apiRegisterPatient({
    patientName: 'Hist Patient 1',
    phoneNumber: '9822200001',
    age: 29,
    registrationDate: '2026-11-15',
    primaryReason: 'Wrist pain',
    feeType: 'Per-session',
    agreedFee: 200
  }).data.patient.Patient_ID;

  const p2 = env.apiRegisterPatient({
    patientName: 'Hist Patient 2',
    phoneNumber: '9822200002',
    age: 55,
    registrationDate: '2026-11-15',
    primaryReason: 'Knee pain',
    feeType: 'Advance/Package',
    agreedFee: 200
  }).data.patient.Patient_ID;

  // On 2026-11-15: p1 pays ₹200 cash; p2 deposits ₹1000 UPI advance and attends ₹200 session
  env.apiMarkAttendance({
    patientId: p1,
    visitDate: '2026-11-15',
    status: 'Present',
    isWalkIn: true,
    paymentAction: 'paid',
    paymentAmount: 200,
    paymentMode: 'Cash',
    idempotencyKey: 'H_1'
  });
  env.apiRecordPayment({
    patientId: p2,
    transactionType: 'Advance Deposit',
    paymentMode: 'UPI',
    amount: 1000,
    transactionDate: '2026-11-15',
    idempotencyKey: 'H_2'
  });
  env.apiMarkAttendance({
    patientId: p2,
    visitDate: '2026-11-15',
    status: 'Present',
    isWalkIn: true
  });

  // On 2026-11-16: p1 attends without paying -> ₹200 new due
  env.apiMarkAttendance({
    patientId: p1,
    visitDate: '2026-11-16',
    status: 'Present',
    isWalkIn: true,
    paymentAction: 'unpaid',
    unpaidReason: 'Will pay tomorrow'
  });

  // Historical daily report for 2026-11-15
  const rep15 = env.apiGetDailyReport('2026-11-15').data;
  assert.equal(rep15.counts.present, 2);
  assert.equal(rep15.counts.newPatients, 2);
  assert.equal(rep15.financials.totalCollected, 1200);
  assert.equal(rep15.financials.directPaymentsCollected, 200);
  assert.equal(rep15.financials.advanceDepositsCollected, 1000);
  assert.equal(rep15.financials.totalChargesGenerated, 400);
  assert.equal(rep15.financials.paymentModesBreakdown.Cash, 200);
  assert.equal(rep15.financials.paymentModesBreakdown.UPI, 1000);

  // Historical daily report for 2026-11-16
  const rep16 = env.apiGetDailyReport('2026-11-16').data;
  assert.equal(rep16.counts.present, 1);
  assert.equal(rep16.counts.existingPatients, 1);
  assert.equal(rep16.financials.totalCollected, 0);
  assert.equal(rep16.financials.totalChargesGenerated, 200);
  assert.equal(rep16.financials.newDues, 200);

  // Monthly report for 2026-11
  const mRep = env.apiGetMonthlyReport({ yearMonth: '2026-11' }).data;
  assert.equal(mRep.attendance.totalVisits, 3);
  assert.equal(mRep.attendance.uniquePatients, 2);
  assert.equal(mRep.financials.moneyCollected, 1200);
  assert.equal(mRep.financials.advanceDeposits, 1000);
  assert.equal(mRep.financials.chargesGenerated, 600);
  assert.equal(mRep.financials.outstandingReceivablesInPeriod, 200);
});

test('TEST 18: Mobile responsiveness & required UI design tokens present in HTML/CSS', () => {
  const styles = fs.readFileSync(path.join(__dirname, '..', 'src', 'Styles.html'), 'utf8');
  const index = fs.readFileSync(path.join(__dirname, '..', 'src', 'Index.html'), 'utf8');
  assert.match(styles, /@media \(max-width: 900px\)/);
  assert.match(styles, /\.mobile-bottom-nav/);
  assert.match(styles, /\.mobile-cards/);
  assert.match(styles, /#142B45/);
  assert.match(styles, /#168C89/);
  assert.match(index, /mobile-bottom-nav/);
  assert.match(index, /globalSearchInput/);
});

test('TEST 19: Unauthorized user & Staff RBAC enforcement on backend', () => {
  const env = createGasTestEnv();
  // Configure staff & admin emails
  env.apiSaveSettings({
    admin_emails: 'admin@vindhyclinic.com',
    staff_emails: 'reception@vindhyclinic.com',
    staff_can_view_clinical_notes: 'false',
    staff_can_refund: 'false',
    staff_can_correct_attendance: 'false'
  });

  // Register a patient as Admin with clinical diagnosis
  const reg = env.apiRegisterPatient({
    patientName: 'Confidential Patient',
    phoneNumber: '9833300001',
    age: 39,
    primaryReason: 'Lower back pain',
    diagnosis: 'L4-L5 disc herniation',
    treatmentPlan: 'McKenzie extension protocol',
    feeType: 'Per-session',
    agreedFee: 200
  });
  const pid = reg.data.patient.Patient_ID;

  // Switch session to unauthorized user -> access denied!
  env.__setActiveUserEmail('intruder@gmail.com');
  const unauthDash = env.apiGetDashboard('2026-12-01');
  assert.equal(unauthDash.ok, false);
  assert.match(unauthDash.error, /Access denied/i);

  const unauthReg = env.apiRegisterPatient({ patientName: 'X', age: 20, primaryReason: 'Y' });
  assert.equal(unauthReg.ok, false);

  // Switch session to Staff -> allowed to view patient & mark attendance,
  // but clinical notes redacted & admin-only actions (settings/backup/refund) denied!
  env.__setActiveUserEmail('reception@vindhyclinic.com');
  const staffProfile = env.apiGetPatientProfile(pid);
  assert.equal(staffProfile.ok, true);
  assert.equal(staffProfile.data.patient.Diagnosis, '[Restricted]');

  const staffSettingsWrite = env.apiSaveSettings({ default_session_fee: '500' });
  assert.equal(staffSettingsWrite.ok, false);
  assert.match(staffSettingsWrite.error, /Access denied/i);

  const staffBackup = env.apiRunManualBackup();
  assert.equal(staffBackup.ok, false);
  assert.match(staffBackup.error, /Access denied/i);

  // Switch back to Admin and test backup retention
  env.__setActiveUserEmail('admin@vindhyclinic.com');
  env.apiSaveSettings({ backup_retention_count: '2' });
  env.apiRunManualBackup();
  env.apiRunManualBackup();
  env.apiRunManualBackup();
  const activeBackups = env.__getBackupFiles().filter(f => !f._trashed);
  assert.equal(activeBackups.length, 2);
});

test('Clinic Password Gate (default: vindhy) for ANYONE_ANONYMOUS web access & no password leak', () => {
  const env = createGasTestEnv();
  // Simulate anonymous web visitor (activeEmail = '')
  env.__setActiveUserEmail('');

  // Locked initially without token
  const lockCheck = env.apiCheckLockStatus('', null);
  assert.equal(lockCheck.ok, true);
  assert.equal(lockCheck.data.locked, true);

  // Direct API call or apiRpc without token MUST be rejected
  const blockedRpc = env.apiRpc('', 'apiGetDashboard', ['2026-12-01']);
  assert.equal(blockedRpc.ok, false);
  assert.match(blockedRpc.error, /AUTH_REQUIRED/i);

  const blockedDirect = env.apiGetDashboard('2026-12-01');
  assert.equal(blockedDirect.ok, false);
  assert.match(blockedDirect.error, /AUTH_REQUIRED/i);

  // Wrong password rejected
  const wrongUnlock = env.apiUnlockClinic('wrongpass', null);
  assert.equal(wrongUnlock.ok, false);

  // Default password 'vindhy' unlocks and returns bootstrapData without exposing password
  const unlock = env.apiUnlockClinic('vindhy', null);
  assert.equal(unlock.ok, true);
  assert.ok(unlock.data.token);
  assert.equal(unlock.data.bootstrapData.settings.clinic_access_password, undefined);

  // Subsequent apiRpc with valid token succeeds
  const allowedRpc = env.apiRpc(unlock.data.token, 'apiGetDashboard', ['2026-12-01']);
  assert.equal(allowedRpc.ok, true);
  assert.equal(allowedRpc.data.date, '2026-12-01');

  // Cookie-free doPost JSON bridge enforces same password gate & token auth
  const postBlocked = JSON.parse(env.doPost({
    postData: { contents: JSON.stringify({ fn: 'apiRpc', args: ['', 'apiGetDashboard', ['2026-12-01']] }) }
  }).getContent());
  assert.equal(postBlocked.ok, false);
  assert.match(postBlocked.error, /AUTH_REQUIRED/i);

  const postUnlocked = JSON.parse(env.doPost({
    postData: { contents: JSON.stringify({ fn: 'apiUnlockClinic', args: ['vindhy', null] }) }
  }).getContent());
  assert.equal(postUnlocked.ok, true);
  assert.ok(postUnlocked.data.token);

  // Logged-in Google user (different email) with clinic password works when email allowlist is blank
  env.__setActiveUserEmail('staff.other@gmail.com');
  const postOtherEmail = JSON.parse(env.doPost({
    postData: { contents: JSON.stringify({ fn: 'apiRpc', args: [postUnlocked.data.token, 'apiGetDashboard', ['2026-12-01']] }) }
  }).getContent());
  assert.equal(postOtherEmail.ok, true);

  // Fast unlock defers heavy snapshot & still verifies password cleanly
  env.__setActiveUserEmail('');
  const fastUnlock = env.apiUnlockClinic('vindhy', null, true);
  assert.equal(fastUnlock.ok, true);
  assert.equal(fastUnlock.data.bootstrapData.fastDeferred, true);
  assert.equal(fastUnlock.data.bootstrapData.snapshot, null);
  assert.equal(fastUnlock.data.bootstrapData.settings.clinic_access_password, undefined);

  // Changing clinic password revokes previously issued persistent device tokens
  const savePw = env.apiRpc(fastUnlock.data.token, 'apiSaveSettings', [{ clinic_access_password: 'newpass99' }]);
  assert.equal(savePw.ok, true);

  env.__setActiveUserEmail('');
  const oldTokenCheck = env.apiCheckLockStatus(fastUnlock.data.token, null, true);
  assert.equal(oldTokenCheck.ok, true);
  assert.equal(oldTokenCheck.data.locked, true);
});
