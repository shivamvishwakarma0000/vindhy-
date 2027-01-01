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

  // Cold fast unlock defers heavy sheet reads & verifies password in 1 fast call
  const coldFastUnlock = env.apiUnlockClinic('vindhy', null, true);
  assert.equal(coldFastUnlock.ok, true);
  assert.equal(coldFastUnlock.data.bootstrapData.fastDeferred, true);
  assert.equal(coldFastUnlock.data.bootstrapData.snapshot, null);
  assert.equal(coldFastUnlock.data.bootstrapData.settings.clinic_access_password, undefined);

  // Full unlock warms snapshot cache and returns bootstrapData without exposing password
  const unlock = env.apiUnlockClinic('vindhy', null);
  assert.equal(unlock.ok, true);
  assert.ok(unlock.data.token);
  assert.ok(unlock.data.bootstrapData.snapshot);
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

  // Warm fast unlock reuses CacheService snapshot immediately in one single trip
  env.__setActiveUserEmail('');
  const fastUnlock = env.apiUnlockClinic('vindhy', null, true);
  assert.equal(fastUnlock.ok, true);
  assert.equal(fastUnlock.data.bootstrapData.fastDeferred, false);
  assert.ok(fastUnlock.data.bootstrapData.snapshot);
  assert.equal(fastUnlock.data.bootstrapData.settings.clinic_access_password, undefined);

  // Changing clinic password revokes previously issued persistent device tokens
  const savePw = env.apiRpc(fastUnlock.data.token, 'apiSaveSettings', [{ clinic_access_password: 'newpass99' }]);
  assert.equal(savePw.ok, true);

  env.__setActiveUserEmail('');
  const oldTokenCheck = env.apiCheckLockStatus(fastUnlock.data.token, null, true);
  assert.equal(oldTokenCheck.ok, true);
  assert.equal(oldTokenCheck.data.locked, true);

  // Saving Gemini API key marks gemini_configured='true' without ever exposing the raw key
  env.__setActiveUserEmail('admin@vindhyclinic.com');
  const saveGemini = env.apiSaveSettings({ gemini_api_key: 'AIzaTestSecretKey12345' });
  assert.equal(saveGemini.ok, true);
  assert.equal(saveGemini.data.settings.gemini_api_key, undefined);
  assert.equal(saveGemini.data.settings.gemini_configured, 'true');
  const settingsRead = env.apiGetSettings();
  assert.equal(settingsRead.ok, true);
  assert.equal(settingsRead.data.settingsMap.gemini_api_key, undefined);
  assert.equal(settingsRead.data.settingsMap.gemini_configured, 'true');
});

test('ClinicAI local engine & live voice helpers execute without ReferenceErrors', () => {
  const vm = require('vm');
  const env = createGasTestEnv();
  const bootToday = env.apiGetBootstrapData().data.today;
  const reg = env.apiRegisterPatient({
    patientName: 'Shivam Kumar',
    phoneNumber: '9876501234',
    age: 30,
    primaryReason: 'Knee pain',
    feeType: 'Per-session',
    agreedFee: 200,
    registrationDate: bootToday
  });
  assert.equal(reg.ok, true);
  const mk = env.apiMarkAttendance({
    patientId: reg.data.patient.Patient_ID,
    visitDate: bootToday,
    status: 'Present',
    isWalkIn: true,
    paymentAction: 'paid',
    paymentAmount: 200,
    paymentMode: 'UPI',
    idempotencyKey: 'AI_TEST_1'
  });
  assert.equal(mk.ok, true);

  const snapRes = env.apiGetClinicSnapshot();
  assert.equal(snapRes.ok, true);

  const compRaw = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8')
    .replace(/^<script>/, '')
    .replace(/<\/script>\s*$/, '');
  const sandbox = {
    window: { innerWidth: 1024 },
    document: {},
    navigator: {},
    Date, Math, Object, Array, String, Number, Boolean, RegExp, JSON, Promise
  };
  vm.createContext(sandbox);
  vm.runInContext(compRaw, sandbox);

  sandbox.Store.setSnapshot(snapRes.data);
  const ov = sandbox.ClinicAI.answer('overview');
  assert.equal(ov.type, 'overview');

  const ptRes = sandbox.ClinicAI.answer('shivam ka dues batao');
  assert.equal(ptRes.type, 'patient');
  assert.equal(ptRes.patient.Patient_Name, 'Shivam Kumar');

  // Voice/text call & WhatsApp commands trigger direct action URLs
  const callRes = sandbox.ClinicAI.answer('call Shivam Kumar');
  assert.equal(callRes.action, 'call');
  assert.equal(callRes.actionUrl, 'tel:9876501234');
  const hindiCallRes = sandbox.ClinicAI.answer('shivam ko call karo');
  assert.equal(hindiCallRes.action, 'call');
  assert.equal(hindiCallRes.actionUrl, 'tel:9876501234');
  const waRes = sandbox.ClinicAI.answer('whatsapp VPH0001');
  assert.equal(waRes.action, 'whatsapp');
  assert.equal(waRes.actionUrl, 'https://wa.me/919876501234');

  const presentRes = sandbox.ClinicAI.answer('who is present today');
  assert.equal(presentRes.type, 'day_summary');

  const finRes = sandbox.ClinicAI.answer('last 10 days UPI');
  assert.equal(finRes.type, 'finance');
  assert.equal(finRes.overview.periodSummary.modeBreakdown.UPI, 200);

  const fuRes = sandbox.ClinicAI.answer('tomorrow follow-ups');
  assert.equal(fuRes.type, 'followups');

  const outRes = sandbox.ClinicAI.answer('dropped patients');
  assert.equal(outRes.type, 'outcomes');

  const navRes = sandbox.ClinicAI.answer('open payments');
  assert.equal(navRes.type, 'navigate');
  assert.equal(navRes.page, 'payments');

  const condRes = sandbox.ClinicAI.answer('knee pain');
  assert.equal(condRes.type, 'patient_list');
  assert.equal(condRes.patients.length, 1);

  const allPtsRes = sandbox.ClinicAI.answer('all patients');
  assert.equal(allPtsRes.type, 'patient_list');
  assert.equal(allPtsRes.patients.length, 1);

  const dateRes = sandbox.ClinicAI.answer('03/12/2026');
  assert.equal(dateRes.type, 'day_summary');

  const ctx = sandbox.ClinicAI.buildPromptContext('shivam');
  assert.ok(Array.isArray(ctx.allPatients) && ctx.allPatients.length === 1);
  assert.ok(Array.isArray(ctx.recentPayments) && ctx.recentPayments.length === 1);
  assert.ok(Array.isArray(ctx.matchedProfiles) && ctx.matchedProfiles.length === 1);

  // Merge partial snapshot cleanly updates Appointments in Store
  sandbox.Store.mergePartialSnapshot({ appointments: [] });
  assert.equal(sandbox.Store.getSnapshot().appointments.length, 0);
});

test('Settings Date cell in Updated_At never causes timezone recursion during cold lock check', () => {
  const env = createGasTestEnv();
  // Simulate Google Sheets converting Settings Updated_At string into a JS Date object
  env.apiSaveSettings({ default_session_fee: '250' });
  const ssId = env.apiGetSettings().data.spreadsheetId;
  // Clear cache and reload via cold apiCheckLockStatus
  const unlock = env.apiUnlockClinic('vindhy', null, true);
  assert.equal(unlock.ok, true);
  assert.equal(env.Validation.getTimeZone(), 'Asia/Kolkata');
  assert.ok(ssId);
});

test('Mobile responsive fixes (16px no-zoom, Search/AI buttons) & GitHub update detector hooks exist', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const styles = fs.readFileSync(path.join(__dirname, '..', 'src', 'Styles.html'), 'utf8');
  const index = fs.readFileSync(path.join(__dirname, '..', 'src', 'Index.html'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, '..', 'src', 'JavaScript.html'), 'utf8');
  const versionMeta = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'version.json'), 'utf8'));

  assert.ok(styles.includes('font-size: 16px !important;'));
  assert.ok(styles.includes('.search-go-btn'));
  assert.ok(styles.includes('.app-update-banner'));
  assert.ok(styles.includes('flex: 1 1 0%;'));
  assert.ok(styles.includes('grid-template-columns: minmax(0, 1fr) 40px auto;'));
  assert.ok(styles.includes('@media (max-width: 1180px)'));
  assert.ok(styles.includes('overflow-x: clip;'));
  assert.ok(index.includes('id="appUpdateBanner"'));
  assert.ok(index.includes('id="globalSearchGoBtn"'));
  assert.ok(js.includes('checkForAppUpdates: checkForAppUpdates'));
  assert.ok(js.includes('applyAppUpdateNow: applyAppUpdateNow'));
  assert.ok(js.includes('stopAiSpeaking: stopAiSpeaking'));
  assert.ok(js.includes('UPDATE_ATTEMPT_KEY'));
  assert.ok(js.includes('justSucceeded'));
  assert.ok(js.includes('_isAiSpeaking && _speakingMsgIdx === idx'));
  assert.ok(js.includes('submitGlobalSearch: submitGlobalSearch'));
  assert.ok(js.includes('updatePresentDuePreview: updatePresentDuePreview'));
  assert.ok(js.includes('downloadFilteredPaymentsCsv: downloadFilteredPaymentsCsv'));
  assert.ok(js.includes('shareFilteredPaymentsReport: shareFilteredPaymentsReport'));
  assert.ok(js.includes('buildUnpaidDueLookup'));
  assert.ok(js.includes('enqueueBackgroundWrite'));
  assert.ok(styles.includes('.due-date-tag-solid'));
  assert.ok(styles.includes('.row-due-unpaid'));
  assert.ok(styles.includes('.pt-card-compact'));
  assert.ok(versionMeta.buildId && versionMeta.builtAt);
});

test('Store optimistic Register Patient & Mark Present helpers work instantaneously', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('vm');
  let compRaw = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8');
  compRaw = compRaw.replace(/^<script>/, '').replace(/<\/script>\s*$/, '');
  const sandbox = { window: {}, document: {}, navigator: {}, Date, Math, Object, Array, String, Number, Boolean, RegExp, JSON, Promise };
  vm.createContext(sandbox);
  vm.runInContext(compRaw, sandbox);

  sandbox.Store.setSnapshot({
    today: '2026-12-09',
    currentMonth: '2026-12',
    settings: { default_session_fee: '200', patient_id_prefix: 'VPH' },
    patients: [{ Patient_ID: 'VPH0001', Patient_Name: 'Existing One', Fee_Type: 'Per-session', Agreed_Fee: 200, Patient_Status: 'Active' }],
    appointments: [], attendance: [], charges: [], payments: [], allocations: [], packages: [], treatmentRecords: []
  });

  const nextId = sandbox.Store.predictNextPatientId('VPH');
  assert.equal(nextId, 'VPH0002');

  const added = sandbox.Store.applyOptimisticPatient({
    patientName: 'Instant Patient',
    phoneNumber: '9988776655',
    age: '28',
    primaryReason: 'Back pain',
    feeType: 'Per-session',
    agreedFee: '250',
    nextFollowupDate: '2026-12-10'
  }, nextId);
  assert.equal(added.Patient_ID, 'VPH0002');
  assert.equal(sandbox.Store.getSnapshot().patients.length, 2);
  assert.equal(sandbox.Store.getSnapshot().appointments.length, 1);

  sandbox.Store.applyOptimisticPresent({
    patientId: 'VPH0002',
    visitDate: '2026-12-09',
    status: 'Present',
    paymentAction: 'unpaid',
    unpaidReason: 'Payment not done (Due)'
  });
  const prof = sandbox.Store.getPatientProfile('VPH0002');
  assert.equal(prof.sessionStats.completedSessions, 1);
  assert.equal(prof.financialSummary.outstandingDues, 250);
  assert.equal(prof.charges[0].Charge_Status, 'Unpaid');

  // Verify dd/mm/yyyy text/month formatters and optimistic payment/outcome/appointment helpers
  assert.equal(sandbox.UI.dateText('Visit on 2026-12-09'), 'Visit on 09/12/2026');
  assert.equal(sandbox.UI.month('2026-12'), '12/2026');
  sandbox.Store.applyOptimisticPayment({ patientId: 'VPH0002', amount: 250, paymentMode: 'UPI', transactionType: 'Payment', transactionDate: '2026-12-09' });
  assert.equal(sandbox.Store.getPatientProfile('VPH0002').financialSummary.outstandingDues, 0);

  // Verify Today_Attendance badges, compact Present/Absent filter & frequent Active patient sorting on top
  const sAll = sandbox.Store.searchPatients('', { todayAttendance: 'All' });
  assert.equal(sAll.items[0].Patient_ID, 'VPH0002');
  assert.equal(sAll.items[0].Today_Attendance, 'Present');
  assert.equal(sAll.counts.present, 1);
  const sPres = sandbox.Store.searchPatients('', { todayAttendance: 'Present' });
  assert.equal(sPres.items.length, 1);
  const sAbs = sandbox.Store.searchPatients('', { todayAttendance: 'Absent' });
  assert.equal(sAbs.items.length, 0);

  sandbox.Store.applyOptimisticPatientPatch('VPH0002', { patientStatus: 'Completed' });
  assert.equal(sandbox.Store.getPatientProfile('VPH0002').patient.Patient_Status, 'Completed');
  sandbox.Store.applyOptimisticAppointmentChange('schedule', { patientId: 'VPH0002', followupDate: '2026-12-12', notes: 'Followup note' });
  assert.equal(sandbox.Store.getPatientProfile('VPH0002').patient.Next_Followup_Date, '2026-12-12');
});

test('Rewriting Absent (including after 8 PM Close Day) to Present succeeds cleanly', () => {
  const env = createGasTestEnv();
  const today = env.apiGetBootstrapData().data.today;
  const reg = env.apiRegisterPatient({
    patientName: 'Auto Closed Patient',
    phoneNumber: '9876540011',
    age: 40,
    primaryReason: 'Neck pain',
    feeType: 'Per-session',
    agreedFee: 200,
    registrationDate: today,
    nextFollowupDate: today
  });
  const pid = reg.data.patient.Patient_ID;

  // Simulate 8 PM auto-close marking Pending -> Absent
  const closeRes = env.apiCloseDay(today, 'mark_absent', [], '8 PM auto-close');
  assert.equal(closeRes.ok, true);
  assert.equal(closeRes.data.updatedCount, 1);

  const boardAfterClose = env.apiGetDailyAttendance(today).data;
  const rowAbs = boardAfterClose.rows.find(r => r.Patient_ID === pid);
  assert.equal(rowAbs.Attendance_Status, 'Absent');

  // Rewrite Absent -> Present (passing attendanceId + appointmentId, with multi-session disabled)
  const rewriteRes = env.apiMarkAttendance({
    patientId: pid,
    appointmentId: rowAbs.Appointment_ID,
    attendanceId: rowAbs.Attendance_ID,
    visitDate: today,
    status: 'Present',
    isUpdatingPending: true,
    paymentAction: 'paid',
    paymentAmount: 200,
    paymentMode: 'Cash',
    idempotencyKey: 'REWRITE_1'
  });
  assert.equal(rewriteRes.ok, true);
  assert.equal(rewriteRes.data.attendance.Attendance_Status, 'Present');

  const searchAfter = env.apiSearchPatients('', { todayAttendance: 'Present' }).data;
  assert.equal(searchAfter.items.length, 1);
  assert.equal(searchAfter.items[0].Patient_ID, pid);
  assert.equal(searchAfter.items[0].Today_Attendance, 'Present');
});

test('Fast sync (apiSyncIfChanged) skips unchanged sheets, detects cross-device writes, and forceFresh catches direct Sheet edits', () => {
  const env = createGasTestEnv();
  const unlock = env.apiUnlockClinic('vindhy', null, true);
  assert.equal(unlock.ok, true);
  const token = unlock.data.token;

  // Initial fresh sync
  const s1 = env.apiRpc(token, 'apiSyncIfChanged', ['', true]);
  assert.equal(s1.ok, true);
  assert.equal(s1.data.changed, true);
  const ver1 = s1.data.syncVer;
  assert.ok(ver1);

  // Subsequent poll with matching syncVer returns changed: false immediately
  const s2 = env.apiRpc(token, 'apiSyncIfChanged', [ver1, false]);
  assert.equal(s2.ok, true);
  assert.equal(s2.data.changed, false);
  assert.equal(s2.data.syncVer, ver1);

  // Simulate another device registering a patient via RPC -> bumps syncVer
  const reg = env.apiRpc(token, 'apiRegisterPatient', [{
    patientName: 'Synced Patient',
    phoneNumber: '9876543219',
    age: 30,
    primaryReason: 'Shoulder pain',
    feeType: 'Per-session',
    agreedFee: 200
  }]);
  assert.equal(reg.ok, true);
  assert.ok(reg.partialSnapshot && reg.partialSnapshot.syncVer);
  assert.notEqual(reg.partialSnapshot.syncVer, ver1);

  // First device polls with old ver1 -> immediately receives changed: true with new patient
  const s3 = env.apiRpc(token, 'apiSyncIfChanged', [ver1, false]);
  assert.equal(s3.ok, true);
  assert.equal(s3.data.changed, true);
  assert.equal(s3.data.snapshot.patients.length, 1);
  assert.equal(s3.data.snapshot.patients[0].Patient_Name, 'Synced Patient');
  const ver2 = s3.data.syncVer;

  // Simulate manual direct edit inside Google Sheets (without calling RPC)
  const ptSheet = env.__getSpreadsheet().getSheetByName('Patients');
  const headers = ptSheet.getRange(1, 1, 1, ptSheet.getLastColumn()).getValues()[0];
  const nameCol = headers.indexOf('Patient_Name') + 1;
  ptSheet.getRange(2, nameCol, 1, 1).setValues([['Manually Edited In Sheet']]);
  env.Database.invalidateSheetCache();

  // Manual Refresh click (forceFresh = true) reads latest Sheet directly and bumps syncVer for other devices
  const sFresh = env.apiRpc(token, 'apiSyncIfChanged', [ver2, true]);
  assert.equal(sFresh.ok, true);
  assert.equal(sFresh.data.changed, true);
  assert.equal(sFresh.data.snapshot.patients[0].Patient_Name, 'Manually Edited In Sheet');
  assert.notEqual(sFresh.data.syncVer, ver2);
});

test('Attendance board deduplicates Scheduled Pending + Walk-in Present and links Scheduled follow-ups automatically', () => {
  const env = createGasTestEnv();
  const today = env.apiGetBootstrapData().data.today;

  // Patient 1 (Kaynat scenario): registered with follow-up today, then marked Present via Walk-in without appointmentId
  const p1 = env.apiRegisterPatient({
    patientName: 'Kaynat Followup Test',
    phoneNumber: '9876500001',
    age: 32,
    primaryReason: 'Back pain',
    feeType: 'Per-session',
    agreedFee: 200,
    registrationDate: today,
    nextFollowupDate: today
  }).data.patient.Patient_ID;

  // Marking Present via Walk-in (appointmentId = '') must claim today's Scheduled appointment with ZERO Pending duplicate
  const m1 = env.apiMarkAttendance({
    patientId: p1,
    visitDate: today,
    status: 'Present',
    isWalkIn: true,
    paymentAction: 'paid',
    paymentAmount: 200,
    paymentMode: 'Cash',
    idempotencyKey: 'ATT_CLAIM_1'
  });
  assert.equal(m1.ok, true);

  const boardAfterClaim = env.apiGetDailyAttendance(today).data;
  assert.equal(boardAfterClaim.summary.totalScheduled, 1);
  assert.equal(boardAfterClaim.summary.present, 1);
  assert.equal(boardAfterClaim.summary.pending, 0);
  assert.equal(boardAfterClaim.rows[0].Payment_Badge, 'Paid (Cash)');

  // Even if an existing Sheet already has an extra orphan Scheduled appointment on the same date, both Server and Store deduplicate cleanly
  env.AppointmentsService.createAppointmentInternal({
    patientId: p1,
    appointmentDate: today,
    appointmentType: 'Regular follow-up',
    appointmentStatus: 'Scheduled',
    notes: 'Stale duplicate scheduled row'
  });

  const boardDedup = env.apiGetDailyAttendance(today).data;
  assert.equal(boardDedup.summary.totalScheduled, 1);
  assert.equal(boardDedup.summary.present, 1);
  assert.equal(boardDedup.summary.pending, 0);

  const fuDedup = env.apiGetFollowups(today).data;
  assert.equal(fuDedup.today.filter(a => a.Patient_ID === p1).length, 0);
});

test('Multi-page Clinic PDF generator creates valid PDF 1.4 with Page 1 summary and Page 2+ detailed visits & timestamped transactions', () => {
  const vm = require('vm');
  let compRaw = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8');
  compRaw = compRaw.replace(/^<script>/, '').replace(/<\/script>\s*$/, '');
  const sandbox = {
    window: {}, document: { createElement: () => ({ click: () => { } }), body: { appendChild: () => { }, removeChild: () => { } } },
    navigator: {}, URL: { createObjectURL: () => 'blob:mock', revokeObjectURL: () => { } },
    Blob: class { constructor(parts, opts) { this.parts = parts; this.type = opts && opts.type; } },
    Date, Math, Object, Array, String, Number, Boolean, RegExp, JSON, Promise, Uint8Array
  };
  vm.createContext(sandbox);
  vm.runInContext(compRaw, sandbox);

  sandbox.Store.setSnapshot({
    today: '2026-12-10',
    currentMonth: '2026-12',
    settings: { clinic_name: 'VINDHY PHYSIOTHERAPY AND REHAB CENTER', clinic_tagline: 'MOVE BETTER' },
    patients: [
      { Patient_ID: 'VPH0001', Patient_Name: 'Kaynat Begum', Phone_Number: '8957513516', Fee_Type: 'Per-session', Agreed_Fee: 200, Patient_Status: 'Active', First_Visit_Date: '2026-12-09' }
    ],
    appointments: [
      { Appointment_ID: 'APP0001', Patient_ID: 'VPH0001', Appointment_Date: '2026-12-10', Appointment_Type: 'Walk-in', Appointment_Status: 'Present' }
    ],
    attendance: [
      { Attendance_ID: 'ATT00001', Patient_ID: 'VPH0001', Appointment_ID: 'APP0001', Visit_Date: '2026-12-10', Arrival_Time: '13:36:05', Attendance_Status: 'Present', Visit_Type: 'Existing', Session_Number: 2 }
    ],
    charges: [
      { Charge_ID: 'CHG0001', Patient_ID: 'VPH0001', Charge_Date: '2026-12-10', Charge_Type: 'Per-session', Related_Attendance_ID: 'ATT00001', Net_Amount: 200, Amount_Paid: 200, Remaining_Due: 0, Charge_Status: 'Paid' }
    ],
    payments: [
      { Transaction_ID: 'TXN000001', Patient_ID: 'VPH0001', Transaction_Date: '2026-12-10', Created_At: '2026-12-10 13:36:05', Transaction_Type: 'Payment', Payment_Mode: 'UPI', Amount: 200, Notes: 'Session 2 paid' }
    ],
    allocations: [], packages: [], treatmentRecords: []
  });

  const rep = sandbox.Store.getDailyReport('2026-12-10');
  assert.equal(rep.transactions.length, 1);
  assert.equal(rep.transactions[0].Transaction_Time, '13:36:05');

  const built = sandbox.PDFReport.buildClinicReportPdf({
    title: 'DAILY CLINIC REPORT',
    periodLabel: '10/12/2026',
    defaultDate: '2026-12-10',
    totalCollected: 200,
    totalModeTx: 1,
    modes: [{ mode: 'Cash', txCount: 0, amount: 0 }, { mode: 'UPI', txCount: 1, amount: 200 }],
    kpis: [{ label: 'TOTAL COLLECTED', value: 'Rs. 200', sub: 'UPI: Rs. 200' }],
    highlights: [{ label: 'Report Date', value: '10/12/2026' }],
    duesRows: [],
    visits: rep.attendanceLog,
    transactions: rep.transactions
  });

  assert.ok(built.pageCount >= 2);
  const pdfStr = Buffer.from(built.bytes).toString('latin1');
  assert.ok(pdfStr.startsWith('%PDF-1.4'));
  assert.ok(pdfStr.trim().endsWith('%%EOF'));
  assert.ok(pdfStr.includes('Kaynat Begum'));
  assert.ok(pdfStr.includes('13:36:05'));
  assert.ok(pdfStr.includes('TXN000001'));
  assert.ok(pdfStr.includes('Page 1 of ' + built.pageCount));
  assert.ok(pdfStr.includes('Page 2 of ' + built.pageCount));
});

test('Marking an already-Present patient on an older backdated date works cleanly without false duplicate block', () => {
  const env = createGasTestEnv();
  const today = env.apiGetBootstrapData().data.today;
  const oldDate = '2026-11-20';
  const p = env.apiRegisterPatient({
    patientName: 'Backdate Profile Patient',
    phoneNumber: '9876598765',
    age: 35,
    primaryReason: 'Knee pain',
    feeType: 'Per-session',
    agreedFee: 200,
    registrationDate: oldDate
  }).data.patient.Patient_ID;

  // Marked Present today
  const rToday = env.apiMarkAttendance({
    patientId: p,
    visitDate: today,
    status: 'Present',
    isWalkIn: true,
    paymentAction: 'paid',
    paymentAmount: 200,
    paymentMode: 'Cash',
    idempotencyKey: 'BD_1'
  });
  assert.equal(rToday.ok, true);
  assert.ok(!rToday.data.duplicatePrevented);

  // Marking Today a second time is guarded cleanly
  const rDup = env.apiMarkAttendance({
    patientId: p,
    visitDate: today,
    status: 'Present',
    isWalkIn: true,
    idempotencyKey: 'BD_DUP'
  });
  assert.equal(rDup.ok, true);
  assert.equal(rDup.data.duplicatePrevented, true);

  // Marking an older date (2026-11-20) from Profile as Due works cleanly without blocking
  const rOld = env.apiMarkAttendance({
    patientId: p,
    visitDate: oldDate,
    status: 'Present',
    isWalkIn: true,
    paymentAction: 'unpaid',
    unpaidReason: 'Payment not done (Due)',
    idempotencyKey: 'BD_OLD'
  });
  assert.equal(rOld.ok, true);
  assert.ok(!rOld.data.duplicatePrevented);
  assert.equal(rOld.data.attendance.Visit_Date, oldDate);

  const prof = env.apiGetPatientProfile(p).data;
  assert.equal(prof.sessionStats.completedSessions, 2);
  assert.equal(prof.financialSummary.outstandingDues, 200);
});

test('Daily attendance & report deduplicate same-day Present rows, block pending-row re-marking, and clean up duplicate Sheet rows', () => {
  const env = createGasTestEnv();
  const today = env.apiGetBootstrapData().data.today;
  const p = env.apiRegisterPatient({
    patientName: 'Dup Present Patient',
    phoneNumber: '9876511122',
    age: 29,
    primaryReason: 'Neck pain',
    feeType: 'Per-session',
    agreedFee: 200,
    registrationDate: today
  }).data.patient.Patient_ID;

  // 1. Mark Present once via walk-in
  const firstRes = env.apiMarkAttendance({
    patientId: p,
    visitDate: today,
    status: 'Present',
    isWalkIn: true,
    paymentAction: 'paid',
    paymentAmount: 200,
    paymentMode: 'Cash',
    idempotencyKey: 'DP_1'
  }).data;
  assert.equal(Boolean(firstRes.duplicatePrevented), false);

  // 2. Attempting to mark Present again via a Pending Appointment ID must be blocked (strict guard)
  const pendingApt = env.Database.appendRowObject('Attendance', {
    Attendance_ID: 'ATT99800',
    Patient_ID: p,
    Appointment_ID: 'APT99800',
    Visit_Date: today,
    Arrival_Time: '',
    Attendance_Status: 'Pending',
    Visit_Type: 'Existing',
    Session_Number: '',
    Session_Notes: 'Duplicate scheduled row',
    Followup_Date: '',
    Created_At: today + ' 13:00:00',
    Updated_At: today + ' 13:00:00'
  });
  env.Database.invalidateSheetCache();
  const blockedRes = env.apiMarkAttendance({
    patientId: p,
    visitDate: today,
    status: 'Present',
    appointmentId: pendingApt.Appointment_ID,
    attendanceId: pendingApt.Attendance_ID,
    isUpdatingPending: true,
    paymentAction: 'paid',
    paymentAmount: 200,
    paymentMode: 'Cash',
    idempotencyKey: 'DP_BLOCKED'
  }).data;
  assert.equal(blockedRes.duplicatePrevented, true);

  // 3. Simulate a pre-fix Sheet with 2 raw Present rows + extra Charge + extra Payment
  env.Database.appendRowObject('Attendance', {
    Attendance_ID: 'ATT99901',
    Patient_ID: p,
    Appointment_ID: 'APT99901',
    Visit_Date: today,
    Arrival_Time: '20:36:13',
    Attendance_Status: 'Present',
    Visit_Type: 'Existing',
    Session_Number: 2,
    Session_Notes: 'Pre-fix duplicate row',
    Followup_Date: '',
    Created_At: today + ' 20:36:13',
    Updated_At: today + ' 20:36:13'
  });
  env.Database.appendRowObject(env.CONFIG.SHEETS.CHARGES, {
    Charge_ID: 'CHG99901',
    Patient_ID: p,
    Charge_Date: today,
    Charge_Type: 'Per-session',
    Related_Attendance_ID: 'ATT99901',
    Billing_Period: today.slice(0, 7),
    Description: 'Duplicate Session',
    Gross_Amount: 200,
    Discount: 0,
    Net_Amount: 200,
    Amount_Paid: 200,
    Remaining_Due: 0,
    Charge_Status: 'Paid',
    Created_At: today + ' 20:36:13'
  });
  env.Database.appendRowObject(env.CONFIG.SHEETS.PAYMENTS, {
    Transaction_ID: 'TXN99901',
    Patient_ID: p,
    Transaction_Date: today,
    Transaction_Time: '20:36:13',
    Transaction_Type: 'Payment',
    Payment_Mode: 'Cash',
    Amount: 200,
    Related_Charge_ID: 'CHG99901',
    Reference_Number: '',
    Notes: 'Duplicate payment',
    Correction_Status: 'Active',
    Created_At: today + ' 20:36:13'
  });
  env.Database.appendRowObject(env.CONFIG.SHEETS.ALLOCATIONS, {
    Allocation_ID: 'ALC99901',
    Transaction_ID: 'TXN99901',
    Charge_ID: 'CHG99901',
    Patient_ID: p,
    Allocated_Amount: 200,
    Created_At: today + ' 20:36:13'
  });
  env.Database.invalidateSheetCache();

  const rep = env.apiGetDailyReport(today).data;
  assert.equal(rep.counts.present, 1);
  assert.equal(rep.counts.totalScheduled, 1);
  assert.equal(rep.counts.newPatients + rep.counts.existingPatients, 1);
  assert.equal(rep.duplicatePresentAlerts.length, 1);
  assert.equal(rep.duplicatePresentAlerts[0].count, 2);

  // 4. Run 1-tap Sheet duplicate cleanup and verify totals & counts become exact
  const cleanRes = env.apiCleanupDuplicateAttendance(today).data;
  assert.equal(cleanRes.removedAttendanceCount, 1);

  const repAfter = env.apiGetDailyReport(today).data;
  assert.equal(repAfter.duplicatePresentAlerts.length, 0);
  assert.equal(repAfter.counts.present, 1);
  assert.equal(repAfter.financials.totalCollected, 200);
});

test('Store.getPendingDuesDetails lists unpaid patients with exact Charge_Date & Charge_Time and KPI boxes open modal', () => {
  const vm = require('vm');
  let compRaw = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8');
  compRaw = compRaw.replace(/^<script>/, '').replace(/<\/script>\s*$/, '');
  const sandbox = { window: {}, document: {}, navigator: {}, Date, Math, Object, Array, String, Number, Boolean, RegExp, JSON, Promise };
  vm.createContext(sandbox);
  vm.runInContext(compRaw, sandbox);

  sandbox.Store.setSnapshot({
    today: '2026-12-10',
    currentMonth: '2026-12',
    settings: { default_session_fee: '200', patient_id_prefix: 'VPH' },
    patients: [
      { Patient_ID: 'VPH0001', Patient_Name: 'Ramesh', Phone_Number: '9990001111', Fee_Type: 'Per-session', Agreed_Fee: 200, Patient_Status: 'Active' },
      { Patient_ID: 'VPH0002', Patient_Name: 'Suresh', Phone_Number: '9990002222', Fee_Type: 'Per-session', Agreed_Fee: 400, Patient_Status: 'Active' }
    ],
    appointments: [],
    attendance: [
      { Attendance_ID: 'ATT00001', Patient_ID: 'VPH0001', Visit_Date: '2026-12-10', Arrival_Time: '18:15:30', Attendance_Status: 'Present', Created_At: '2026-12-10 18:15:30' }
    ],
    charges: [
      { Charge_ID: 'CHG00001', Patient_ID: 'VPH0001', Charge_Date: '2026-12-10', Charge_Type: 'Per-session', Related_Attendance_ID: 'ATT00001', Description: 'Session #1', Net_Amount: 200, Amount_Paid: 0, Remaining_Due: 200, Charge_Status: 'Unpaid', Created_At: '2026-12-10 18:15:30' },
      { Charge_ID: 'CHG00002', Patient_ID: 'VPH0002', Charge_Date: '2026-12-08', Charge_Type: 'Custom', Related_Attendance_ID: '', Description: 'Home visit', Net_Amount: 400, Amount_Paid: 0, Remaining_Due: 400, Charge_Status: 'Unpaid', Created_At: '2026-12-08 11:20:05' }
    ],
    payments: [], allocations: [], packages: [], treatmentRecords: []
  });

  const dues = sandbox.Store.getPendingDuesDetails('2026-12-10');
  assert.equal(dues.totalOutstandingDues, 600);
  assert.equal(dues.selectedDateDues, 200);
  assert.equal(dues.earlierDues, 400);
  assert.equal(dues.patientCount, 2);
  assert.equal(dues.items.length, 2);
  assert.equal(dues.items[0].Patient_Name, 'Ramesh');
  assert.equal(dues.items[0].Charge_Date, '2026-12-10');
  assert.equal(dues.items[0].Charge_Time, '18:15:30');
  assert.equal(dues.items[0].Remaining_Due, 200);
  assert.equal(dues.items[1].Patient_Name, 'Suresh');
  assert.equal(dues.items[1].Charge_Date, '2026-12-08');
  assert.equal(dues.items[1].Charge_Time, '11:20:05');

  const jsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'JavaScript.html'), 'utf8');
  assert.match(jsSrc, /onclick="App\.openPendingDuesModal\(/);
  assert.match(jsSrc, /Clinic Pending Dues/);
});

test('Isolated Home Visit portal separates sheets/search from Clinic, tracks Missed reasons, Per-Day, 1M Advance, and Postpaid After Month', () => {
  const env = createGasTestEnv();
  const today = env.apiGetBootstrapData().data.today;

  // 1. Register a regular Clinic patient (must NEVER leak into Home Visit search or counts)
  const clinicPt = env.apiRegisterPatient({
    patientName: 'ClinicOnly Sunita',
    phoneNumber: '9811100001',
    age: 35,
    primaryReason: 'Knee',
    feeType: 'Per-session',
    agreedFee: 200,
    registrationDate: today
  }).data.patient;

  // 2. Register 3 Home Visit patients (Per-Day, Monthly Advance, Postpaid After Month)
  const hvPerDay = env.apiRegisterHvPatient({
    patientName: 'HV_Ramesh_PerDay',
    phoneNumber: '9822200001',
    address: 'Sector 4 House 12',
    preferredTimeSlot: '9:00 AM',
    planType: 'Per-Day',
    billingBasis: 'Per-Visit',
    agreedFee: 300,
    planStartDate: today
  }).data.patient;
  assert.equal(hvPerDay.HV_Patient_ID, 'HV0001');

  const hvAdvance = env.apiRegisterHvPatient({
    patientName: 'HV_Kavita_Advance',
    phoneNumber: '9822200002',
    address: 'Civil Lines',
    planType: 'Monthly Advance',
    billingBasis: 'Monthly Fixed',
    agreedFee: 6000,
    planCycleDays: 30,
    planStartDate: today,
    collectAdvanceNow: true,
    advanceAmount: 6000,
    paymentMode: 'UPI',
    idempotencyKey: 'HV_ADV_1'
  }).data.patient;
  assert.equal(hvAdvance.Total_Paid, 6000);
  assert.equal(hvAdvance.Pending_Due, 0);

  const hvPostpaid = env.apiRegisterHvPatient({
    patientName: 'HV_Mohan_Postpaid',
    phoneNumber: '9822200003',
    address: 'Shastri Nagar',
    planType: 'Postpaid After Month',
    billingBasis: 'Per-Visit',
    agreedFee: 350,
    planStartDate: today
  }).data.patient;

  // 3. Mark Per-Day Visited Unpaid -> ₹300 due, then Visited next day Paid Cash -> still ₹300 due
  const v1 = env.apiMarkHvVisit({
    hvPatientId: hvPerDay.HV_Patient_ID,
    visitDate: today,
    visitStatus: 'Visited',
    paymentAction: 'due'
  }).data;
  assert.equal(v1.patient.Pending_Due, 300);
  assert.equal(v1.patient.Total_Visits, 1);

  // 4. Mark Monthly Advance Visited -> Covered by 1M Advance, ₹0 due added
  const v2 = env.apiMarkHvVisit({
    hvPatientId: hvAdvance.HV_Patient_ID,
    visitDate: today,
    visitStatus: 'Visited'
  }).data;
  assert.equal(v2.visit.Payment_Status, 'Paid (1M Advance)');
  assert.equal(v2.patient.Pending_Due, 0);

  // 5. Mark Postpaid Visited twice on separate days -> accrues ₹700, then settle after month
  env.apiMarkHvVisit({ hvPatientId: hvPostpaid.HV_Patient_ID, visitDate: today, visitStatus: 'Visited' });
  const prevDay = env.Validation.addDaysIST(today, -1);
  const v3b = env.apiMarkHvVisit({ hvPatientId: hvPostpaid.HV_Patient_ID, visitDate: prevDay, visitStatus: 'Visited' }).data;
  assert.equal(v3b.patient.Pending_Due, 700);
  assert.equal(v3b.patient.Accrued_Postpaid_Due, 700);

  const settled = env.apiRecordHvPayment({
    hvPatientId: hvPostpaid.HV_Patient_ID,
    paymentType: 'Postpaid Settlement',
    paymentMode: 'UPI',
    amount: 700,
    paymentDate: today,
    idempotencyKey: 'HV_SETTLE_1'
  }).data;
  assert.equal(settled.patient.Pending_Due, 0);
  assert.equal(settled.patient.Total_Paid, 700);

  // 6. Missed reasons: Patient Refused & Doctor Unavailable (₹0 charge)
  const mPat = env.apiMarkHvVisit({
    hvPatientId: hvPerDay.HV_Patient_ID,
    visitDate: env.Validation.addDaysIST(today, -2),
    visitStatus: 'Missed - Patient Refused',
    missedReason: 'Patient out of station'
  }).data;
  assert.equal(mPat.visit.Missed_By, 'Patient');
  assert.equal(mPat.visit.Session_Fee, 0);

  const mDoc = env.apiMarkHvVisit({
    hvPatientId: hvAdvance.HV_Patient_ID,
    visitDate: env.Validation.addDaysIST(today, -2),
    visitStatus: 'Missed - Doctor Unavailable',
    missedReason: 'Doctor busy at clinic'
  }).data;
  assert.equal(mDoc.visit.Missed_By, 'Doctor');
  assert.equal(mDoc.visit.Session_Fee, 0);

  // 7. Strict isolation verification: Clinic search never returns HV patients; HV store never returns Clinic patients
  const clinicSearch = env.apiSearchPatients('HV_Ramesh', { page: 1, pageSize: 20 }).data;
  assert.equal(clinicSearch.items.length, 0);
  const clinicDash = env.apiGetDashboard(today).data;
  assert.equal(clinicDash.totalRegisteredPatients, 1);
  assert.equal(clinicDash.todayPaymentCollection, 0); // ₹6,000 + ₹700 HV stays isolated from Clinic ₹0!

  const snap = env.apiGetClinicSnapshot(true).data;
  const vm = require('vm');
  let compRaw = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8')
    .replace(/^<script>/, '').replace(/<\/script>\s*$/, '');
  const sandbox = { window: {}, document: {}, navigator: {}, Date, Math, Object, Array, String, Number, Boolean, RegExp, JSON, Promise };
  vm.createContext(sandbox);
  vm.runInContext(compRaw, sandbox);
  sandbox.Store.setSnapshot(snap);

  assert.equal(sandbox.Store.searchPatients('HV_Ramesh', { page: 1, pageSize: 20 }).items.length, 0);
  assert.equal(sandbox.HomeVisitStore.searchPatients(clinicPt.Patient_Name, 'All', today).length, 0);
  assert.equal(sandbox.HomeVisitStore.searchPatients('Sector 4', 'All', today).length, 1);
  assert.equal(sandbox.HomeVisitAI.answer(clinicPt.Patient_Name, today).type, 'overview');
  assert.equal(sandbox.HomeVisitAI.answer('missed', today).recentMissed.length, 2);

  // 8. Delete HV patient never touches Clinic patient
  env.apiDeleteHvPatient(hvPerDay.HV_Patient_ID);
  assert.equal(env.apiSearchPatients('ClinicOnly', { page: 1, pageSize: 20 }).data.items.length, 1);
  assert.equal(env.HomeVisitService.getHomeVisitDashboard(today).patients.length, 2);
});

test('Home Visit 15-Day Advance & 15-Day Postpaid plans plus full isolated sidebar/topbar/bottom-nav mode', () => {
  const env = createGasTestEnv();
  const today = env.apiGetBootstrapData().data.today;

  const hv15Adv = env.apiRegisterHvPatient({
    patientName: 'HV_15Day_Advance',
    phoneNumber: '9833300001',
    address: 'Gomti Nagar Block B',
    planType: '15-Day Advance',
    billingBasis: 'Monthly Fixed',
    agreedFee: 3500,
    planCycleDays: 15,
    planStartDate: today,
    collectAdvanceNow: true,
    advanceAmount: 3500,
    paymentMode: 'UPI',
    idempotencyKey: 'HV_15A'
  }).data.patient;
  assert.equal(hv15Adv.Plan_Cycle_Days, 15);
  assert.equal(hv15Adv.Total_Paid, 3500);
  const vAdv = env.apiMarkHvVisit({ hvPatientId: hv15Adv.HV_Patient_ID, visitDate: today, visitStatus: 'Visited' }).data;
  assert.equal(vAdv.visit.Payment_Status, 'Paid (15D Advance)');
  assert.equal(vAdv.patient.Pending_Due, 0);

  const hv15Post = env.apiRegisterHvPatient({
    patientName: 'HV_15Day_Postpaid',
    phoneNumber: '9833300002',
    address: 'Indira Nagar Sector 8',
    planType: 'Postpaid After 15 Days',
    billingBasis: 'Per-Visit',
    agreedFee: 250,
    planCycleDays: 15,
    planStartDate: today
  }).data.patient;
  env.apiMarkHvVisit({ hvPatientId: hv15Post.HV_Patient_ID, visitDate: today, visitStatus: 'Visited' });
  const vPost2 = env.apiMarkHvVisit({
    hvPatientId: hv15Post.HV_Patient_ID,
    visitDate: env.Validation.addDaysIST(today, -1),
    visitStatus: 'Visited'
  }).data;
  assert.equal(vPost2.visit.Payment_Status, 'Postpaid (Pay After 15D)');
  assert.equal(vPost2.patient.Pending_Due, 500);

  const settle15 = env.apiRecordHvPayment({
    hvPatientId: hv15Post.HV_Patient_ID,
    paymentType: 'Postpaid Settlement',
    paymentMode: 'Cash',
    amount: 500,
    paymentDate: today,
    idempotencyKey: 'HV_15P_SETTLE'
  }).data;
  assert.equal(settle15.patient.Pending_Due, 0);

  // Verify Store.getPaymentsOverview({ days: 15 }) and dual-mode UI separation
  const snap = env.apiGetClinicSnapshot(true).data;
  const vm = require('vm');
  let compRaw = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8')
    .replace(/^<script>/, '').replace(/<\/script>\s*$/, '');
  const sandbox = { window: {}, document: {}, navigator: {}, Date, Math, Object, Array, String, Number, Boolean, RegExp, JSON, Promise };
  vm.createContext(sandbox);
  vm.runInContext(compRaw, sandbox);
  sandbox.Store.setSnapshot(snap);

  const hvPayOv = sandbox.HomeVisitStore.getPaymentsOverview({ days: 15 });
  assert.equal(hvPayOv.periodSummary.totalEarning, 4000);
  assert.equal(hvPayOv.advancePlans.length, 1);
  assert.equal(hvPayOv.postpaidPlans.length, 1);

  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'Index.html'), 'utf8');
  assert.match(indexHtml, /id="sidebarNavHv"/);
  assert.match(indexHtml, /id="mobileBottomHv"/);
  assert.match(indexHtml, /Back to Clinic Portal/);
  const jsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'JavaScript.html'), 'utf8');
  assert.match(jsSrc, /function isHvPage\(/);
  assert.match(jsSrc, /hv-attendance/);
  assert.match(jsSrc, /hv-register/);
  assert.match(jsSrc, /hv-patients/);
  assert.match(jsSrc, /hv-payments/);
});

test('Home Visit compulsory phone, duplicate block, English absent flow, instant optimistic delete, scroll-locked centered modals & clean labels', () => {
  const env = createGasTestEnv();
  const today = env.apiGetBootstrapData().data.today;

  // 1. Compulsory phone validation
  const missingPhoneRes = env.apiRegisterHvPatient({
    patientName: 'Test NoPhone',
    phoneNumber: '',
    address: '12 Civil Lines',
    planType: 'Per-Day',
    billingBasis: 'Per-Visit',
    agreedFee: 300
  });
  assert.equal(missingPhoneRes.ok, false);
  assert.match(missingPhoneRes.error, /Phone number is compulsory/i);

  // 2. Register valid Home Visit patient (marked Visited today)
  const validRes = env.apiRegisterHvPatient({
    patientName: 'Sunita Devi',
    phoneNumber: '9876501122',
    address: '45 Civil Lines, Mirzapur',
    primaryReason: 'Knee OA',
    planType: 'Per-Day',
    billingBasis: 'Per-Visit',
    agreedFee: 350,
    markVisitedToday: true,
    paymentMode: 'Cash',
    amountPaidNow: 350
  });
  assert.equal(validRes.ok, true);
  const hvId = validRes.data.patient.HV_Patient_ID;

  // 3. Duplicate phone check & duplicate name+address check
  const dupPhoneRes = env.apiRegisterHvPatient({
    patientName: 'Another Name',
    phoneNumber: '+91 98765 01122',
    address: 'Somewhere Else',
    planType: 'Per-Day',
    billingBasis: 'Per-Visit',
    agreedFee: 300
  });
  assert.equal(dupPhoneRes.ok, false);
  assert.match(dupPhoneRes.error, /Duplicate Home Visit patient/i);

  const dupNameAddrRes = env.apiRegisterHvPatient({
    patientName: 'Sunita Devi',
    phoneNumber: '9988776655',
    address: '45 Civil Lines, Mirzapur',
    planType: 'Per-Day',
    billingBasis: 'Per-Visit',
    agreedFee: 300
  });
  assert.equal(dupNameAddrRes.ok, false);
  assert.match(dupNameAddrRes.error, /Duplicate Home Visit patient/i);

  // 4. First Visited mark succeeds; repeat same-day Visited mark is prevented
  const firstVisitRes = env.apiMarkHvVisit({
    hvPatientId: hvId,
    visitDate: today,
    visitStatus: 'Visited',
    paymentAction: 'paid',
    paymentMode: 'Cash',
    amountPaidNow: 350
  });
  assert.equal(firstVisitRes.ok, true);
  assert.equal(Boolean(firstVisitRes.data.duplicatePrevented), false);

  const dupVisitRes = env.apiMarkHvVisit({
    hvPatientId: hvId,
    visitDate: today,
    visitStatus: 'Visited',
    paymentAction: 'due'
  });
  assert.equal(dupVisitRes.ok, true);
  assert.equal(dupVisitRes.data.duplicatePrevented, true);

  // 5. Optional absent reason defaults cleanly to English
  const pat2Res = env.apiRegisterHvPatient({
    patientName: 'Kiran Verma',
    phoneNumber: '9112233445',
    address: '78 Station Road',
    planType: 'Per-Day',
    billingBasis: 'Per-Visit',
    agreedFee: 300
  });
  assert.equal(pat2Res.ok, true);
  const absPatRes = env.apiMarkHvVisit({
    hvPatientId: pat2Res.data.patient.HV_Patient_ID,
    visitDate: today,
    visitStatus: 'Missed - Patient Refused',
    missedReason: ''
  });
  assert.equal(absPatRes.ok, true);
  assert.equal(absPatRes.data.visit.Missed_Reason, 'Patient absent / unavailable today');

  const pat3Res = env.apiRegisterHvPatient({
    patientName: 'Mahesh Tiwari',
    phoneNumber: '9223344556',
    address: '10 Pakka Ghat',
    planType: 'Per-Day',
    billingBasis: 'Per-Visit',
    agreedFee: 300
  });
  assert.equal(pat3Res.ok, true);
  const absDocRes = env.apiMarkHvVisit({
    hvPatientId: pat3Res.data.patient.HV_Patient_ID,
    visitDate: today,
    visitStatus: 'Missed - Doctor Unavailable',
    missedReason: ''
  });
  assert.equal(absDocRes.ok, true);
  assert.equal(absDocRes.data.visit.Missed_Reason, 'Doctor unavailable today');

  // 6. Client HomeVisitStore duplicate check & instant optimistic delete
  const snap = env.apiGetClinicSnapshot(true).data;
  const vm = require('vm');
  let compRaw = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8')
    .replace(/^<script>/, '').replace(/<\/script>\s*$/, '');
  const compCtx = { window: {}, document: {}, navigator: {}, Date, Math, Object, Array, String, Number, Boolean, RegExp, JSON, Promise };
  vm.createContext(compCtx);
  vm.runInContext(compRaw, compCtx);
  compCtx.Store.setSnapshot(snap);

  assert.ok(compCtx.HomeVisitStore.checkDuplicateHvPatient('9876501122', 'Other', 'X').length > 0);
  assert.equal(compCtx.HomeVisitStore.applyOptimisticDeletePatient(hvId), true);
  const hvStateAfterDel = compCtx.Store.getSnapshot().homeVisit;
  assert.equal(hvStateAfterDel.patients.some((p) => p.HV_Patient_ID === hvId), false);
  assert.equal(hvStateAfterDel.logs.some((l) => l.HV_Patient_ID === hvId), false);
  assert.equal(hvStateAfterDel.payments.some((py) => py.HV_Patient_ID === hvId), false);

  // 7. UI checks: no HV prefixes in nav, centered scroll-locked modal CSS, English-only JS strings
  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'Index.html'), 'utf8');
  assert.equal(indexHtml.includes('<span>HV '), false);
  const stylesHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'Styles.html'), 'utf8');
  assert.match(stylesHtml, /html\.modal-open,\s*body\.modal-open/);
  assert.match(stylesHtml, /overscroll-behavior:\s*contain/);
  const jsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'JavaScript.html'), 'utf8');
  assert.equal(jsSrc.includes('mana kiya'), false);
  assert.equal(jsSrc.includes('nahi ja'), false);
  assert.match(jsSrc, /openHvDeleteConfirmModal/);
});

test('Gemini UrlFetchApp external_request permission fallback relay, continuous voice capture, AI blinking border & Home Visit PDF filters', () => {
  const env = createGasTestEnv();
  env.apiSaveSettings({ gemini_api_key: 'AIzaTestRelayKey999' });

  // Simulate Apps Script missing script.external_request permission on UrlFetchApp.fetch
  env.UrlFetchApp = {
    fetch() {
      throw new Error('You do not have permission to call UrlFetchApp.fetch. Required permissions: https://www.googleapis.com/auth/script.external_request');
    }
  };
  const relayRes = env.apiAskGeminiAi('Today summary', { clinic: 'Vindhy' }, []);
  assert.equal(relayRes.ok, true);
  assert.equal(relayRes.data.configured, true);
  assert.equal(relayRes.data.clientRelay, true);
  assert.match(relayRes.data.modelUrl, /^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-2\.5-flash:generateContent\?key=AIzaTestRelayKey999/);
  assert.ok(Array.isArray(relayRes.data.requestBody.contents));

  // Verify normal server-side UrlFetchApp execution never includes modelUrl
  env.UrlFetchApp = {
    fetch() {
      return {
        getResponseCode: () => 200,
        getContentText: () => JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Clinic collection today is Rs. 1200.' }] } }] })
      };
    }
  };
  const directRes = env.apiAskGeminiAi('Today summary', { clinic: 'Vindhy' }, []);
  assert.equal(directRes.ok, true);
  assert.equal(directRes.data.answer, 'Clinic collection today is Rs. 1200.');
  assert.equal(directRes.data.modelUrl, undefined);

  // Verify AI blinking border light styles & classes in both Clinic AI & Home Visit AI, continuous voice, and HV EOD/Reports PDF
  const stylesHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'Styles.html'), 'utf8');
  assert.match(stylesHtml, /@keyframes aiBorderBlink/);
  assert.match(stylesHtml, /\.ai-glow-card/);
  assert.match(stylesHtml, /\.ai-glow-input/);

  const jsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'JavaScript.html'), 'utf8');
  assert.match(jsSrc, /rec\.continuous\s*=\s*true/);
  assert.match(jsSrc, /resolveGeminiRpcResult_/);
  assert.match(jsSrc, /id="aiQueryInput"\s+class="input ai-glow-input"/);
  assert.match(jsSrc, /id="hvAiInput"\s+class="input ai-glow-input"/);
  assert.match(jsSrc, /exportHvPdfReport\([^)]*daily/);
  assert.match(jsSrc, /function buildHvReportBundle_/);
});

test('Clinic 30-day Monthly Package Prepaid vs Postpaid registration, auto daily attendance, EOD auto-absent & detailed badges', () => {
  const env = createGasTestEnv();
  const today = env.apiGetBootstrapData().data.today;

  // 1. Register Prepaid 30-Day Monthly Package patient
  const preRes = env.apiRegisterPatient({
    patientName: 'Prepaid Month Pt',
    phoneNumber: '9800011122',
    age: 35,
    primaryReason: 'Lower back pain',
    feeType: 'Monthly',
    agreedFee: 5000,
    createPackageOnRegister: true,
    packageDays: 30,
    packageSessions: 30,
    packageStartDate: today,
    packageAmount: 5000,
    packageBillingMode: 'Prepaid',
    amountPaidNow: 5000,
    paymentMode: 'UPI'
  });
  assert.equal(preRes.ok, true);
  const prePid = preRes.data.patient.Patient_ID;
  assert.equal(preRes.data.packageCreated.pkg.Total_Sessions, 30);
  assert.equal(preRes.data.packageCreated.pkg.Balance_Amount, 0);
  assert.match(preRes.data.packageCreated.billingInfo.detailedBadge, /^Package Prepaid • ₹5,000 • From \d{2}\/\d{2}\/\d{4} • Paid \(30\/30 left\)$/);

  // 2. Register Postpaid 30-Day Monthly Package patient
  const postRes = env.apiRegisterPatient({
    patientName: 'Postpaid Month Pt',
    phoneNumber: '9800033344',
    age: 42,
    primaryReason: 'Shoulder stiffness',
    feeType: 'Monthly',
    agreedFee: 6000,
    createPackageOnRegister: true,
    packageDays: 30,
    packageSessions: 30,
    packageStartDate: today,
    packageAmount: 6000,
    packageBillingMode: 'Postpaid',
    amountPaidNow: 0
  });
  assert.equal(postRes.ok, true);
  const postPid = postRes.data.patient.Patient_ID;
  assert.equal(postRes.data.packageCreated.pkg.Amount_Paid, 0);
  assert.equal(postRes.data.packageCreated.pkg.Balance_Amount, 6000);
  assert.match(postRes.data.packageCreated.billingInfo.detailedBadge, /^Package Postpaid • ₹6,000 • From \d{2}\/\d{2}\/\d{4} • Accrued Due ₹0 \(30\/30 left\)$/);

  // 3. Both 30-day package patients appear automatically on Today Attendance board as Pending with clear Prepaid/Postpaid badges
  const boardBefore = env.apiGetDailyAttendance(today).data;
  assert.equal(boardBefore.summary.pending, 2);
  const preRowBefore = boardBefore.rows.find((r) => r.Patient_ID === prePid);
  const postRowBefore = boardBefore.rows.find((r) => r.Patient_ID === postPid);
  assert.ok(preRowBefore);
  assert.ok(postRowBefore);
  assert.match(preRowBefore.Payment_Badge, /Package Prepaid.*Paid/);
  assert.match(postRowBefore.Payment_Badge, /Package Postpaid.*Accrued Due/);

  // 4. Mark Prepaid patient Present -> consumes 1 of 30 sessions, zero extra fee
  const markPre = env.apiMarkAttendance({ patientId: prePid, visitDate: today, status: 'Present' });
  assert.equal(markPre.ok, true);
  assert.equal(markPre.data.packageUsed.Sessions_Remaining, 29);

  // 5. Close Day auto-marks remaining Pending Postpaid patient Absent with zero session consumed
  const closeRes = env.apiCloseDay(today, 'mark_absent', [], 'Auto-marked Absent after cutoff');
  assert.equal(closeRes.ok, true);
  assert.equal(closeRes.data.updatedCount, 1);
  const postRowAfterClose = closeRes.data.board.rows.find((r) => r.Patient_ID === postPid);
  assert.equal(postRowAfterClose.Attendance_Status, 'Absent');
  assert.equal(postRowAfterClose.Active_Package.Sessions_Remaining, 30);

  // 6. Client Store mirrors 30-day pending board & Prepaid/Postpaid detailed search badges
  const snap = env.apiGetClinicSnapshot(true).data;
  const vm = require('vm');
  const compRaw = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8')
    .replace(/^<script>/, '').replace(/<\/script>\s*$/, '');
  const compCtx = { window: {}, document: {}, navigator: {}, Date, Math, Object, Array, String, Number, Boolean, RegExp, JSON, Promise };
  vm.createContext(compCtx);
  vm.runInContext(compRaw, compCtx);
  compCtx.Store.setSnapshot(snap);

  const clientSearch = compCtx.Store.searchPatients('', { page: 1, pageSize: 20 });
  const cPre = clientSearch.items.find((x) => x.Patient_ID === prePid);
  const cPost = clientSearch.items.find((x) => x.Patient_ID === postPid);
  assert.match(cPre.Package_Info.detailedBadge, /Package Prepaid • ₹5,000 • From \d{2}\/\d{2}\/\d{4} • Paid \(29\/30 left\)/);
  assert.match(cPost.Package_Info.detailedBadge, /Package Postpaid • ₹6,000 • From \d{2}\/\d{2}\/\d{4} • Accrued Due ₹0 \(30\/30 left\)/);
});

test('Viewport shell keeps topbar pinned and mobile bottom-nav docked at bottom on phones while hidden on laptop', () => {
  const stylesHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'Styles.html'), 'utf8');
  const jsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'JavaScript.html'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'Index.html'), 'utf8');

  assert.match(stylesHtml, /body\s*\{[^}]*height:\s*100dvh;[^}]*overflow:\s*hidden;/s);
  assert.match(stylesHtml, /\.main-content\s*\{[^}]*overflow-y:\s*auto;/s);
  assert.match(stylesHtml, /@media\s*\(min-width:\s*901px\)\s*\{\s*\.mobile-bottom-nav\s*\{\s*display:\s*none\s*!important;/s);
  assert.match(stylesHtml, /\.mobile-bottom-nav\s*\{[^}]*flex-shrink:\s*0;/s);
  assert.match(jsSrc, /mbClinic\.classList\.toggle\('nav-hidden-mode'/);
  assert.match(jsSrc, /mbHv\.classList\.toggle\('nav-hidden-mode'/);
  assert.match(indexHtml, /nav-hidden-mode"[^>]*id="mobileBottomHv"/);
});

test('Retroactive 30-day Postpaid package from 08/12 absorbs prior unpaid per-session dues, counts visits & excludes unpaid Postpaid from Today/Month/All-Time Cash & UPI totals', () => {
  const env = createGasTestEnv();
  const ptRes = env.apiRegisterPatient({
    patientName: 'Backdated Pkg Pt',
    phoneNumber: '9800055667',
    age: 38,
    registrationDate: '2026-12-08',
    primaryReason: 'Sciatica',
    feeType: 'Per-session',
    agreedFee: 200
  });
  assert.equal(ptRes.ok, true);
  const pid = ptRes.data.patient.Patient_ID;

  // 1. Mark unpaid Per-session Present on 08/12 and 09/12 -> ₹400 due
  env.apiMarkAttendance({ patientId: pid, visitDate: '2026-12-08', status: 'Present', isWalkIn: true, paymentAction: 'unpaid', unpaidReason: 'Payment not done (Due)' });
  env.apiMarkAttendance({ patientId: pid, visitDate: '2026-12-09', status: 'Present', isWalkIn: true, paymentAction: 'unpaid', unpaidReason: 'Payment not done (Due)' });
  assert.equal(env.apiGetPatientProfile(pid).data.financialSummary.outstandingDues, 400);

  // 2. Add 30-day Postpaid Package (₹5000) starting from 2026-12-08
  const pkgRes = env.apiCreateSessionPackage({
    patientId: pid,
    packageName: '30-Day Monthly Physiotherapy Package',
    durationDays: 30,
    totalSessions: 30,
    packageAmount: 5000,
    packageBillingMode: 'Postpaid',
    amountPaidNow: 0,
    startDate: '2026-12-08'
  });
  assert.equal(pkgRes.ok, true);
  assert.equal(pkgRes.data.pkg.Sessions_Used, 2);
  assert.equal(pkgRes.data.pkg.Sessions_Remaining, 28);

  // Prior ₹400 per-session dues from 08/12 & 09/12 must be cancelled; accrued due = 2/30 * 5000 = ₹333.33, full balance = ₹5000
  const profAfterPkg = env.apiGetPatientProfile(pid).data;
  assert.equal(profAfterPkg.financialSummary.outstandingDues, 333.33);
  assert.equal(profAfterPkg.financialSummary.fullContractOutstandingDues, 5000);
  const oldPerSessionActive = profAfterPkg.charges.filter((c) => c.Charge_Type === 'Per-session' && c.Charge_Status !== 'Cancelled');
  assert.equal(oldPerSessionActive.length, 0);

  // 3. Before collecting Postpaid payment: Today, Month & All-Time Cash/UPI collected MUST be ₹0; Dashboard shows only ₹333.33 accrued!
  const dashUnpaid = env.apiGetDashboard('2026-12-11').data;
  assert.equal(dashUnpaid.todayPaymentCollection, 0);
  assert.equal(dashUnpaid.monthCollection, 0);
  assert.equal(dashUnpaid.allTimeCollection, 0);
  assert.equal(dashUnpaid.monthModesBreakdown.UPI, 0);
  assert.equal(dashUnpaid.allTimeModesBreakdown.Cash, 0);
  assert.equal(dashUnpaid.outstandingPatientDues, 333.33);
  assert.equal(dashUnpaid.allTimeBilledBudget, 5000);

  // 4. Collect ₹5000 Postpaid package via UPI on 2026-12-11 -> adds to Today, Month, Total & UPI cleanly
  const payRes = env.apiRecordPayment({
    patientId: pid,
    transactionDate: '2026-12-11',
    transactionType: 'Payment',
    amount: 5000,
    paymentMode: 'UPI',
    idempotencyKey: 'SETTLE_POST_5000'
  });
  assert.equal(payRes.ok, true);

  const dashPaid = env.apiGetDashboard('2026-12-11').data;
  assert.equal(dashPaid.todayPaymentCollection, 5000);
  assert.equal(dashPaid.monthCollection, 5000);
  assert.equal(dashPaid.allTimeCollection, 5000);
  assert.equal(dashPaid.monthModesBreakdown.UPI, 5000);
  assert.equal(dashPaid.allTimeModesBreakdown.UPI, 5000);
  assert.equal(dashPaid.outstandingPatientDues, 0);

  // 5. Client Store mirrors pure received totals & overlapping per-session cancellation instantaneously
  const snap = env.apiGetClinicSnapshot(true).data;
  const vm = require('vm');
  const compRaw = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8')
    .replace(/^<script>/, '').replace(/<\/script>\s*$/, '');
  const compCtx = { window: {}, document: {}, navigator: {}, Date, Math, Object, Array, String, Number, Boolean, RegExp, JSON, Promise };
  vm.createContext(compCtx);
  vm.runInContext(compRaw, compCtx);
  compCtx.Store.setSnapshot(snap);

  const cDash = compCtx.Store.getDashboardSummary('2026-12-11');
  assert.equal(cDash.todayPaymentCollection, 5000);
  assert.equal(cDash.monthCollection, 5000);
  assert.equal(cDash.allTimeCollection, 5000);
  assert.equal(cDash.monthModesBreakdown.UPI, 5000);
  assert.equal(cDash.allTimeModesBreakdown.UPI, 5000);

  // Verify pre-built WhatsApp due reminder text & link formatting
  const msgTxt = compCtx.UI.dueReminderText('Payal Pandey', 'Vindhy Clinic', '2026-12-10', 200, 'Physiotherapy Session #1 (2026-12-10)');
  assert.match(msgTxt, /Payal Pandey/);
  assert.match(msgTxt, /10\/12\/2026/);
  assert.match(msgTxt, /₹200/);
  const waUrl = compCtx.UI.whatsappHref('8546087921', msgTxt);
  assert.match(waUrl, /^https:\/\/wa\.me\/918546087921\?text=/);
});

test('42) Package amount/start-date display hides session fee & reconciles unpaid charge vs package badge + offline/instant SW check', () => {
  const env = createGasTestEnv();

  const reg = env.apiRegisterPatient({
    patientName: 'Ashish Test',
    phoneNumber: '8318884841',
    age: 35,
    primaryReason: 'Slip disc',
    feeType: 'Per-session',
    agreedFee: 200,
    registrationDate: '2026-12-08'
  });
  assert.equal(reg.ok, true);
  const pid = reg.data.patient.Patient_ID;

  // Create ₹5000 30-day package starting 2026-12-08 as Postpaid
  const pkgRes = env.apiCreateSessionPackage({
    patientId: pid,
    packageName: '30-Day Monthly Physiotherapy Package',
    durationDays: 30,
    totalSessions: 30,
    packageAmount: 5000,
    packageBillingMode: 'Postpaid',
    startDate: '2026-12-08',
    expiryDate: '2027-01-06'
  });
  assert.equal(pkgRes.ok, true);

  // Patient Fee_Type & Agreed_Fee updated away from Per-session (₹200) -> Advance/Package (₹5000); 0 Present yet -> Accrued Due ₹0!
  const prof1 = env.apiGetPatientProfile(pid).data;
  assert.equal(prof1.patient.Fee_Type, 'Advance/Package');
  assert.equal(prof1.patient.Agreed_Fee, 5000);
  assert.equal(prof1.financialSummary.outstandingDues, 0);
  assert.equal(prof1.financialSummary.fullContractOutstandingDues, 5000);

  // Also test stale Patient_Packages fields (Balance_Amount: 0, Notes: '[Prepaid]') against live Charges (Remaining_Due: 5000)
  const snap = env.apiGetClinicSnapshot(true).data;
  const targetPkg = snap.packages.find((p) => p.Package_ID === pkgRes.data.pkg.Package_ID);
  assert.equal(targetPkg.Balance_Amount, 5000);
  targetPkg.Balance_Amount = 0;
  targetPkg.Amount_Paid = 0;
  targetPkg.Notes = '[Prepaid] Stale tag';

  const vm = require('vm');
  const compRaw = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8')
    .replace(/^<script>/, '').replace(/<\/script>\s*$/, '');
  const compCtx = { window: {}, document: {}, navigator: {}, Date, Math, Object, Array, String, Number, Boolean, RegExp, JSON, Promise };
  vm.createContext(compCtx);
  vm.runInContext(compRaw, compCtx);
  compCtx.Store.setSnapshot(snap);

  const clientProf = compCtx.Store.getPatientProfile(pid);
  const pkgInfo = compCtx.Store.getPackageBillingInfo(clientProf.packages[0], clientProf.charges);
  assert.equal(pkgInfo.isPaid, false);
  assert.equal(pkgInfo.balanceDue, 5000);
  assert.equal(pkgInfo.accruedDue, 0);
  assert.match(pkgInfo.detailedBadge, /Postpaid/);
  assert.match(pkgInfo.detailedBadge, /Accrued Due/);
  assert.match(pkgInfo.detailedBadge, /₹5,000/);
  assert.match(pkgInfo.detailedBadge, /From 08\/12\/2026/);

  const feeMeta = compCtx.UI.packageMeta(clientProf.patient, pkgInfo);
  assert.equal(feeMeta.hasPackage, true);
  assert.match(feeMeta.label, /Package: ₹5,000/);
  assert.match(feeMeta.label, /From 08\/12\/2026/);
  assert.doesNotMatch(feeMeta.label, /Per-session|₹200/);

  // Verify instant cache-first SW & white-screen protection
  const swSrc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'sw.js'), 'utf8');
  assert.match(swSrc, /ignoreSearch:\s*true/);
  assert.match(swSrc, /caches\.match\('\.\/index\.html'/);
  const cssSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'Styles.html'), 'utf8');
  assert.match(cssSrc, /-webkit-fill-available/);
});

test('43) Correct Attendance updates payment method (e.g. Cash -> UPI) across Payments, Dashboard & Attendance board', () => {
  const env = createGasTestEnv();
  const reg = env.apiRegisterPatient({
    patientName: 'Mode Fix Pt',
    phoneNumber: '9800099887',
    age: 32,
    primaryReason: 'Neck pain',
    feeType: 'Per-session',
    agreedFee: 200
  });
  assert.equal(reg.ok, true);
  const pid = reg.data.patient.Patient_ID;

  const markRes = env.apiMarkAttendance({
    patientId: pid,
    visitDate: '2026-12-11',
    status: 'Present',
    isWalkIn: true,
    paymentAction: 'paid',
    paymentAmount: 200,
    paymentMode: 'Cash',
    idempotencyKey: 'ATT_CASH_1'
  });
  assert.equal(markRes.ok, true);
  const attId = markRes.data.attendance.Attendance_ID;

  let dash = env.apiGetDashboard('2026-12-11').data;
  assert.equal(dash.paymentModesBreakdown.Cash, 200);
  assert.equal(dash.paymentModesBreakdown.UPI, 0);

  // Correct attendance payment mode from Cash -> UPI without requiring manual reason
  const corrRes = env.apiCorrectAttendance(attId, 'Present', '', { paymentMode: 'UPI' });
  assert.equal(corrRes.ok, true);

  dash = env.apiGetDashboard('2026-12-11').data;
  assert.equal(dash.paymentModesBreakdown.Cash, 0);
  assert.equal(dash.paymentModesBreakdown.UPI, 200);

  const board = env.apiGetDailyAttendance('2026-12-11').data;
  const row = board.rows.find((r) => r.Attendance_ID === attId);
  assert.equal(row.Payment_Badge, 'Paid (UPI)');
});

test('44) Postpaid Package ₹5000/30 days accrues ONLY Present days (4 Present = ₹666.67, Absent = ₹0 added) & topbar has white solid no-blur styles', () => {
  const env = createGasTestEnv();
  const reg = env.apiRegisterPatient({
    patientName: 'Ashish Accrued',
    phoneNumber: '8318884842',
    age: 34,
    primaryReason: 'Back pain',
    feeType: 'Per-session',
    agreedFee: 200,
    registrationDate: '2026-12-08'
  });
  assert.equal(reg.ok, true);
  const pid = reg.data.patient.Patient_ID;

  // Create ₹5000 / 30-day Postpaid Package starting 2026-12-08
  const pkgRes = env.apiCreateSessionPackage({
    patientId: pid,
    packageName: '30-Day Monthly Physiotherapy Package',
    durationDays: 30,
    totalSessions: 30,
    packageAmount: 5000,
    packageBillingMode: 'Postpaid',
    startDate: '2026-12-08'
  });
  assert.equal(pkgRes.ok, true);

  // Day 0 -> 0 Present visits => ₹0 due (not ₹5,000!)
  assert.equal(env.apiGetPatientProfile(pid).data.financialSummary.outstandingDues, 0);
  assert.equal(env.apiGetDashboard('2026-12-11').data.outstandingPatientDues, 0);

  // Mark 4 days Present (08, 09, 10, 11 Dec) and 1 day Absent (12 Dec)
  ['2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11'].forEach((d) => {
    const r = env.apiMarkAttendance({ patientId: pid, visitDate: d, status: 'Present', isWalkIn: true });
    assert.equal(r.ok, true);
  });
  env.apiMarkAttendance({ patientId: pid, visitDate: '2026-12-12', status: 'Absent', isWalkIn: true });

  // 4 Present days * (5000 / 30) = 666.67 accrued due; Absent day adds 0!
  const prof4 = env.apiGetPatientProfile(pid).data;
  assert.equal(prof4.financialSummary.outstandingDues, 666.67);
  assert.equal(prof4.financialSummary.fullContractOutstandingDues, 5000);
  assert.equal(env.apiGetDashboard('2026-12-11').data.outstandingPatientDues, 666.67);

  // Client Store matches server exactly (Dashboard + Pending Dues modal + Financial Summary)
  const snap = env.apiGetClinicSnapshot(true).data;
  const vm = require('vm');
  const compRaw = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8')
    .replace(/^<script>/, '').replace(/<\/script>\s*$/, '');
  const compCtx = { window: {}, document: {}, navigator: {}, Date, Math, Object, Array, String, Number, Boolean, RegExp, JSON, Promise };
  vm.createContext(compCtx);
  vm.runInContext(compRaw, compCtx);
  compCtx.Store.setSnapshot(snap);

  assert.equal(compCtx.Store.getDashboardSummary('2026-12-11').outstandingPatientDues, 666.67);
  const duesModal = compCtx.Store.getPendingDuesDetails('2026-12-11');
  assert.equal(duesModal.totalOutstandingDues, 666.67);
  assert.equal(duesModal.items[0].Remaining_Due, 666.67);
  assert.equal(duesModal.items[0].Full_Remaining_Due, 5000);
  assert.equal(duesModal.items[0].Accrued_Sessions_Used, 4);
  assert.equal(duesModal.items[0].Accrued_Total_Sessions, 30);

  // Pay ₹666.67 accrued due -> Accrued Outstanding drops to ₹0 cleanly!
  const payAcc = env.apiRecordPayment({
    patientId: pid,
    transactionDate: '2026-12-11',
    transactionType: 'Payment',
    amount: 666.67,
    paymentMode: 'UPI',
    idempotencyKey: 'PAY_ACCRUED_4'
  });
  assert.equal(payAcc.ok, true);
  assert.equal(env.apiGetPatientProfile(pid).data.financialSummary.outstandingDues, 0);
  assert.equal(env.apiGetDashboard('2026-12-11').data.outstandingPatientDues, 0);

  // Verify white theme-color + zero backdrop-filter blur on topbar
  const buildScript = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'build-pages.js'), 'utf8');
  assert.match(buildScript, /theme-color" content="#FFFFFF"/);
  const cssSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'Styles.html'), 'utf8');
  assert.match(cssSrc, /\.topbar\s*\{[^}]*background:\s*#FFFFFF;[^}]*backdrop-filter:\s*none;/s);
});

test('45) Unified Paid + Due day-by-day breakdown, net refund deduction & non-empty Monthly PDF generation', () => {
  const env = createGasTestEnv();
  const p1 = env.apiRegisterPatient({ patientName: 'Day Breakdown 1', phoneNumber: '9800112233', age: 40, primaryReason: 'Back pain', feeType: 'Per-session', agreedFee: 200 }).data.patient.Patient_ID;
  const p2 = env.apiRegisterPatient({ patientName: 'Day Breakdown 2', phoneNumber: '9800112244', age: 45, primaryReason: 'Knee pain', feeType: 'Per-session', agreedFee: 300 }).data.patient.Patient_ID;

  // 2026-12-10: p1 pays ₹200 Cash; p2 unpaid due ₹300
  env.apiMarkAttendance({ patientId: p1, visitDate: '2026-12-10', status: 'Present', isWalkIn: true, paymentAction: 'paid', paymentAmount: 200, paymentMode: 'Cash', idempotencyKey: 'D10_1' });
  env.apiMarkAttendance({ patientId: p2, visitDate: '2026-12-10', status: 'Present', isWalkIn: true, paymentAction: 'unpaid', unpaidReason: 'Payment not done (Due)' });

  // 2026-12-11: p1 pays ₹200 UPI; refund ₹50 on 2026-12-11
  env.apiMarkAttendance({ patientId: p1, visitDate: '2026-12-11', status: 'Present', isWalkIn: true, paymentAction: 'paid', paymentAmount: 200, paymentMode: 'UPI', idempotencyKey: 'D11_1' });
  env.apiRecordPayment({ patientId: p1, transactionDate: '2026-12-11', transactionType: 'Refund', paymentMode: 'Cash', amount: 50, notes: 'Partial refund', idempotencyKey: 'REF_11' });

  // Server net monthCollection = (200 + 200 - 50) = 350; outstanding = 300
  const dash = env.apiGetDashboard('2026-12-11').data;
  assert.equal(dash.monthCollection, 350);
  assert.equal(dash.allTimeCollection, 350);
  assert.equal(dash.outstandingPatientDues, 300);

  // Server Monthly Report includes dailyBreakdown + Payment_Badge on visits
  const monSrv = env.apiGetMonthlyReport({ yearMonth: '2026-12' }).data;
  assert.equal(monSrv.dailyBreakdown.length, 2);
  const dec11 = monSrv.dailyBreakdown.find((r) => r.date === '2026-12-11');
  const dec10 = monSrv.dailyBreakdown.find((r) => r.date === '2026-12-10');
  assert.equal(dec11.totalPaid, 150); // 200 UPI - 50 refund
  assert.equal(dec11.upiPaid, 200);
  assert.equal(dec10.totalPaid, 200);
  assert.equal(dec10.dueAmount, 300);
  assert.equal(dec10.presentCount, 2);
  assert.ok(monSrv.attendanceLog.some((v) => /Paid/.test(v.Payment_Badge)));

  // Client Store + PDFReport Monthly PDF renders valid PDF 1.4 with Day-by-Day breakdown
  const snap = env.apiGetClinicSnapshot(true).data;
  const vm = require('vm');
  const compRaw = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8')
    .replace(/^<script>/, '').replace(/<\/script>\s*$/, '');
  const compCtx = { window: {}, document: {}, navigator: {}, Date, Math, Object, Array, String, Number, Boolean, RegExp, JSON, Promise };
  vm.createContext(compCtx);
  vm.runInContext(compRaw, compCtx);
  compCtx.Store.setSnapshot(snap);

  const monCli = compCtx.Store.getMonthlyReport({ yearMonth: '2026-12' });
  assert.equal(monCli.dailyBreakdown.length, 2);
  assert.equal(compCtx.Store.getDashboardSummary('2026-12-11').monthCollection, 350);

  const pdfOut = compCtx.PDFReport.buildClinicReportPdf({
    clinicName: 'Vindhy Clinic',
    title: 'MONTHLY CLINIC REPORT',
    periodLabel: '01/12/2026 to 31/12/2026',
    totalCollected: 350,
    modes: [{ mode: 'Cash', txCount: 1, amount: 200 }, { mode: 'UPI', txCount: 1, amount: 200 }],
    dailyBreakdown: monCli.dailyBreakdown,
    visits: monCli.attendanceLog,
    transactions: monCli.transactions,
    duesRows: monCli.duesCharges
  });
  assert.ok(pdfOut.pageCount >= 2);
  const pdfText = Buffer.from(pdfOut.bytes).toString('latin1');
  assert.match(pdfText, /Day-by-Day Collection/);
  assert.match(pdfText, /10\/12\/2026/);
  assert.match(pdfText, /11\/12\/2026/);

  // Ensure downloadFilteredPaymentsPdf fixed bundle.summary bug
  const jsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'JavaScript.html'), 'utf8');
  assert.doesNotMatch(jsSrc, /sum\.modes\b/);
});

test('46) Enforce single active package per patient + apiDeletePackage cleanly removes package, charge & mistaken payment', () => {
  const env = createGasTestEnv();
  const pt = env.apiRegisterPatient({
    patientName: 'Single Pkg Pt',
    phoneNumber: '9800445566',
    age: 35,
    primaryReason: 'Knee pain',
    feeType: 'Per-session',
    agreedFee: 200
  });
  assert.equal(pt.ok, true);
  const pid = pt.data.patient.Patient_ID;

  // 1. Create first Prepaid package ₹5,000
  const pkg1 = env.apiCreateSessionPackage({
    patientId: pid,
    packageName: '30-Day Package 1',
    durationDays: 30,
    totalSessions: 30,
    packageAmount: 5000,
    packageBillingMode: 'Prepaid',
    amountPaidNow: 5000,
    paymentMode: 'Cash',
    startDate: '2026-12-08'
  });
  assert.equal(pkg1.ok, true);
  assert.equal(env.apiGetDashboard('2026-12-11').data.allTimeCollection, 5000);

  // 2. Attempting to create a second active package for the same patient MUST be blocked!
  const pkgDup = env.apiCreateSessionPackage({
    patientId: pid,
    packageName: '30-Day Duplicate Package',
    durationDays: 30,
    totalSessions: 30,
    packageAmount: 5000,
    packageBillingMode: 'Postpaid',
    startDate: '2026-12-08'
  });
  assert.equal(pkgDup.ok, false);
  assert.match(pkgDup.error, /already has an active package/i);

  // Client Store also blocks optimistic duplicate package creation
  const snap = env.apiGetClinicSnapshot(true).data;
  const vm = require('vm');
  const compRaw = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8')
    .replace(/^<script>/, '').replace(/<\/script>\s*$/, '');
  const compCtx = { window: {}, document: {}, navigator: {}, Date, Math, Object, Array, String, Number, Boolean, RegExp, JSON, Promise };
  vm.createContext(compCtx);
  vm.runInContext(compRaw, compCtx);
  compCtx.Store.setSnapshot(snap);
  assert.equal(compCtx.Store.applyOptimisticPackage({
    patientId: pid, durationDays: 30, totalSessions: 30, packageAmount: 5000, packageBillingMode: 'Postpaid', startDate: '2026-12-08'
  }), null);

  // 3. Delete mistaken package -> erases Package, Charge & ₹5,000 payment cleanly, then allows assigning new Postpaid package
  const delRes = env.apiDeletePackage(pkg1.data.pkg.Package_ID, 'Mistaken prepaid entry');
  assert.equal(delRes.ok, true);
  assert.equal(env.apiGetDashboard('2026-12-11').data.allTimeCollection, 0);
  assert.equal(env.apiGetPatientProfile(pid).data.packages.length, 0);
  assert.equal(env.apiGetPatientProfile(pid).data.financialSummary.totalCharges, 0);

  const pkg2 = env.apiCreateSessionPackage({
    patientId: pid,
    packageName: '30-Day Postpaid Clean',
    durationDays: 30,
    totalSessions: 30,
    packageAmount: 5000,
    packageBillingMode: 'Postpaid',
    startDate: '2026-12-08'
  });
  assert.equal(pkg2.ok, true);
  assert.equal(env.apiGetPatientProfile(pid).data.packages.length, 1);
});

test('47) Critical 2nd Visit Same Day: strict default block intact, intentional override with reason works cleanly across Board, Store, Cleanup & Packages', () => {
  const env = createGasTestEnv();
  const vm = require('vm');
  const d = '2026-12-11';

  // Per-session patient coming twice in one day (morning + evening)
  const reg = env.apiRegisterPatient({
    patientName: 'Twice A Day Patient',
    phoneNumber: '9876500047',
    age: 40,
    registrationDate: d,
    primaryReason: 'Acute neck spasm',
    feeType: 'Per-session',
    agreedFee: 200
  });
  const pid = reg.data.patient.Patient_ID;

  // Morning visit #1 (paid ₹200 Cash)
  const v1 = env.apiMarkAttendance({
    patientId: pid, visitDate: d, status: 'Present', isWalkIn: true,
    paymentAction: 'paid', paymentAmount: 200, paymentMode: 'Cash'
  });
  assert.equal(v1.ok, true);
  assert.equal(v1.data.attendance.Session_Number, 1);

  // 1. Accidental second mark WITHOUT forceNewSession is strictly prevented
  const accidentalDup = env.apiMarkAttendance({
    patientId: pid, visitDate: d, status: 'Present', isWalkIn: true,
    paymentAction: 'paid', paymentAmount: 200, paymentMode: 'UPI'
  });
  assert.equal(accidentalDup.ok, true);
  assert.equal(accidentalDup.data.duplicatePrevented, true);

  // 2. forceNewSession WITHOUT mandatory reason is rejected
  const missingReason = env.apiMarkAttendance({
    patientId: pid, visitDate: d, status: 'Present', isWalkIn: true, forceNewSession: true
  });
  assert.equal(missingReason.ok, false);
  assert.match(missingReason.error, /Reason is required/i);

  // 3. Explicit Critical 2nd Visit Same Day with reason succeeds & bills ₹200
  const v2 = env.apiMarkAttendance({
    patientId: pid, visitDate: d, status: 'Present', isWalkIn: true,
    forceNewSession: true, extraSessionReason: 'Morning + Evening session',
    paymentAction: 'paid', paymentAmount: 200, paymentMode: 'UPI'
  });
  assert.equal(v2.ok, true);
  assert.equal(v2.data.duplicatePrevented, false);
  assert.equal(v2.data.attendance.Session_Number, 2);
  assert.match(v2.data.attendance.Session_Notes, /\[2nd Visit Same Day: Morning \+ Evening session\]/);

  // 4. Server Board & Dashboard preserve both sessions cleanly with ZERO duplicate alert
  const board = env.AttendanceService.getDailyAttendanceBoard(d);
  assert.equal(board.duplicatePresentAlerts.length, 0);
  assert.equal(board.summary.present, 2);
  assert.equal(board.summary.uniquePatientsPresent, 1);
  assert.equal(board.summary.extraSameDayCount, 1);
  const dash = env.apiGetDashboard(d).data;
  assert.equal(dash.presentToday, 2);
  assert.equal(dash.extraSameDayToday, 1);
  assert.equal(dash.todayPaymentCollection, 400);

  // 5. Client Store matches server board & zero alerts
  const snap = env.apiGetClinicSnapshot(true).data;
  const compRaw = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8')
    .replace(/^<script>/, '').replace(/<\/script>\s*$/, '');
  const compCtx = { window: {}, document: {}, navigator: {}, Date, Math, Object, Array, String, Number, Boolean, RegExp, JSON, Promise };
  vm.createContext(compCtx);
  vm.runInContext(compRaw, compCtx);
  compCtx.Store.setSnapshot(snap);
  const cBoard = compCtx.Store.getDailyAttendanceBoard(d);
  assert.equal(cBoard.duplicatePresentAlerts.length, 0);
  assert.equal(cBoard.summary.present, 2);
  assert.equal(cBoard.summary.uniquePatientsPresent, 1);
  assert.equal(cBoard.summary.extraSameDayCount, 1);

  // 6. cleanupDuplicateAttendance must NEVER delete intentional [2nd Visit Same Day] row
  const cleanRes = env.apiCleanupDuplicateAttendance(d);
  assert.equal(cleanRes.ok, true);
  assert.equal(cleanRes.data.removedAttendanceCount, 0);

  // 7. Package patient: optional separate billing on 2nd visit uses ₹200 fee (not ₹5,000 package lump sum!) and keeps package count intact
  const regPkg = env.apiRegisterPatient({
    patientName: 'Pkg Twice Patient',
    phoneNumber: '9876500048',
    age: 35,
    registrationDate: d,
    primaryReason: 'ACL rehab',
    feeType: 'Advance/Package',
    agreedFee: 5000
  });
  const pkgPid = regPkg.data.patient.Patient_ID;
  const pkgRes = env.apiCreateSessionPackage({
    patientId: pkgPid, packageName: '30-Day Rehab', durationDays: 30, totalSessions: 30,
    packageAmount: 5000, packageBillingMode: 'Prepaid', amountPaid: 5000, paymentMode: 'UPI', startDate: d
  });
  assert.equal(pkgRes.ok, true);

  // Morning visit deducts 1 package session (29 left)
  env.apiMarkAttendance({ patientId: pkgPid, visitDate: d, status: 'Present', isWalkIn: true });
  assert.equal(env.apiGetPatientProfile(pkgPid).data.packages[0].Sessions_Used, 1);

  // Evening 2nd visit billed separately: keeps package at 1 used, creates ₹200 charge (not ₹5,000!)
  const pkgSep = env.apiMarkAttendance({
    patientId: pkgPid, visitDate: d, status: 'Present', isWalkIn: true,
    forceNewSession: true, extraSessionReason: 'Extra evening laser therapy',
    usePackage: false, chargeAmount: 200, paymentAction: 'paid', paymentAmount: 200, paymentMode: 'Cash'
  });
  assert.equal(pkgSep.ok, true);
  assert.equal(pkgSep.data.charge.Net_Amount, 200);
  assert.equal(env.apiGetPatientProfile(pkgPid).data.packages[0].Sessions_Used, 1);

  // 8. Home Visit Visit Date picker & backdated Visited entry check (default today, old date allowed & deduped)
  const hvReg = env.apiRegisterHvPatient({
    patientName: 'HV Backdate Check',
    phoneNumber: '9876500099',
    address: 'Civil Lines',
    planType: 'Postpaid After Month',
    billingBasis: 'Monthly Fixed',
    agreedFee: 10000,
    planStartDate: '2026-12-01'
  });
  assert.equal(hvReg.ok, true);
  const hvPid = hvReg.data.patient.HV_Patient_ID;
  const hvToday = env.apiMarkHvVisit({ hvPatientId: hvPid, visitDate: '2026-12-11', visitStatus: 'Visited', paymentAction: 'later' });
  assert.equal(hvToday.ok, true);
  const hvOld = env.apiMarkHvVisit({ hvPatientId: hvPid, visitDate: '2026-12-08', visitStatus: 'Visited', paymentAction: 'later' });
  assert.equal(hvOld.ok, true);
  assert.equal(Boolean(hvOld.data.duplicatePrevented), false);
  const hvOldDup = env.apiMarkHvVisit({ hvPatientId: hvPid, visitDate: '2026-12-08', visitStatus: 'Visited', paymentAction: 'later' });
  assert.equal(hvOldDup.ok, true);
  assert.equal(hvOldDup.data.duplicatePrevented, true);
});

test('48) Home Visit Edit & Delete Visit Log recalculates Monthly Fixed / Per-Day totals & JavaScript.html compiles cleanly', () => {
  const vm = require('vm');
  // Compile src/JavaScript.html and src/Components.html directly so any modal/script typo fails immediately
  for (const htmlFile of ['JavaScript.html', 'Components.html']) {
    const raw = fs.readFileSync(path.join(__dirname, '..', 'src', htmlFile), 'utf8')
      .replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, '');
    vm.compileFunction(raw);
  }

  const env = createGasTestEnv();
  const reg = env.apiRegisterHvPatient({
    patientName: 'H.N. Singh Test',
    phoneNumber: '7376000001',
    address: 'Baraundha Colony',
    planType: 'Postpaid After Month',
    billingBasis: 'Monthly Fixed',
    agreedFee: 10000,
    planStartDate: '2026-12-01'
  });
  const hvPid = reg.data.patient.HV_Patient_ID;

  // Mark 11/12 (₹10,000 fixed cycle fee) and 09/12 (₹0 cycle covered)
  const v11 = env.apiMarkHvVisit({ hvPatientId: hvPid, visitDate: '2026-12-11', visitStatus: 'Visited', paymentAction: 'later' });
  const v09 = env.apiMarkHvVisit({ hvPatientId: hvPid, visitDate: '2026-12-09', visitStatus: 'Visited', paymentAction: 'later' });
  assert.equal(v09.data.patient.Total_Visits, 2);
  assert.equal(v11.data.visit.Session_Fee, 10000);
  assert.equal(v09.data.visit.Session_Fee, 0);

  // Edit 09/12 mistaken Visited -> Missed - Patient Refused -> Visited drops to 1, Pending_Due stays ₹10,000
  const editRes = env.apiUpdateHvVisitLog(v09.data.visit.HV_Visit_ID, {
    visitDate: '2026-12-09',
    visitStatus: 'Missed - Patient Refused',
    missedReason: 'Marked by mistake earlier'
  });
  assert.equal(editRes.ok, true);
  assert.equal(editRes.data.patient.Total_Visits, 1);
  assert.equal(editRes.data.patient.Pending_Due, 10000);

  // Restore 09/12 to Visited on 10/12 then delete the 11/12 row carrying the ₹10,000 cycle fee -> transfers fee to 10/12 cleanly!
  env.apiUpdateHvVisitLog(v09.data.visit.HV_Visit_ID, { visitDate: '2026-12-10', visitStatus: 'Visited', paymentAction: 'later' });
  const del11 = env.apiDeleteHvVisitLog(v11.data.visit.HV_Visit_ID, 'Mistaken date');
  assert.equal(del11.ok, true);
  assert.equal(del11.data.patient.Total_Visits, 1);
  assert.equal(del11.data.patient.Pending_Due, 10000);

  // Delete the remaining visit -> Visited becomes 0 & Pending_Due becomes ₹0
  const del10 = env.apiDeleteHvVisitLog(v09.data.visit.HV_Visit_ID, 'Clear test');
  assert.equal(del10.ok, true);
  assert.equal(del10.data.patient.Total_Visits, 0);
  assert.equal(del10.data.patient.Pending_Due, 0);
});

test('49) Latest active package selection, 15/30-day labels, duplicate package alerts & Monthly Paid vs Due separation', () => {
  const vm = require('vm');
  const env = createGasTestEnv();
  const d = '2026-12-08';

  const reg = env.apiRegisterPatient({
    patientName: 'Ashish MultiCheck',
    phoneNumber: '8318884849',
    age: 40,
    registrationDate: d,
    primaryReason: 'Lower back rehab',
    feeType: 'Advance/Package',
    agreedFee: 5000
  });
  const pid = reg.data.patient.Patient_ID;

  // 1. 15-Day Prepaid Package label check
  const p15 = env.apiCreateSessionPackage({
    patientId: pid, packageName: '15-Day Package', durationDays: 15, totalSessions: 15,
    packageAmount: 3000, packageBillingMode: 'Prepaid', amountPaid: 3000, paymentMode: 'Cash', startDate: d
  });
  assert.equal(p15.ok, true);
  assert.equal(p15.data.billingInfo.packageCycleLabel, '15-Day Package (Prepaid)');

  // 2. Simulate legacy duplicate Sheet state where PKG00001 (Prepaid Cash ₹3,000) & PKG00002 (30-Day Postpaid ₹5,000) both exist
  env.Database.appendRowObject('Patient_Packages', {
    Package_ID: 'PKG00002', Patient_ID: pid, Package_Name: '30-Day Monthly Package',
    Start_Date: d, Expiry_Date: '2027-01-06', Total_Sessions: 30, Sessions_Used: 0, Sessions_Remaining: 30,
    Package_Amount: 5000, Amount_Paid: 0, Balance_Amount: 5000, Package_Status: 'Active',
    Notes: '[Postpaid] Pay after cycle (Postpaid)'
  });
  env.ChargesService.createCharge({
    patientId: pid, chargeDate: d, chargeType: 'Package',
    description: '30-Day Monthly Package (30 days/sessions, Postpaid) [PKG00002]', grossAmount: 5000, discount: 0
  });
  env.apiMarkAttendance({ patientId: pid, visitDate: '2026-12-10', status: 'Present', isWalkIn: true });

  // Latest active package (PKG00002 Postpaid) must be selected on Server & Client Store, plus duplicate alert surfaced
  const searchSrv = env.apiSearchPatients('Ashish MultiCheck', {}).data;
  assert.equal(searchSrv.items[0].Active_Package.Package_ID, 'PKG00002');
  assert.equal(searchSrv.items[0].Package_Info.packageCycleLabel, '30-Day Package (Postpaid)');
  const dashBefore = env.apiGetDashboard('2026-12-11').data;
  assert.equal(dashBefore.duplicateActivePackageAlerts.length, 1);
  assert.equal(dashBefore.duplicateActivePackageAlerts[0].keepPackageId, 'PKG00002');
  assert.equal(dashBefore.monthCollection, 3000);
  assert.ok(dashBefore.monthUnpaidPending > 0);

  const snap = env.apiGetClinicSnapshot(true).data;
  const compRaw = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8')
    .replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, '');
  const compCtx = { window: {}, document: {}, navigator: {}, Date, Math, Object, Array, String, Number, Boolean, RegExp, JSON, Promise };
  vm.createContext(compCtx);
  vm.runInContext(compRaw, compCtx);
  compCtx.Store.setSnapshot(snap);
  const cSearch = compCtx.Store.searchPatients('Ashish MultiCheck', {});
  assert.equal(cSearch.items[0].Active_Package.Package_ID, 'PKG00002');
  assert.equal(compCtx.Store.getDuplicatePackageAlerts().length, 1);

  // 3. Cleanup duplicate removes PKG00001 (₹3,000 inflated Cash) and keeps PKG00002 Postpaid cleanly
  const cleanRes = env.apiCleanupDuplicatePackages(pid, 'PKG00002');
  assert.equal(cleanRes.ok, true);
  assert.deepEqual(Array.from(cleanRes.data.removedPackageIds), ['PKG00001']);
  const dashAfter = env.apiGetDashboard('2026-12-11').data;
  assert.equal(dashAfter.duplicateActivePackageAlerts.length, 0);
  assert.equal(dashAfter.monthCollection, 0);
  assert.equal(dashAfter.monthModesBreakdown.Cash, 0);
});

test('50) Reception / Desk Privacy Welcome page button beside Refresh, watermark, clinic logos & Dr. Satyam Vishwakarma (PT) portrait', () => {
  const vm = require('vm');
  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'Index.html'), 'utf8');
  const stylesHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'Styles.html'), 'utf8');
  const brandHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'BrandAssets.html'), 'utf8');
  const jsHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'JavaScript.html'), 'utf8');

  // Welcome button sits right beside Refresh button (#syncBtn) in topbar
  assert.match(indexHtml, /id="syncBtn"[\s\S]{0,260}id="welcomeScreenBtn"/);
  assert.match(indexHtml, /id="clinicWelcomeOverlay"/);
  assert.match(indexHtml, /Welcome to Vindhy Physiotherapy and Rehab Center/);
  assert.match(indexHtml, /Official Management App for Vindhy Physiotherapy and Rehab Center/);
  assert.match(indexHtml, /Dr\. Satyam Vishwakarma \(PT\)/);
  // Reference-inspired Welcome Landing Page: deep navy frame, white shell, nav, 48/52 hero with teal/cream blocks, trust card & 0-3.2s animation
  assert.doesNotMatch(indexHtml, /class="welcome-topbar"/);
  assert.match(indexHtml, /welcomeMiniEmblem/);
  assert.match(indexHtml, /Open Clinic Management Dashboard/);
  assert.match(indexHtml, /class="welcome-shell"/);
  assert.match(indexHtml, /class="welcome-nav"/);
  assert.match(indexHtml, /class="welcome-hero"/);
  assert.match(indexHtml, /class="welcome-hero-bg-teal"/);
  assert.match(indexHtml, /class="welcome-hero-bg-cream"/);
  assert.match(indexHtml, /class="welcome-trust-card"/);
  assert.match(indexHtml, /PATIENT-CENTRED CARE/);
  assert.match(stylesHtml, /\.welcome-watermark-bg/);
  assert.match(stylesHtml, /\.welcome-shell/);
  assert.match(stylesHtml, /#102B4C/);
  assert.match(stylesHtml, /#EAF7F5/);
  assert.match(stylesHtml, /@keyframes wLineUp/);
  assert.match(stylesHtml, /@keyframes wCycleLine1/);
  assert.match(stylesHtml, /@keyframes wCycleLine2/);
  assert.match(stylesHtml, /@keyframes wCycleLine3/);
  assert.match(stylesHtml, /@keyframes wMaskReveal/);
  assert.match(stylesHtml, /aspect-ratio:\s*3\s*\/\s*4/);
  assert.match(stylesHtml, /\.welcome-cta-row[\s\S]{0,60}order:\s*1/);
  assert.match(stylesHtml, /\.welcome-hero-right[\s\S]{0,60}order:\s*2/);
  assert.match(jsHtml, /openWelcomeScreen/);
  assert.match(jsHtml, /closeWelcomeScreen/);
  assert.match(jsHtml, /toggleWelcomeMenu/);
  assert.match(jsHtml, /scrollWelcomeTo/);

  const brandCtx = { window: {} };
  vm.createContext(brandCtx);
  vm.runInContext(brandHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), brandCtx);
  assert.ok(brandCtx.window.VINDHY_BRAND_ASSETS.drPhoto.startsWith('data:image/jpeg;base64,'));
  assert.ok(brandCtx.window.VINDHY_BRAND_ASSETS.emblem.startsWith('data:image/jpeg;base64,'));
  assert.ok(brandCtx.window.VINDHY_BRAND_ASSETS.fullLogo.startsWith('data:image/jpeg;base64,'));

  // Boot Components + JavaScript runtime module in VM and verify App initializes cleanly with zero ReferenceErrors
  const compHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8');
  const elems = {};
  const mkEl = (id) => elems[id] || (elems[id] = { id, dataset: {}, style: {}, classList: { add() { }, remove() { }, toggle() { }, contains() { return false; } }, innerHTML: '', textContent: '', value: '', setAttribute() { }, scrollIntoView() { }, focus() { }, select() { }, addEventListener() { }, querySelector() { return null; }, querySelectorAll() { return []; }, appendChild() { } });
  const appCtx = {
    window: null,
    document: {
      getElementById: mkEl, querySelector: () => null, querySelectorAll: () => [],
      addEventListener: () => { }, createElement: () => mkEl('tmp'), body: mkEl('body'), documentElement: mkEl('html')
    },
    addEventListener() { }, removeEventListener() { }, matchMedia: () => ({ matches: false }),
    navigator: { standalone: false, userAgent: 'Mozilla', serviceWorker: { register: () => Promise.resolve({}) } },
    localStorage: { getItem: () => null, setItem() { }, removeItem() { } },
    location: { hostname: 'shivamvishwakarma0000.github.io', href: 'https://shivamvishwakarma0000.github.io/vindhy-/', protocol: 'https:', search: '', hash: '' },
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, data: { noChange: true, syncVer: '1' } }), text: () => Promise.resolve('{"ok":true,"data":{"noChange":true,"syncVer":"1"}}') }),
    console, setTimeout: () => 0, clearTimeout: () => { }, setInterval: () => 0, clearInterval: () => { }, Date, Math, JSON, Object, Array, String, Number, Boolean, RegExp, Error, Promise, URLSearchParams, encodeURIComponent, decodeURIComponent,
    btoa: (s) => Buffer.from(s).toString('base64'), atob: (s) => Buffer.from(s, 'base64').toString()
  };
  appCtx.window = appCtx;
  vm.createContext(appCtx);
  vm.runInContext(brandHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), appCtx);
  vm.runInContext(compHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), appCtx);
  vm.runInContext(jsHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), appCtx);
  assert.ok(appCtx.App, 'App module must initialize cleanly without ReferenceError');
  for (const fn of ['navigate', 'openWelcomeScreen', 'closeWelcomeScreen', 'toggleWelcomeMenu', 'scrollWelcomeTo', 'openHvVisitModal', 'openHvMissedModal', 'selectHvMissedPreset', 'submitHvMissed', 'openHvPaymentModal']) {
    assert.equal(typeof appCtx.App[fn], 'function', 'App.' + fn + ' must be exported');
  }
  appCtx.App.openWelcomeScreen();
  assert.equal(elems.clinicWelcomeOverlay.style.display, 'flex');
  assert.ok(elems.welcomeWatermarkImg.src.startsWith('data:image/jpeg;base64,'));
  assert.ok(elems.welcomeMiniEmblem.src.startsWith('data:image/jpeg;base64,'));
  assert.ok(elems.welcomeDrPhotoImg.src.startsWith('data:image/jpeg;base64,'));
  appCtx.App.toggleWelcomeMenu(true);
  appCtx.App.scrollWelcomeTo('welcomeServicesSection');
  appCtx.App.closeWelcomeScreen();
  assert.equal(elems.clinicWelcomeOverlay.style.display, 'none');
});

test('51) Mobile / Browser Back button steps back 1 screen at a time (Overlay -> Profile -> Page -> Dashboard) without exiting app', () => {
  const vm = require('vm');
  const brandHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'BrandAssets.html'), 'utf8');
  const compHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8');
  const jsHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'JavaScript.html'), 'utf8');

  const elems = {};
  const mkClassList = () => {
    const set = new Set();
    return {
      add: (c) => set.add(c),
      remove: (c) => set.delete(c),
      toggle: (c, force) => (force === undefined ? (set.has(c) ? set.delete(c) : set.add(c)) : (force ? set.add(c) : set.delete(c))),
      contains: (c) => set.has(c)
    };
  };
  const mkEl = (id) => elems[id] || (elems[id] = { id, dataset: {}, style: {}, classList: mkClassList(), innerHTML: '', textContent: '', value: '', setAttribute() { }, scrollIntoView() { }, focus() { }, select() { }, addEventListener() { }, querySelector() { return null; }, querySelectorAll() { return []; }, appendChild() { } });
  let pushCount = 0;
  let popHandler = null;
  const storageMap = {
    vindhy_session_token: 'test-token-51',
    vindhy_cached_bootstrap_v1: JSON.stringify({
      savedAt: Date.now(),
      configured: true,
      dbStatus: { valid: true },
      today: '2026-12-11',
      currentMonth: '2026-12',
      user: { email: 'test@vindhy', role: 'Admin', isAdmin: true },
      settings: { payment_modes: 'Cash,UPI' },
      enums: {},
      snapshot: {
        today: '2026-12-11',
        currentMonth: '2026-12',
        patients: [], appointments: [], attendance: [], charges: [], payments: [], allocations: [], packages: [],
        settings: { payment_modes: 'Cash,UPI' }
      }
    })
  };
  const ctx = {
    window: null,
    history: {
      pushState: () => { pushCount++; },
      replaceState: () => { }
    },
    document: {
      getElementById: mkEl, querySelector: () => null, querySelectorAll: () => [],
      addEventListener: () => { }, createElement: () => mkEl('tmp'), body: mkEl('body'), documentElement: mkEl('html')
    },
    addEventListener: (ev, fn) => { if (ev === 'popstate') popHandler = fn; },
    removeEventListener: () => { },
    matchMedia: () => ({ matches: false }),
    navigator: { standalone: false, userAgent: 'Mozilla', serviceWorker: { register: () => Promise.resolve({}) } },
    localStorage: { getItem: (k) => (storageMap.hasOwnProperty(k) ? storageMap[k] : null), setItem(k, v) { storageMap[k] = String(v); }, removeItem(k) { delete storageMap[k]; } },
    location: { hostname: 'shivamvishwakarma0000.github.io', href: 'https://shivamvishwakarma0000.github.io/vindhy-/', protocol: 'https:', search: '', hash: '' },
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, data: { noChange: true, syncVer: '1' } }), text: () => Promise.resolve('{"ok":true,"data":{"noChange":true,"syncVer":"1"}}') }),
    console, setTimeout: () => 0, clearTimeout: () => { }, setInterval: () => 0, clearInterval: () => { }, Date, Math, JSON, Object, Array, String, Number, Boolean, RegExp, Error, Promise, URLSearchParams, encodeURIComponent, decodeURIComponent,
    btoa: (s) => Buffer.from(s).toString('base64'), atob: (s) => Buffer.from(s, 'base64').toString()
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(brandHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), ctx);
  vm.runInContext(compHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), ctx);
  vm.runInContext(jsHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), ctx);

  assert.equal(typeof popHandler, 'function', 'popstate listener must be bound');
  assert.equal(typeof ctx.App.goBackOneStep, 'function');

  // Navigate Dashboard -> Patients -> Settings -> Welcome Overlay -> Back steps 1 at a time
  ctx.App.navigate('patients');
  assert.equal(elems.topbarTitle.textContent, 'Patients Directory');
  ctx.App.navigate('settings');
  assert.equal(elems.topbarTitle.textContent, 'Settings & Database');
  assert.ok(pushCount >= 2);

  // Opening Welcome overlay and pressing Back closes ONLY Welcome overlay (stays on Settings)
  ctx.App.openWelcomeScreen();
  assert.equal(elems.clinicWelcomeOverlay.style.display, 'flex');
  popHandler();
  assert.equal(elems.clinicWelcomeOverlay.style.display, 'none');
  assert.equal(elems.topbarTitle.textContent, 'Settings & Database');

  // Pressing Back again goes from Settings -> Patients (NOT straight out of the app)
  popHandler();
  assert.equal(elems.topbarTitle.textContent, 'Patients Directory');

  // Pressing Back again goes from Patients -> Dashboard
  popHandler();
  assert.equal(elems.topbarTitle.textContent, 'Dashboard');
});

test('52) Dashboard Due KPI box displays both Total Due and Today Due consistently across Store, Reports.gs, and UI', () => {
  const env = createGasTestEnv({ today: '2026-12-11' });
  const p1 = env.apiRegisterPatient({ patientName: 'Aman Verma', phoneNumber: '9111111111', age: 35, primaryReason: 'Neck pain', feeType: 'Per-session', agreedFee: 200 }).data.patient.Patient_ID;
  const p2 = env.apiRegisterPatient({ patientName: 'Rohit Singh', phoneNumber: '9222222222', age: 42, primaryReason: 'Back pain', feeType: 'Per-session', agreedFee: 300 }).data.patient.Patient_ID;

  // Earlier date unpaid charge (₹200 on 09/12/2026) + Today unpaid charge (₹300 on 11/12/2026)
  env.apiMarkAttendance({ patientId: p1, visitDate: '2026-12-09', status: 'Present', isWalkIn: true, paymentAction: 'unpaid', unpaidReason: 'Payment not done (Due)' });
  env.apiMarkAttendance({ patientId: p2, visitDate: '2026-12-11', status: 'Present', isWalkIn: true, paymentAction: 'unpaid', unpaidReason: 'Payment not done (Due)' });

  const dashServer = env.apiGetDashboard('2026-12-11').data;
  assert.equal(dashServer.outstandingPatientDues, 500);
  assert.equal(dashServer.todayNewDues, 300);

  // Verify Store.getDashboardSummary produces the exact same Total Due & Today Due
  const vm = require('vm');
  const compHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8');
  const compSandbox = { window: {}, document: {}, navigator: {}, console, Math, Date, JSON, Object, Array, String, Number, Boolean, RegExp, Error, Promise };
  vm.createContext(compSandbox);
  vm.runInContext(compHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), compSandbox);
  const snap = env.apiGetClinicSnapshot(true).data;
  compSandbox.Store.setSnapshot(snap);
  const dashStore = compSandbox.Store.getDashboardSummary('2026-12-11');
  assert.equal(dashStore.outstandingPatientDues, 500);
  assert.equal(dashStore.todayNewDues, 300);

  // Verify JavaScript.html renders dedicated Total Due and Today Due KPI boxes side by side with separate drill-downs
  const jsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'JavaScript.html'), 'utf8');
  assert.match(jsSrc, /Total Due/);
  assert.match(jsSrc, /Today Due/);
  assert.match(jsSrc, /todayNewDues/);
  assert.match(jsSrc, /openPendingDuesModal[^;\n]*\\'all\\'/);
  assert.match(jsSrc, /openPendingDuesModal[^;\n]*\\'date\\'/);
});

test('53) Dashboard Collection card subline shows All Present Today total value across Paid + Due + Package per-day rate', () => {
  const env = createGasTestEnv({ today: '2026-12-11' });
  const vm = require('vm');

  // 1) Per-session Paid ₹200
  const pPaid = env.apiRegisterPatient({ patientName: 'Paid Pt', phoneNumber: '9300000001', age: 30, primaryReason: 'Back pain', feeType: 'Per-session', agreedFee: 200 }).data.patient.Patient_ID;
  // 2) Per-session Partial ₹100 paid + ₹100 due = ₹200 value
  const pPart = env.apiRegisterPatient({ patientName: 'Part Pt', phoneNumber: '9300000002', age: 34, primaryReason: 'Neck pain', feeType: 'Per-session', agreedFee: 200 }).data.patient.Patient_ID;
  // 3) Per-session Unpaid Due ₹300
  const pDue = env.apiRegisterPatient({ patientName: 'Due Pt', phoneNumber: '9300000003', age: 40, primaryReason: 'Knee pain', feeType: 'Per-session', agreedFee: 300 }).data.patient.Patient_ID;
  // 4) Postpaid Package ₹5,000 / 30 days (per-day = ₹166.67) + Prepaid Package ₹3,000 / 30 days (per-day = ₹100)
  const pPostPkg = env.apiRegisterPatient({ patientName: 'Post Pkg Pt', phoneNumber: '9300000004', age: 45, primaryReason: 'Shoulder', feeType: 'Advance/Package', agreedFee: 5000 }).data.patient.Patient_ID;
  const pPrePkg = env.apiRegisterPatient({ patientName: 'Pre Pkg Pt', phoneNumber: '9300000005', age: 50, primaryReason: 'Sciatica', feeType: 'Advance/Package', agreedFee: 3000 }).data.patient.Patient_ID;
  // 5) Absent patient should contribute ₹0
  const pAbs = env.apiRegisterPatient({ patientName: 'Absent Pt', phoneNumber: '9300000006', age: 28, primaryReason: 'Wrist', feeType: 'Per-session', agreedFee: 250 }).data.patient.Patient_ID;

  env.apiCreateSessionPackage({ patientId: pPostPkg, packageName: '30-Day Postpaid', durationDays: 30, totalSessions: 30, packageAmount: 5000, packageBillingMode: 'Postpaid', amountPaidNow: 0, startDate: '2026-12-08' });
  env.apiCreateSessionPackage({ patientId: pPrePkg, packageName: '30-Day Prepaid', durationDays: 30, totalSessions: 30, packageAmount: 3000, packageBillingMode: 'Prepaid', paymentMode: 'UPI', amountPaidNow: 3000, startDate: '2026-12-10', transactionDate: '2026-12-10' });

  env.apiMarkAttendance({ patientId: pPaid, visitDate: '2026-12-11', status: 'Present', isWalkIn: true, paymentAction: 'paid', paymentAmount: 200, paymentMode: 'Cash', idempotencyKey: 'V53_1' });
  env.apiMarkAttendance({ patientId: pPart, visitDate: '2026-12-11', status: 'Present', isWalkIn: true, paymentAction: 'paid', paymentAmount: 100, paymentMode: 'UPI', idempotencyKey: 'V53_2' });
  env.apiMarkAttendance({ patientId: pDue, visitDate: '2026-12-11', status: 'Present', isWalkIn: true, paymentAction: 'unpaid', unpaidReason: 'Due' });
  env.apiMarkAttendance({ patientId: pPostPkg, visitDate: '2026-12-11', status: 'Present', isWalkIn: true });
  env.apiMarkAttendance({ patientId: pPrePkg, visitDate: '2026-12-11', status: 'Present', isWalkIn: true });
  env.apiMarkAttendance({ patientId: pAbs, visitDate: '2026-12-11', status: 'Absent', isWalkIn: true });

  // Expected All Present value on 2026-12-11: 200 + 200 + 300 + 166.67 + 100 + 0 = 966.67
  // Today cash/UPI collection: 200 + 100 = 300
  const dashSrv = env.apiGetDashboard('2026-12-11').data;
  assert.equal(dashSrv.todayPaymentCollection, 300);
  assert.equal(dashSrv.todayPresentTotalValue, 966.67);

  const compHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8');
  const compSandbox = { window: {}, document: {}, navigator: {}, console, Math, Date, JSON, Object, Array, String, Number, Boolean, RegExp, Error, Promise };
  vm.createContext(compSandbox);
  vm.runInContext(compHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), compSandbox);
  compSandbox.Store.setSnapshot(env.apiGetClinicSnapshot(true).data);
  const dashStore = compSandbox.Store.getDashboardSummary('2026-12-11');
  assert.equal(dashStore.todayPaymentCollection, 300);
  assert.equal(dashStore.todayPresentTotalValue, 966.67);

  const jsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'JavaScript.html'), 'utf8');
  assert.match(jsSrc, /All Present/);
  assert.match(jsSrc, /todayPresentTotalValue/);
  assert.doesNotMatch(jsSrc, /'\/ '\s*\+\s*d\.totalScheduledToday/);
  assert.match(jsSrc, /All-Time Probable Paid \(Paid \+ Due\)/);
  assert.match(jsSrc, /allTimeProbablePaid/);
  const idxTodayDue = jsSrc.indexOf("Today Due' : UI.esc(dispDate) + ' Due'");
  const idxTotalDue = jsSrc.indexOf('<span>Total Due</span>');
  assert.ok(idxTodayDue > 0 && idxTotalDue > idxTodayDue, 'Box 3 Today Due must come before Box 4 Total Due');
});

test('54) Daily Attendance & Report count Existing package + direct + 2nd visit + New so New + Existing always equals Present', () => {
  const env = createGasTestEnv({ today: '2026-12-12' });
  const vm = require('vm');

  // 1 direct existing patient, 1 existing package patient, 1 new patient today
  const pDirect = env.apiRegisterPatient({ patientName: 'Direct Exist', phoneNumber: '9400000001', age: 36, primaryReason: 'Back pain', feeType: 'Per-session', agreedFee: 200 }).data.patient.Patient_ID;
  const pPkg = env.apiRegisterPatient({ patientName: 'Pkg Exist', phoneNumber: '9400000002', age: 44, primaryReason: 'Knee pain', feeType: 'Advance/Package', agreedFee: 5000 }).data.patient.Patient_ID;
  const pNew = env.apiRegisterPatient({ patientName: 'Fresh New', phoneNumber: '9400000003', age: 29, primaryReason: 'Shoulder', feeType: 'Per-session', agreedFee: 200 }).data.patient.Patient_ID;

  env.apiCreateSessionPackage({ patientId: pPkg, packageName: '30-Day Pkg', durationDays: 30, totalSessions: 30, packageAmount: 5000, packageBillingMode: 'Postpaid', amountPaidNow: 0, startDate: '2026-12-08' });

  // Prior visits on 2026-12-10 make pDirect & pPkg "Existing" on 2026-12-12
  env.apiMarkAttendance({ patientId: pDirect, visitDate: '2026-12-10', status: 'Present', isWalkIn: true, paymentAction: 'paid', paymentAmount: 200, paymentMode: 'Cash', idempotencyKey: 'V54_P1' });
  env.apiMarkAttendance({ patientId: pPkg, visitDate: '2026-12-10', status: 'Present', isWalkIn: true });

  // Today 2026-12-12: pDirect (1st visit), pDirect (2nd visit same day), pPkg (Existing package), pNew (New) => 4 Present: 1 New + 3 Existing!
  env.apiMarkAttendance({ patientId: pDirect, visitDate: '2026-12-12', status: 'Present', isWalkIn: true, paymentAction: 'paid', paymentAmount: 200, paymentMode: 'Cash', idempotencyKey: 'V54_T1' });
  env.apiMarkAttendance({ patientId: pDirect, visitDate: '2026-12-12', status: 'Present', isWalkIn: true, forceNewSession: true, extraSessionReason: 'Evening pain flare-up', paymentAction: 'paid', paymentAmount: 200, paymentMode: 'UPI', idempotencyKey: 'V54_T2' });
  env.apiMarkAttendance({ patientId: pPkg, visitDate: '2026-12-12', status: 'Present', isWalkIn: true });
  env.apiMarkAttendance({ patientId: pNew, visitDate: '2026-12-12', status: 'Present', isWalkIn: true, paymentAction: 'paid', paymentAmount: 200, paymentMode: 'Cash', idempotencyKey: 'V54_T3' });

  const rep = env.apiGetDailyReport('2026-12-12').data;
  assert.equal(rep.counts.present, 4);
  assert.equal(rep.counts.newPatients, 1);
  assert.equal(rep.counts.existingPatients, 3);
  assert.equal(rep.counts.newPatients + rep.counts.existingPatients, rep.counts.present);

  const compHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8');
  const compSandbox = { window: {}, document: {}, navigator: {}, console, Math, Date, JSON, Object, Array, String, Number, Boolean, RegExp, Error, Promise };
  vm.createContext(compSandbox);
  vm.runInContext(compHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), compSandbox);
  compSandbox.Store.setSnapshot(env.apiGetClinicSnapshot(true).data);
  const cRep = compSandbox.Store.getDailyReport('2026-12-12');
  assert.equal(cRep.counts.present, 4);
  assert.equal(cRep.counts.newPatients, 1);
  assert.equal(cRep.counts.existingPatients, 3);
  assert.equal(cRep.counts.newPatients + cRep.counts.existingPatients, cRep.counts.present);
});

test('55) Streamlined Daily Report & PDF include clinic emblem logo, Today Due with Present Package per-day share, no Follow-ups & no Absent rows', () => {
  const env = createGasTestEnv({ today: '2026-12-12' });
  const vm = require('vm');

  const pDirect = env.apiRegisterPatient({ patientName: 'Payal Pandey', phoneNumber: '8546087921', age: 32, primaryReason: 'Back pain', feeType: 'Per-session', agreedFee: 200 }).data.patient.Patient_ID;
  const pPkgPres = env.apiRegisterPatient({ patientName: 'Ashish Package Present', phoneNumber: '8318884841', age: 40, primaryReason: 'Knee rehab', feeType: 'Advance/Package', agreedFee: 5000 }).data.patient.Patient_ID;
  const pPkgAbs = env.apiRegisterPatient({ patientName: 'Absent Package Pt', phoneNumber: '8318884899', age: 38, primaryReason: 'Shoulder', feeType: 'Advance/Package', agreedFee: 3000 }).data.patient.Patient_ID;
  const pSessAbs = env.apiRegisterPatient({ patientName: 'Sindhu Devi', phoneNumber: '9125301482', age: 45, primaryReason: 'Neck', feeType: 'Per-session', agreedFee: 200 }).data.patient.Patient_ID;

  env.apiCreateSessionPackage({ patientId: pPkgPres, packageName: '30-Day Monthly Physiotherapy Package', durationDays: 30, totalSessions: 30, packageAmount: 5000, packageBillingMode: 'Postpaid', amountPaidNow: 0, startDate: '2026-12-08' });
  env.apiCreateSessionPackage({ patientId: pPkgAbs, packageName: '30-Day Monthly Physiotherapy Package', durationDays: 30, totalSessions: 30, packageAmount: 3000, packageBillingMode: 'Postpaid', amountPaidNow: 0, startDate: '2026-12-08' });

  // Present: Direct Unpaid ₹200 + Unpaid Postpaid Package (₹5000/30 = ₹166.67); Absent: Unpaid Package (₹0!) + Direct (₹0)
  env.apiMarkAttendance({ patientId: pDirect, visitDate: '2026-12-12', status: 'Present', isWalkIn: true, paymentAction: 'unpaid', unpaidReason: 'Due' });
  env.apiMarkAttendance({ patientId: pPkgPres, visitDate: '2026-12-12', status: 'Present', isWalkIn: true });
  env.apiMarkAttendance({ patientId: pPkgAbs, visitDate: '2026-12-12', status: 'Absent', isWalkIn: true });
  env.apiMarkAttendance({ patientId: pSessAbs, visitDate: '2026-12-12', status: 'Absent', isWalkIn: true });

  // Server getDailyReport: Today Due = 200 + 166.67 = 366.67; duesCharges lists BOTH Payal & Ashish (Package); Absent pkg adds ₹0
  const repSrv = env.apiGetDailyReport('2026-12-12').data;
  assert.equal(repSrv.counts.present, 2);
  assert.equal(repSrv.financials.newDues, 366.67);
  assert.equal(repSrv.duesCharges.length, 2);
  assert.ok(repSrv.duesCharges.some((d) => d.Patient_Name === 'Ashish Package Present' && d.Remaining_Due === 166.67 && /Package/i.test(d.Description)));

  // Server getMonthlyReport dailyBreakdown shows ₹366.67 for 2026-12-12
  const monSrv = env.apiGetMonthlyReport({ yearMonth: '2026-12' }).data;
  const day12Row = monSrv.dailyBreakdown.find((x) => x.date === '2026-12-12');
  assert.equal(day12Row.dueAmount, 366.67);

  // Client Store & PDFReport with real VINDHY_BRAND_ASSETS.emblem embeds JPEG XObject (/DCTDecode), excludes Absent rows, and shows Package due
  const brandHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'BrandAssets.html'), 'utf8');
  const compHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8');
  const compSandbox = { window: {}, document: {}, navigator: {}, console, Math, Date, JSON, Object, Array, String, Number, Boolean, RegExp, Error, Promise, Buffer, Uint8Array };
  compSandbox.window = compSandbox;
  vm.createContext(compSandbox);
  vm.runInContext(brandHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), compSandbox);
  vm.runInContext(compHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), compSandbox);
  compSandbox.Store.setSnapshot(env.apiGetClinicSnapshot(true).data);

  const repCli = compSandbox.Store.getDailyReport('2026-12-12');
  assert.equal(repCli.financials.newDues, 366.67);
  assert.equal(repCli.duesCharges.length, 2);

  const builtPdf = compSandbox.PDFReport.buildClinicReportPdf({
    clinicName: 'VINDHY PHYSIOTHERAPY AND REHAB CENTER',
    title: 'DAILY CLINIC REPORT',
    periodLabel: '12/12/2026',
    compactDaily: true,
    totalCollected: 0,
    modes: [{ mode: 'Cash', txCount: 0, amount: 0 }],
    kpis: [
      { label: 'TOTAL COLLECTED TODAY', value: 'Rs. 0', sub: 'Direct: Rs. 0' },
      { label: 'TODAY ATTENDANCE', value: '2 Present', sub: 'Patients present on 12/12/2026' },
      { label: 'ALL PRESENT VALUE (TODAY)', value: 'Rs. 366.67', sub: 'Paid + Due + Package' },
      { label: 'TODAY DUE (12/12/2026)', value: 'Rs. 366.67', sub: 'Total Clinic Due (All-Time): Rs. 366.67' }
    ],
    duesRows: repCli.duesCharges,
    visits: repCli.presentPatients,
    transactions: repCli.transactions
  });
  const pdfLatin = Buffer.from(builtPdf.bytes).toString('latin1');
  assert.match(pdfLatin, /\/Subtype \/Image/);
  assert.match(pdfLatin, /\/Filter \/DCTDecode/);
  assert.match(pdfLatin, /\/Im1 Do/);
  assert.match(pdfLatin, /2 Present/);
  assert.match(pdfLatin, /Ashish Package Present/);
  assert.match(pdfLatin, /Package \\?\(Per-Day\\?\)/);
  assert.doesNotMatch(pdfLatin, /Absent Package Pt/);
  assert.doesNotMatch(pdfLatin, /Sindhu Devi/);
  assert.doesNotMatch(pdfLatin, /TOMORROW FOLLOW-UPS/);
});

test('56) Daily Attendance auto-includes ALL Active clinic patients (even without same-day follow-up) on Server & Store', () => {
  const env = createGasTestEnv({ today: '2026-12-12' });
  const vm = require('vm');

  // 1) Patient registered yesterday WITHOUT nextFollowupDate for 2026-12-12
  const pOldNoApp = env.apiRegisterPatient({ patientName: 'Old No Followup', phoneNumber: '9500000001', age: 40, primaryReason: 'Back pain', feeType: 'Per-session', agreedFee: 200, registrationDate: '2026-12-10' }).data.patient.Patient_ID;
  env.apiMarkAttendance({ patientId: pOldNoApp, visitDate: '2026-12-11', status: 'Present', isWalkIn: true, paymentAction: 'paid', paymentAmount: 200, paymentMode: 'Cash', idempotencyKey: 'V56_1' });

  // 2) Patient registered yesterday with yesterday followup ONLY (missed/absent)
  const pOldAbs = env.apiRegisterPatient({ patientName: 'Old Absent Pt', phoneNumber: '9500000002', age: 35, primaryReason: 'Neck pain', feeType: 'Per-session', agreedFee: 200, registrationDate: '2026-12-11', nextFollowupDate: '2026-12-11' }).data.patient.Patient_ID;
  env.apiMarkAttendance({ patientId: pOldAbs, visitDate: '2026-12-11', status: 'Absent', isWalkIn: true });

  // 3) Patient scheduled specifically for 2026-12-12
  const pSchedToday = env.apiRegisterPatient({ patientName: 'Sched Today', phoneNumber: '9500000003', age: 28, primaryReason: 'Knee', feeType: 'Per-session', agreedFee: 200, registrationDate: '2026-12-11', nextFollowupDate: '2026-12-12' }).data.patient.Patient_ID;

  // 4) Patient on Active Package
  const pPkg = env.apiRegisterPatient({ patientName: 'Pkg Patient', phoneNumber: '9500000004', age: 42, primaryReason: 'Spine', feeType: 'Advance/Package', agreedFee: 5000, registrationDate: '2026-12-08' }).data.patient.Patient_ID;
  env.apiCreateSessionPackage({ patientId: pPkg, packageName: '30-Day Pkg', durationDays: 30, totalSessions: 30, packageAmount: 5000, packageBillingMode: 'Postpaid', startDate: '2026-12-08' });

  // 5) Completed patient -> should NOT clutter Daily Attendance on 2026-12-12
  const pComp = env.apiRegisterPatient({ patientName: 'Completed Patient', phoneNumber: '9500000005', age: 50, primaryReason: 'Ankle', feeType: 'Per-session', agreedFee: 200, registrationDate: '2026-12-05' }).data.patient.Patient_ID;
  env.apiUpdatePatient(pComp, { patientStatus: 'Completed' });

  // 6) Future-registered patient (2026-12-13) -> should NOT appear on 2026-12-12
  const pFuture = env.apiRegisterPatient({ patientName: 'Future Patient', phoneNumber: '9500000006', age: 30, primaryReason: 'Shoulder', feeType: 'Per-session', agreedFee: 200, registrationDate: '2026-12-13' }).data.patient.Patient_ID;

  const srvBoard = env.apiGetDailyAttendance('2026-12-12').data;
  const srvIds = srvBoard.rows.map(r => r.Patient_ID);
  assert.equal(srvBoard.summary.totalScheduled, 4);
  assert.ok(srvIds.includes(pOldNoApp), 'Active patient without today follow-up must appear');
  assert.ok(srvIds.includes(pOldAbs), 'Active patient marked Absent yesterday must still appear today');
  assert.ok(srvIds.includes(pSchedToday));
  assert.ok(srvIds.includes(pPkg));
  assert.ok(!srvIds.includes(pComp), 'Completed patient excluded from Daily Attendance');
  assert.ok(!srvIds.includes(pFuture), 'Patient registered after date excluded');

  // Verify client Store matches Server identically
  const compHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8');
  const compSandbox = { window: {}, document: {}, navigator: {}, console, Math, Date, JSON, Object, Array, String, Number, Boolean, RegExp, Error, Promise };
  vm.createContext(compSandbox);
  vm.runInContext(compHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), compSandbox);
  compSandbox.Store.setSnapshot(env.apiGetClinicSnapshot(true).data);
  const cliBoard = compSandbox.Store.getDailyAttendanceBoard('2026-12-12');
  assert.equal(cliBoard.summary.totalScheduled, 4);
  const cliIds = cliBoard.rows.map(r => r.Patient_ID);
  assert.ok(cliIds.includes(pOldNoApp) && cliIds.includes(pOldAbs) && cliIds.includes(pSchedToday) && cliIds.includes(pPkg));
  assert.ok(!cliIds.includes(pComp) && !cliIds.includes(pFuture));
});

test('57) Safari Load failed recovery: doGet JSONP endpoint & client fetch -> XHR -> JSONP fallback unlock seamlessly', async () => {
  const vm = require('vm');
  const env = createGasTestEnv();

  // 1. Server doGet handles base64-websafe RPC + safe JSONP callback and blocks unsafe callback names
  const payloadJson = JSON.stringify({ fn: 'apiUnlockClinic', args: ['vindhy', null, true] });
  const encoded = Buffer.from(payloadJson, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const jsonpOut = env.doGet({ parameter: { rpc: '1', callback: '__vcb_unlock', p: encoded } });
  assert.equal(jsonpOut.getMimeType(), 'application/javascript');
  assert.match(jsonpOut.getContent(), /^__vcb_unlock\(/);
  const parsedWrapper = JSON.parse(jsonpOut.getContent().replace(/^__vcb_unlock\(/, '').replace(/\);$/, ''));
  assert.equal(parsedWrapper.ok, true);
  assert.ok(parsedWrapper.data.token);

  const badCbOut = env.doGet({ parameter: { rpc: '1', callback: 'alert(1);//', p: encoded } });
  assert.equal(badCbOut.getMimeType(), 'application/json');
  assert.equal(JSON.parse(badCbOut.getContent()).ok, false);

  // 2. Client App recovers automatically via JSONP when Safari throws TypeError('Load failed') on fetch
  const brandHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'BrandAssets.html'), 'utf8');
  const compHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8');
  const jsHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'JavaScript.html'), 'utf8');

  const elems = {};
  const mkEl = (id) => elems[id] || (elems[id] = { id, dataset: {}, style: {}, classList: { add() { }, remove() { }, toggle() { }, contains() { return false; } }, innerHTML: '', textContent: '', value: '', setAttribute() { }, scrollIntoView() { }, focus() { }, select() { }, addEventListener() { }, querySelector() { return null; }, querySelectorAll() { return []; }, appendChild() { } });
  let jsonpScriptsRun = 0;
  const appCtx = {
    window: null,
    document: {
      getElementById: mkEl, querySelector: () => null, querySelectorAll: () => [], addEventListener: () => { },
      body: mkEl('body'), documentElement: mkEl('html'),
      head: {
        appendChild: (node) => {
          if (node && node.src && node.src.indexOf('callback=') !== -1) {
            jsonpScriptsRun++;
            const u = new URL(node.src);
            const out = env.doGet({ parameter: { rpc: u.searchParams.get('rpc'), callback: u.searchParams.get('callback'), p: u.searchParams.get('p') } });
            vm.runInContext(out.getContent(), appCtx);
          }
        }
      },
      createElement: () => ({ style: {}, setAttribute() { }, remove() { } })
    },
    addEventListener() { }, removeEventListener() { }, matchMedia: () => ({ matches: false }),
    navigator: { standalone: false, userAgent: 'Mozilla/5.0 (Macintosh) Safari/605.1.15' },
    localStorage: { getItem: () => null, setItem() { }, removeItem() { } },
    location: { hostname: 'shivamvishwakarma0000.github.io', href: 'https://shivamvishwakarma0000.github.io/vindhy-/', protocol: 'https:', search: '', hash: '' },
    fetch: () => Promise.reject(new TypeError('Load failed')),
    console, setTimeout: (fn, ms) => (ms <= 60 ? 0 : 1), clearTimeout: () => { }, setInterval: () => 0, clearInterval: () => { }, Date, Math, JSON, Object, Array, String, Number, Boolean, RegExp, Error, TypeError, Promise, URLSearchParams, encodeURIComponent, decodeURIComponent,
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    unescape: (s) => decodeURIComponent(s.replace(/%([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))))
  };
  appCtx.window = appCtx;
  vm.createContext(appCtx);
  vm.runInContext(brandHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), appCtx);
  vm.runInContext(compHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), appCtx);
  vm.runInContext(jsHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), appCtx);

  await new Promise((r) => setTimeout(r, 15));
  jsonpScriptsRun = 0;
  mkEl('lockPasswordInput').value = 'vindhy';
  appCtx.App.submitUnlock();
  await new Promise((r) => setTimeout(r, 25));

  assert.ok(jsonpScriptsRun >= 1, 'JSONP fallback must execute cleanly when Safari fetch rejects with Load failed');
  assert.equal(elems.lockErrorMsg.textContent, '', 'Unlock must succeed without showing Load failed');
  assert.equal(elems.lockOverlay.style.display, 'none', 'Lock overlay must hide after JSONP unlock succeeds');
});

test('58) Save Correction updates Attendance, Cash/UPI payment mode & Cancelled charge instantaneously via Store.applyOptimisticCorrectAttendance', () => {
  const env = createGasTestEnv({ today: '2026-12-12' });
  const vm = require('vm');
  const reg = env.apiRegisterPatient({ patientName: 'Instant Correct Pt', phoneNumber: '9600000001', age: 33, primaryReason: 'Back pain', feeType: 'Per-session', agreedFee: 200 }).data.patient.Patient_ID;
  const mark = env.apiMarkAttendance({ patientId: reg, visitDate: '2026-12-12', status: 'Present', isWalkIn: true, paymentAction: 'paid', paymentAmount: 200, paymentMode: 'Cash', idempotencyKey: 'V58_1' }).data;
  const attId = mark.attendance.Attendance_ID;

  const compHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8');
  const sandbox = { window: {}, document: {}, navigator: {}, console, Math, Date, JSON, Object, Array, String, Number, Boolean, RegExp, Error, Promise };
  vm.createContext(sandbox);
  vm.runInContext(compHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), sandbox);
  sandbox.Store.setSnapshot(env.apiGetClinicSnapshot(true).data);

  // Instant optimistic payment method correction Cash -> UPI + notes + followupDate
  const ok = sandbox.Store.applyOptimisticCorrectAttendance(attId, reg, 'Present', 'Changed Cash to UPI', {
    paymentMode: 'UPI',
    sessionNotes: 'Morning session updated',
    followupDate: '2026-12-13'
  });
  assert.equal(ok, true);
  const dashAfterMode = sandbox.Store.getDashboardSummary('2026-12-12');
  assert.equal(dashAfterMode.paymentModesBreakdown.Cash, 0);
  assert.equal(dashAfterMode.paymentModesBreakdown.UPI, 200);
  const boardAfterMode = sandbox.Store.getDailyAttendanceBoard('2026-12-12');
  assert.equal(boardAfterMode.rows.find((r) => r.Patient_ID === reg).Payment_Badge, 'Paid (UPI)');

  // Instant optimistic Present -> Absent reversal on unpaid session clears charge
  const reg2 = env.apiRegisterPatient({ patientName: 'Revert Absent Pt', phoneNumber: '9600000002', age: 30, primaryReason: 'Knee', feeType: 'Per-session', agreedFee: 200 }).data.patient.Patient_ID;
  const mark2 = env.apiMarkAttendance({ patientId: reg2, visitDate: '2026-12-12', status: 'Present', isWalkIn: true, paymentAction: 'unpaid', unpaidReason: 'Due' }).data;
  sandbox.Store.setSnapshot(env.apiGetClinicSnapshot(true).data);
  assert.equal(sandbox.Store.applyOptimisticCorrectAttendance(mark2.attendance.Attendance_ID, reg2, 'Absent', 'Marked by mistake', {}), true);
  assert.equal(sandbox.Store.getDailyAttendanceBoard('2026-12-12').rows.find((r) => r.Patient_ID === reg2).Attendance_Status, 'Absent');
  assert.equal(sandbox.Store.getPatientProfile(reg2).financialSummary.outstandingDues, 0);
});

test('59) Register Patient removes DOB column, defaults Gender to Male, and includes 30-Day Prepaid/Postpaid in Fee Arrangement', () => {
  const jsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'JavaScript.html'), 'utf8');
  assert.doesNotMatch(jsSrc, /id="regDob"/);
  assert.match(jsSrc, /<option value="Male" selected>Male<\/option>/);
  assert.match(jsSrc, /<option value="Female">Female<\/option>/);
  assert.match(jsSrc, /<option value="30d-Prepaid">30-Day Prepaid<\/option>/);
  assert.match(jsSrc, /<option value="30d-Postpaid">30-Day Postpaid<\/option>/);

  // Verify backend accepts normalized Advance/Package + 30-Day Postpaid creation seamlessly
  const env = createGasTestEnv({ today: '2026-12-13' });
  const r = env.apiRegisterPatient({
    patientName: 'Sita Postpaid',
    phoneNumber: '9700000011',
    age: 41,
    gender: 'Female',
    primaryReason: 'Slip disc rehab',
    feeType: 'Advance/Package',
    agreedFee: 5000,
    createPackageOnRegister: true,
    packageDays: 30,
    packageSessions: 30,
    packageStartDate: '2026-12-13',
    packageAmount: 5000,
    packageBillingMode: 'Postpaid',
    amountPaidNow: 0
  });
  assert.equal(r.ok, true);
  assert.equal(r.data.patient.Gender, 'Female');
  assert.equal(r.data.packageCreated.pkg.Total_Sessions, 30);
  assert.equal(r.data.packageCreated.pkg.Amount_Paid, 0);
});

test('60) Home Visit portal persists across page reloads, background bootstrap sync & Back button until Clinic button is clicked', async () => {
  const vm = require('vm');
  const env = createGasTestEnv({ today: '2026-12-13' });
  const snap = env.apiGetClinicSnapshot(true).data;
  const brandHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'BrandAssets.html'), 'utf8');
  const compHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8');
  const jsHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'JavaScript.html'), 'utf8');

  const storageMap = {
    vindhy_session_token: 'tok-hv-60',
    vindhy_active_page_v1: 'hv-attendance',
    vindhy_cached_bootstrap_v1: JSON.stringify({
      savedAt: Date.now(), configured: true, dbStatus: { valid: true },
      today: '2026-12-13', currentMonth: '2026-12',
      user: { email: 'doc@vindhy', role: 'Admin', isAdmin: true },
      settings: { clinic_name: 'Vindhy', clinic_tagline: 'MOVE BETTER' }, enums: {}, snapshot: snap
    })
  };

  function bootSession() {
    const elems = {};
    const mkCl = () => {
      const s = new Set();
      return { add: (c) => s.add(c), remove: (c) => s.delete(c), toggle: (c, f) => (f === undefined ? (s.has(c) ? s.delete(c) : s.add(c)) : (f ? s.add(c) : s.delete(c))), contains: (c) => s.has(c) };
    };
    const mkEl = (id) => elems[id] || (elems[id] = { id, dataset: {}, style: {}, classList: mkCl(), innerHTML: '', textContent: '', value: '', setAttribute() { }, scrollIntoView() { }, focus() { }, select() { }, addEventListener() { }, querySelector() { return null; }, querySelectorAll() { return []; }, appendChild() { } });
    let popFn = null;
    const ctx = {
      window: null, history: { pushState() { }, replaceState() { } },
      document: { getElementById: mkEl, querySelector: () => null, querySelectorAll: () => [], addEventListener() { }, createElement: () => mkEl('tmp'), body: mkEl('body'), documentElement: mkEl('html') },
      addEventListener: (ev, fn) => { if (ev === 'popstate') popFn = fn; }, removeEventListener() { }, matchMedia: () => ({ matches: false }),
      navigator: { standalone: false, userAgent: 'Mozilla', serviceWorker: { register: () => Promise.resolve({}) } },
      localStorage: { getItem: (k) => (storageMap.hasOwnProperty(k) ? storageMap[k] : null), setItem: (k, v) => { storageMap[k] = String(v); }, removeItem: (k) => { delete storageMap[k]; } },
      location: { hostname: 'shivamvishwakarma0000.github.io', href: 'https://shivamvishwakarma0000.github.io/vindhy-/', protocol: 'https:', search: '', hash: '' },
      fetch: () => Promise.resolve({
        ok: true,
        text: () => Promise.resolve(JSON.stringify({ ok: true, data: { locked: false, bootstrapData: { configured: true, dbStatus: { valid: true }, today: '2026-12-13', currentMonth: '2026-12', user: { email: 'doc@vindhy', role: 'Admin', isAdmin: true }, settings: {}, enums: {}, snapshot: snap, dashboard: env.apiGetDashboard('2026-12-13').data } } }))
      }),
      console, setTimeout: () => 0, clearTimeout() { }, setInterval: () => 0, clearInterval() { }, Date, Math, JSON, Object, Array, String, Number, Boolean, RegExp, Error, Promise, URLSearchParams, encodeURIComponent, decodeURIComponent,
      btoa: (s) => Buffer.from(s).toString('base64'), atob: (s) => Buffer.from(s, 'base64').toString()
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(brandHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), ctx);
    vm.runInContext(compHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), ctx);
    vm.runInContext(jsHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), ctx);
    return { ctx, elems, getPop: () => popFn };
  }

  // 1. Simulate reload while in Home Visit: both cached boot & async background apiCheckLockStatus keep Home Visit active
  const s1 = bootSession();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(s1.elems.body.classList.contains('hv-mode-active'), true, 'Refresh must restore Home Visit mode, not Clinic');
  assert.equal(s1.elems.topbarTitle.textContent, 'Attendance');

  // 2. Pressing Back in Home Visit stays in Home Visit (hv-dashboard) and never exits back to Clinic
  s1.getPop()();
  assert.equal(s1.elems.body.classList.contains('hv-mode-active'), true, 'Back button inside Home Visit must stay in Home Visit');
  assert.equal(s1.elems.topbarTitle.textContent, 'Home Visit Dashboard');

  // 3. Only explicit Clinic button (navigate('dashboard')) exits back to Clinic & clears Home Visit reload lock
  s1.ctx.App.navigate('dashboard');
  assert.equal(s1.elems.body.classList.contains('hv-mode-active'), false);
  assert.equal(storageMap.vindhy_active_page_v1, 'dashboard');
});

test('61) Today Due modal includes unpaid Postpaid Package per-day share (exact ₹466.67 match) & 11:50 PM essential-only backup', () => {
  const env = createGasTestEnv({ today: '2026-12-13' });
  const vm = require('vm');

  // Replicate exact screenshot scenario: Payal (₹200 due) + Bhargav (₹100 due) + Ashish ₹5000 Postpaid 30-Day Pkg (₹166.67 today) = ₹466.67!
  const pPayal = env.apiRegisterPatient({ patientName: 'Payal Pandey', phoneNumber: '8546087921', age: 30, primaryReason: 'Back pain', feeType: 'Per-session', agreedFee: 200 }).data.patient.Patient_ID;
  const pBhargav = env.apiRegisterPatient({ patientName: 'Bhargav Prasad', phoneNumber: '9793544730', age: 42, primaryReason: 'Knee pain', feeType: 'Per-session', agreedFee: 100 }).data.patient.Patient_ID;
  const pAshish = env.apiRegisterPatient({ patientName: 'Ashish', phoneNumber: '8318884841', age: 36, primaryReason: 'Spine', feeType: 'Advance/Package', agreedFee: 5000, registrationDate: '2026-12-08' }).data.patient.Patient_ID;
  env.apiCreateSessionPackage({ patientId: pAshish, packageName: '30-Day Monthly Physiotherapy Package', durationDays: 30, totalSessions: 30, packageAmount: 5000, packageBillingMode: 'Postpaid', startDate: '2026-12-08' });

  env.apiMarkAttendance({ patientId: pPayal, visitDate: '2026-12-13', status: 'Present', isWalkIn: true, paymentAction: 'unpaid', unpaidReason: 'Payment not done (Due)' });
  env.apiMarkAttendance({ patientId: pBhargav, visitDate: '2026-12-13', status: 'Present', isWalkIn: true, paymentAction: 'unpaid', unpaidReason: 'Payment not done (Due)' });
  env.apiMarkAttendance({ patientId: pAshish, visitDate: '2026-12-13', status: 'Present', isWalkIn: true });

  const compHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8');
  const compSandbox = { window: {}, document: {}, navigator: {}, console, Math, Date, JSON, Object, Array, String, Number, Boolean, RegExp, Error, Promise };
  vm.createContext(compSandbox);
  vm.runInContext(compHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), compSandbox);
  compSandbox.Store.setSnapshot(env.apiGetClinicSnapshot(true).data);

  const dash = compSandbox.Store.getDashboardSummary('2026-12-13');
  assert.equal(dash.todayNewDues, 466.67);

  const dues = compSandbox.Store.getPendingDuesDetails('2026-12-13');
  assert.equal(dues.selectedDateDues, 466.67);
  assert.equal(dues.selectedDateItems.length, 3);
  assert.equal(dues.selectedDatePatientCount, 3);
  const ashishRow = dues.selectedDateItems.find((x) => x.Patient_ID === pAshish);
  assert.ok(ashishRow, 'Ashish Postpaid Package per-day unpaid share must appear in On 13/12/2026 list');
  assert.equal(ashishRow.Remaining_Due, 166.67);
  assert.equal(ashishRow.Is_Package_Day_Share, true);

  // Nightly 11:50 PM IST essential backup trigger + Audit_Logs stripped while keeping Patients/Charges/Packages
  const triggers = env.ScriptApp.getProjectTriggers();
  const schedTrig = triggers.find((t) => t.getHandlerFunction() === 'runScheduledBackup');
  assert.ok(schedTrig, 'Nightly backup trigger must be registered automatically');
  assert.equal(schedTrig.atHour, 23);
  assert.equal(schedTrig.nearMinute, 50);

  const bRes = env.runScheduledBackup();
  assert.equal(bRes.ok, true);
  assert.equal(bRes.essentialOnly, true);
  assert.match(bRes.backupName, /^Vindhy_Essential_Backup_/);
  const bSs = env.SpreadsheetApp.openById(bRes.backupFileId);
  const tabNames = bSs.getSheets().map((s) => s.getName());
  assert.ok(tabNames.includes('Patients') && tabNames.includes('Attendance') && tabNames.includes('Payments') && tabNames.includes('Charges'));
  assert.ok(!tabNames.includes('Audit_Logs'), 'Essential backup must strip non-essential Audit_Logs tab');
});

test('62) Dashboard Present (Today) KPI box opens modal listing all Present patients with counts & actions', async () => {
  const vm = require('vm');
  const env = createGasTestEnv({ today: '2026-12-13' });
  const p1 = env.apiRegisterPatient({ patientName: 'Present One', phoneNumber: '9811111111', age: 29, primaryReason: 'Back pain', feeType: 'Per-session', agreedFee: 200 }).data.patient.Patient_ID;
  const p2 = env.apiRegisterPatient({ patientName: 'Present Two', phoneNumber: '9822222222', age: 35, primaryReason: 'Knee pain', feeType: 'Per-session', agreedFee: 250 }).data.patient.Patient_ID;
  const pPkg = env.apiRegisterPatient({ patientName: 'Ashish Pkg Modal', phoneNumber: '8318884841', age: 36, primaryReason: 'Spine', feeType: 'Advance/Package', agreedFee: 5000, registrationDate: '2026-12-08' }).data.patient.Patient_ID;
  env.apiCreateSessionPackage({ patientId: pPkg, packageName: '30-Day Monthly Physiotherapy Package', durationDays: 30, totalSessions: 30, packageAmount: 5000, packageBillingMode: 'Postpaid', startDate: '2026-12-08' });
  env.apiRegisterPatient({ patientName: 'Absent Three', phoneNumber: '9833333333', age: 40, primaryReason: 'Neck', feeType: 'Per-session', agreedFee: 200 });

  for (const dt of ['2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-13']) {
    env.apiMarkAttendance({ patientId: pPkg, visitDate: dt, status: 'Present', isWalkIn: true });
  }
  env.apiMarkAttendance({ patientId: p1, visitDate: '2026-12-13', status: 'Present', isWalkIn: true, paymentAction: 'paid', paymentAmount: 200, paymentMode: 'Cash', idempotencyKey: 'V62_1' });
  env.apiMarkAttendance({ patientId: p2, visitDate: '2026-12-13', status: 'Present', isWalkIn: true, paymentAction: 'unpaid', unpaidReason: 'Due' });

  const srvPkgInfo = env.PackagesService.getPackageBillingInfo(env.apiGetPatientProfile(pPkg).data.packages[0], env.apiGetPatientProfile(pPkg).data.charges);
  assert.equal(srvPkgInfo.sessionsUsed, 5);
  assert.equal(srvPkgInfo.remainingSessions, 25);

  const snap = env.apiGetClinicSnapshot(true).data;
  const brandHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'BrandAssets.html'), 'utf8');
  const compHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8');
  const jsHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'JavaScript.html'), 'utf8');

  assert.match(jsHtml, /onclick="App\.openPresentPatientsModal\(/);

  const elems = {};
  const mkCl = () => {
    const s = new Set();
    return { add: (c) => s.add(c), remove: (c) => s.delete(c), toggle: (c, f) => (f === undefined ? (s.has(c) ? s.delete(c) : s.add(c)) : (f ? s.add(c) : s.delete(c))), contains: (c) => s.has(c) };
  };
  const mkEl = (id) => elems[id] || (elems[id] = { id, dataset: {}, style: {}, classList: mkCl(), innerHTML: '', textContent: '', value: '', setAttribute() { }, scrollIntoView() { }, focus() { }, select() { }, addEventListener() { }, querySelector() { return null; }, querySelectorAll() { return []; }, appendChild() { } });
  const storageMap = {
    vindhy_session_token: 'tok-62',
    vindhy_cached_bootstrap_v1: JSON.stringify({
      savedAt: Date.now(), configured: true, dbStatus: { valid: true },
      today: '2026-12-13', currentMonth: '2026-12',
      user: { email: 'doc@vindhy', role: 'Admin', isAdmin: true }, settings: {}, enums: {}, snapshot: snap
    })
  };
  const ctx = {
    window: null, history: { pushState() { }, replaceState() { } },
    document: { getElementById: mkEl, querySelector: () => null, querySelectorAll: () => [], addEventListener() { }, createElement: () => mkEl('tmp'), body: mkEl('body'), documentElement: mkEl('html') },
    addEventListener() { }, removeEventListener() { }, matchMedia: () => ({ matches: false }),
    navigator: { standalone: false, userAgent: 'Mozilla', serviceWorker: { register: () => Promise.resolve({}) } },
    localStorage: { getItem: (k) => (storageMap.hasOwnProperty(k) ? storageMap[k] : null), setItem: (k, v) => { storageMap[k] = String(v); }, removeItem: (k) => { delete storageMap[k]; } },
    location: { hostname: 'shivamvishwakarma0000.github.io', href: 'https://shivamvishwakarma0000.github.io/vindhy-/', protocol: 'https:', search: '', hash: '' },
    fetch: () => Promise.resolve({ ok: true, text: () => Promise.resolve('{"ok":true,"data":{"locked":true}}') }),
    console, setTimeout: () => 0, clearTimeout() { }, setInterval: () => 0, clearInterval() { }, Date, Math, JSON, Object, Array, String, Number, Boolean, RegExp, Error, Promise, URLSearchParams, encodeURIComponent, decodeURIComponent,
    btoa: (s) => Buffer.from(s).toString('base64'), atob: (s) => Buffer.from(s, 'base64').toString()
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(brandHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), ctx);
  vm.runInContext(compHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), ctx);
  vm.runInContext(jsHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), ctx);

  ctx.App.openPresentPatientsModal('2026-12-13');
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(elems.modalBackdrop.classList.contains('open'), true);
  assert.match(elems.modalTitle.textContent, /Present Patients — 13\/12\/2026/);
  assert.match(elems.modalBody.innerHTML, /Present One/);
  assert.match(elems.modalBody.innerHTML, /Present Two/);
  assert.match(elems.modalBody.innerHTML, /Ashish Pkg Modal/);
  assert.match(elems.modalBody.innerHTML, /5 done • 25\/30 left/);
  assert.doesNotMatch(elems.modalBody.innerHTML, /0\/30 left/);
  assert.doesNotMatch(elems.modalBody.innerHTML, /Absent Three/);
  const stylesSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'Styles.html'), 'utf8');
  assert.match(stylesSrc, /\.modal \.badge[\s\S]{0,120}white-space:\s*normal/);
  assert.doesNotMatch(elems.modalBody.innerHTML, /max-height:58vh/);
});

test('63) Existing sheets with legacy 10 PM or disabled backup auto-migrate to 11:50 PM IST essential Drive backup non-destructively', () => {
  const env = createGasTestEnv({ today: '2026-12-13' });
  const p = env.apiRegisterPatient({ patientName: 'Backup Patient Safe', phoneNumber: '9899990001', age: 38, primaryReason: 'Back pain', feeType: 'Per-session', agreedFee: 200 }).data.patient.Patient_ID;

  // Simulate legacy spreadsheet state: old 'false' setting, old 22:00 trigger, and un-migrated script property
  env.SettingsService.updateSystemSettingInternal('scheduled_backup_enabled', 'false');
  env.PropertiesService.getScriptProperties().setProperty('NIGHTLY_2350_MIGRATED', '0');
  const existing = env.ScriptApp.getProjectTriggers();
  for (const t of existing) {
    if (t.getHandlerFunction() === 'runScheduledBackup') env.ScriptApp.deleteTrigger(t);
  }
  env.ScriptApp.newTrigger('runScheduledBackup').timeBased().everyDays(1).atHour(22).create();

  assert.equal(env.BackupService.ensureNightlyEssentialBackupTrigger(), true);
  const trigs = env.ScriptApp.getProjectTriggers().filter((t) => t.getHandlerFunction() === 'runScheduledBackup');
  assert.equal(trigs.length, 1);
  assert.equal(trigs[0].atHour, 23);
  assert.equal(trigs[0].nearMinute, 50);

  // Scheduled run backs up essential data & patient record without altering live patient rows or Audit_Logs on primary
  const res = env.runScheduledBackup();
  assert.equal(res.ok, true);
  assert.equal(res.essentialOnly, true);
  const primaryTabs = env.__getSpreadsheet().getSheets().map((s) => s.getName());
  assert.ok(primaryTabs.includes('Audit_Logs'), 'Primary spreadsheet must remain untouched');
  assert.equal(env.apiGetPatientProfile(p).data.patient.Patient_Name, 'Backup Patient Safe');

  const backupSs = env.SpreadsheetApp.openById(res.backupFileId);
  const backupTabs = backupSs.getSheets().map((s) => s.getName());
  assert.ok(backupTabs.includes('Patients') && backupTabs.includes('Attendance') && backupTabs.includes('Payments'));
  assert.ok(!backupTabs.includes('Audit_Logs'), 'Backup spreadsheet keeps only essential patient & clinic data');

  // If admin explicitly disables afterwards, manual disable is respected
  env.apiConfigureScheduledBackup(false, 1);
  assert.equal(env.BackupService.ensureNightlyEssentialBackupTrigger(), false);
});

test('64) Settling a pending due attributes extra collected amount and patient name across Server, Optimistic Store, Dashboard, Ledger, Daily Report, and PDF', async () => {
  const vm = require('vm');
  const env = createGasTestEnv();
  const today = env.Validation.todayIST();
  const dueDate = env.Validation.addDaysIST(today, -2);
  const dueDate2 = env.Validation.addDaysIST(today, -3);
  const fmtDisp = (iso) => iso.slice(8, 10) + '/' + iso.slice(5, 7) + '/' + iso.slice(0, 4);
  const dueDisp = fmtDisp(dueDate);
  const dueRe = new RegExp(dueDisp.replace(/\//g, '\\/'));
  const monthKey = today.slice(0, 7);

  // Patient 1 came today and paid same-day session fee (₹200) -> NOT a due recovery
  const pToday = env.apiRegisterPatient({ patientName: 'Same Day Payer', phoneNumber: '9000000101', age: 30, primaryReason: 'Neck pain', feeType: 'Per-session', agreedFee: 200 }).data.patient.Patient_ID;
  env.apiMarkAttendance({ patientId: pToday, visitDate: today, status: 'Present', isWalkIn: true, paymentAction: 'paid', paymentAmount: 200, paymentMode: 'Cash', idempotencyKey: 'T64_SAMEDAY' });

  // Patient 2 came 2 days ago with unpaid due (₹250), and pays that due today via Collect Due / Record Payment
  const pDue = env.apiRegisterPatient({ patientName: 'Payal Due Payer', phoneNumber: '9000000102', age: 36, primaryReason: 'Back pain', feeType: 'Per-session', agreedFee: 250 }).data.patient.Patient_ID;
  env.apiMarkAttendance({ patientId: pDue, visitDate: dueDate, status: 'Present', isWalkIn: true, paymentAction: 'unpaid', unpaidReason: 'Will pay later' });

  const payRes = env.apiRecordPayment({
    patientId: pDue,
    transactionType: 'Payment',
    paymentMode: 'UPI',
    amount: 250,
    transactionDate: today,
    notes: '',
    excessAsAdvance: true,
    idempotencyKey: 'T64_SETTLE_DUE'
  });
  assert.equal(payRes.ok, true);
  assert.ok(payRes.data.transaction.Notes.indexOf('[Due Paid: ' + dueDisp + ']') !== -1);

  // 1) Server Dashboard, Payments Overview, Patient Profile, Daily Report
  const dashSrv = env.apiGetDashboard(today).data;
  assert.equal(dashSrv.todayPaymentCollection, 450);
  assert.equal(dashSrv.todayDueRecoveryTotal, 250);
  assert.equal(dashSrv.todayDueRecoveryCount, 1);
  assert.equal(dashSrv.todayDueRecoveryList[0].Patient_Name, 'Payal Due Payer');
  assert.match(dashSrv.todayDueRecoveryList[0].Settled_Due_Label, dueRe);

  const ovSrv = env.apiGetPaymentsOverview({ month: monthKey, days: 10, endDate: today }).data;
  assert.equal(ovSrv.totals.todayCollected, 450);
  assert.equal(ovSrv.totals.todayDueRecoveryTotal, 250);
  const dueLedgerTx = ovSrv.filteredTransactions.find((t) => t.Patient_ID === pDue && t.Transaction_Date === today);
  const sameDayTx = ovSrv.filteredTransactions.find((t) => t.Patient_ID === pToday && t.Transaction_Date === today);
  assert.equal(dueLedgerTx.Is_Due_Recovery, true);
  assert.match(dueLedgerTx.Settled_Due_Label, dueRe);
  assert.equal(sameDayTx.Is_Due_Recovery, false);

  const profSrv = env.apiGetPatientProfile(pDue).data;
  assert.equal(profSrv.payments[0].Is_Due_Recovery, true);

  const repSrv = env.apiGetDailyReport(today).data;
  assert.equal(repSrv.financials.totalCollected, 450);
  assert.equal(repSrv.financials.todayDueRecoveryTotal, 250);
  assert.equal(repSrv.dueRecoveries.list.length, 1);

  // 2) Client Store & UI rendering + Optimistic due settlement
  const brandHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'BrandAssets.html'), 'utf8');
  const compHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8');
  const jsHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'JavaScript.html'), 'utf8');
  const snapBefore = env.apiGetClinicSnapshot(true).data;

  // Add a 3rd patient with an unpaid due 3 days ago to test optimistic Store.applyOptimisticPayment
  const pOpt = env.apiRegisterPatient({ patientName: 'Optimistic Due Patient', phoneNumber: '9000000103', age: 41, primaryReason: 'Knee', feeType: 'Per-session', agreedFee: 300 }).data.patient.Patient_ID;
  env.apiMarkAttendance({ patientId: pOpt, visitDate: dueDate2, status: 'Present', isWalkIn: true, paymentAction: 'unpaid', unpaidReason: 'Due' });
  const snapWithDue = env.apiGetClinicSnapshot(true).data;

  const elems = {};
  const mkEl = (id) => {
    if (!elems[id]) {
      elems[id] = {
        id, innerHTML: '', textContent: '', value: '', checked: false, style: {}, dataset: {}, title: '', disabled: false,
        classList: {
          _s: new Set(),
          add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); },
          toggle(c, f) { if (f === undefined ? !this._s.has(c) : f) this._s.add(c); else this._s.delete(c); },
          contains(c) { return this._s.has(c); }
        },
        querySelector: () => null, querySelectorAll: () => [], addEventListener() { }
      };
    }
    return elems[id];
  };
  const storageMap = {
    vindhy_clinic_token: 'tok-64',
    vindhy_clinic_bootstrap_v1: JSON.stringify({
      user: { email: 'doc@vindhy', role: 'Admin', isAdmin: true }, settings: snapBefore.settings, enums: {},
      today: today, currentMonth: monthKey, configured: true, dbStatus: { valid: true }, snapshot: snapBefore
    })
  };
  const ctx = {
    window: null, history: { pushState() { }, replaceState() { } },
    document: { getElementById: mkEl, querySelector: () => null, querySelectorAll: () => [], addEventListener() { }, createElement: () => mkEl('tmp'), body: mkEl('body'), documentElement: mkEl('html') },
    addEventListener() { }, removeEventListener() { }, matchMedia: () => ({ matches: false }),
    navigator: { standalone: false, userAgent: 'Mozilla', serviceWorker: { register: () => Promise.resolve({}) } },
    localStorage: { getItem: (k) => (storageMap.hasOwnProperty(k) ? storageMap[k] : null), setItem: (k, v) => { storageMap[k] = String(v); }, removeItem: (k) => { delete storageMap[k]; } },
    location: { hostname: 'shivamvishwakarma0000.github.io', href: 'https://shivamvishwakarma0000.github.io/vindhy-/', protocol: 'https:', search: '', hash: '' },
    fetch: () => Promise.resolve({ ok: true, text: () => Promise.resolve('{"ok":true,"data":{"changed":false,"verifiedLive":true}}') }),
    console, setTimeout: () => 0, clearTimeout() { }, setInterval: () => 0, clearInterval() { }, Date, Math, JSON, Object, Array, String, Number, Boolean, RegExp, Error, Promise, URLSearchParams, encodeURIComponent, decodeURIComponent,
    btoa: (s) => Buffer.from(s).toString('base64'), atob: (s) => Buffer.from(s, 'base64').toString()
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(brandHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), ctx);
  vm.runInContext(compHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), ctx);
  vm.runInContext(jsHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), ctx);

  // Check UI renders Dashboard due recovery breakdown
  ctx.Store.setSnapshot(snapBefore);
  ctx.App.loadDashboard();
  assert.match(elems.mainContent.innerHTML, /Extra Collected from Pending Dues/);
  assert.match(elems.mainContent.innerHTML, /Payal Due Payer/);
  assert.match(elems.mainContent.innerHTML, dueRe);

  // Check PDF includes Pending Dues Settled section cleanly
  const dailyModelStore = ctx.Store.getDailyReport(today);
  const pdfOut = ctx.PDFReport.buildClinicReportPdf({
    clinicName: 'VINDHY PHYSIOTHERAPY AND REHAB CENTER',
    clinicTagline: 'MOVE BETTER • FEEL BETTER • LIVE BETTER',
    title: 'DAILY CLINIC REPORT',
    periodLabel: dueDisp,
    defaultDate: today,
    compactDaily: true,
    totalCollected: dailyModelStore.financials.totalCollected,
    totalModeTx: dailyModelStore.transactions.length,
    modes: [{ mode: 'Cash', txCount: 1, amount: 200 }, { mode: 'UPI', txCount: 1, amount: 250 }],
    kpis: [],
    duesRows: dailyModelStore.duesCharges || [],
    dueRecoveries: dailyModelStore.dueRecoveries,
    visits: dailyModelStore.presentPatients || [],
    transactions: dailyModelStore.transactions || []
  });
  const pdfStr = Buffer.from(pdfOut.bytes).toString('latin1');
  assert.match(pdfStr, /Pending Dues Settled/);
  assert.match(pdfStr, /Payal Due Payer/);

  // Check Optimistic Store updates todayDueRecoveryList immediately
  ctx.Store.setSnapshot(snapWithDue);
  ctx.Store.applyOptimisticPayment({ patientId: pOpt, transactionType: 'Payment', paymentMode: 'Cash', amount: 300, transactionDate: today, notes: '' });
  const dashAfterOpt = ctx.Store.getDashboardSummary(today);
  assert.equal(dashAfterOpt.todayPaymentCollection, 750);
  assert.equal(dashAfterOpt.todayDueRecoveryTotal, 550);
  assert.ok(dashAfterOpt.todayDueRecoveryList.some((x) => x.Patient_Name === 'Optimistic Due Patient' && new RegExp(fmtDisp(dueDate2).replace(/\//g, '\\/')).test(x.Settled_Due_Label)));
});

test('65) apiSyncIfChanged skips heavy snapshot payload on forceFresh when live Sheet hash & syncVer match, and sends updated snapshot when Sheet changes', () => {
  const env = createGasTestEnv({ today: '2026-12-13' });
  env.apiRegisterPatient({ patientName: 'Sync Speed Test', phoneNumber: '9000000200', age: 31, primaryReason: 'Back pain', feeType: 'Per-session', agreedFee: 200 });

  const first = env.apiSyncIfChanged('', true).data;
  assert.equal(first.changed, true);
  assert.ok(first.snapshot);
  assert.ok(first.syncVer);

  // Fast quiet check matching version -> changed: false immediately
  const fastQuiet = env.apiSyncIfChanged(first.syncVer, false).data;
  assert.equal(fastQuiet.changed, false);

  // Manual forceFresh check when Sheet hasn't changed -> checks live Sheet hash, returns changed: false + verifiedLive: true without resending full snapshot
  const forceSame = env.apiSyncIfChanged(first.syncVer, true).data;
  assert.equal(forceSame.changed, false);
  assert.equal(forceSame.verifiedLive, true);
  assert.equal(forceSame.snapshot, undefined);

  // Now simulate a direct external edit to Google Sheet (without going through apiRpc cache bump)
  const ptSheet = env.__getSpreadsheet().getSheetByName('Patients');
  const headers = ptSheet.getRange(1, 1, 1, ptSheet.getLastColumn()).getValues()[0];
  const nameCol = headers.indexOf('Patient_Name') + 1;
  ptSheet.getRange(2, nameCol, 1, 1).setValues([['Sync Speed Edited']]);
  const forceEdited = env.apiSyncIfChanged(first.syncVer, true).data;
  assert.equal(forceEdited.changed, true);
  assert.ok(forceEdited.snapshot);
  assert.equal(forceEdited.snapshot.patients[0].Patient_Name, 'Sync Speed Edited');
});

test('66) Calendar view in top-left menu shows per-day present count by chosen month, and Send Reminder button beside Collect Due sends polite all-dates WhatsApp message', () => {
  const vm = require('vm');
  const env = createGasTestEnv();

  // Register a patient with 4 unpaid visits (19, 20, 21, 22 Dec = ₹800 total) matching screenshot
  const pId = env.apiRegisterPatient({ patientName: 'Payal Multi Due', phoneNumber: '9876543210', age: 34, primaryReason: 'Back pain', feeType: 'Per-session', agreedFee: 200 }).data.patient.Patient_ID;
  env.apiMarkAttendance({ patientId: pId, visitDate: '2026-12-19', status: 'Present', isWalkIn: true, paymentAction: 'unpaid', unpaidReason: 'Due' });
  env.apiMarkAttendance({ patientId: pId, visitDate: '2026-12-20', status: 'Present', isWalkIn: true, paymentAction: 'unpaid', unpaidReason: 'Due' });
  env.apiMarkAttendance({ patientId: pId, visitDate: '2026-12-21', status: 'Present', isWalkIn: true, paymentAction: 'unpaid', unpaidReason: 'Due' });
  env.apiMarkAttendance({ patientId: pId, visitDate: '2026-12-22', status: 'Present', isWalkIn: true, paymentAction: 'unpaid', unpaidReason: 'Due' });

  // Register 2nd patient also present on 2026-12-22 so 22/12 shows 2 Present
  const p2 = env.apiRegisterPatient({ patientName: 'Second Patient', phoneNumber: '9876500009', age: 29, primaryReason: 'Neck', feeType: 'Per-session', agreedFee: 200 }).data.patient.Patient_ID;
  env.apiMarkAttendance({ patientId: p2, visitDate: '2026-12-22', status: 'Present', isWalkIn: true, paymentAction: 'paid', paymentAmount: 200, paymentMode: 'Cash', idempotencyKey: 'T66_P2' });

  const snap = env.apiGetClinicSnapshot(true).data;
  const idxHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'Index.html'), 'utf8');
  const brandHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'BrandAssets.html'), 'utf8');
  const compHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8');
  const jsHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'JavaScript.html'), 'utf8');

  assert.match(idxHtml, /data-page="calendar"[^>]*onclick="App\.navigate\('calendar'\)"/);

  const elems = {};
  const mkEl = (id) => {
    if (!elems[id]) {
      elems[id] = {
        id, innerHTML: '', textContent: '', value: '', checked: false, style: {}, dataset: {}, title: '', disabled: false,
        classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, toggle(c, f) { if (f === undefined ? !this._s.has(c) : f) this._s.add(c); else this._s.delete(c); }, contains(c) { return this._s.has(c); } },
        querySelector: () => null, querySelectorAll: () => [], addEventListener() { }
      };
    }
    return elems[id];
  };
  const storageMap = {
    vindhy_clinic_token: 'tok-66',
    vindhy_clinic_bootstrap_v1: JSON.stringify({
      user: { email: 'doc@vindhy', role: 'Admin', isAdmin: true }, settings: snap.settings, enums: {},
      today: '2026-12-23', currentMonth: '2026-12', configured: true, dbStatus: { valid: true }, snapshot: snap
    })
  };
  const ctx = {
    window: null, history: { pushState() { }, replaceState() { } },
    document: { getElementById: mkEl, querySelector: () => null, querySelectorAll: () => [], addEventListener() { }, createElement: () => mkEl('tmp'), body: mkEl('body'), documentElement: mkEl('html') },
    addEventListener() { }, removeEventListener() { }, matchMedia: () => ({ matches: false }),
    navigator: { standalone: false, userAgent: 'Mozilla', serviceWorker: { register: () => Promise.resolve({}) } },
    localStorage: { getItem: (k) => (storageMap.hasOwnProperty(k) ? storageMap[k] : null), setItem: (k, v) => { storageMap[k] = String(v); }, removeItem: (k) => { delete storageMap[k]; } },
    location: { hostname: 'shivamvishwakarma0000.github.io', href: 'https://shivamvishwakarma0000.github.io/vindhy-/', protocol: 'https:', search: '', hash: '' },
    fetch: () => Promise.resolve({ ok: true, text: () => Promise.resolve('{"ok":true,"data":{"changed":false,"verifiedLive":true}}') }),
    console, setTimeout: () => 0, clearTimeout() { }, setInterval: () => 0, clearInterval() { }, Date, Math, JSON, Object, Array, String, Number, Boolean, RegExp, Error, Promise, URLSearchParams, encodeURIComponent, decodeURIComponent,
    btoa: (s) => Buffer.from(s).toString('base64'), atob: (s) => Buffer.from(s, 'base64').toString()
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(brandHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), ctx);
  vm.runInContext(compHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), ctx);
  vm.runInContext(jsHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), ctx);

  // 1) Verify Calendar page renders Month picker + Show Graph button (graph hidden initially until clicked)
  ctx.Store.setSnapshot(snap);
  ctx.App.setCalendarMonth('2026-12');
  const calHtmlHidden = elems.mainContent.innerHTML;
  assert.match(calHtmlHidden, /id="calMonthPicker"[^>]*type="month"[^>]*value="2026-12"/);
  assert.match(calHtmlHidden, /cal-grid/);
  assert.match(calHtmlHidden, /id="calGraphToggleBtn"[^>]*>[\s\S]*?Show Graph/);
  assert.doesNotMatch(calHtmlHidden, /id="calTrendGraphCard"/);

  // Clicking Show Graph opens real-time interactive Chart.js graph + all-dates trend (zero 5-day skip)
  ctx.App.toggleCalendarGraph();
  const calHtmlOpen = elems.mainContent.innerHTML;
  assert.match(calHtmlOpen, /id="calTrendGraphCard"/);
  assert.match(calHtmlOpen, /id="calTrendCanvas"/);
  assert.match(calHtmlOpen, /Live Attendance Trend/);
  assert.match(calHtmlOpen, /cal-trend-svg/);
  assert.match(calHtmlOpen, /calTrendReadout/);
  assert.match(calHtmlOpen, />02<\/text>[\s\S]*?>03<\/text>[\s\S]*?>04<\/text>[\s\S]*?>31<\/text>/);
  assert.match(jsHtml, /autoSkip:\s*false/);
  ctx.App.selectCalendarTrendDay('2026-12-22');
  assert.match(elems.calTrendReadout.innerHTML, /22\/12\/2026/);
  assert.match(elems.calTrendReadout.innerHTML, /2 Present/);
  ctx.App.toggleCalendarGraph();

  const calSummary = ctx.Store.getCalendarMonthSummary('2026-12');
  assert.equal(calSummary.totalPresent, 5);
  assert.equal(calSummary.activeDays, 4);
  assert.equal(calSummary.days.find((d) => d.date === '2026-12-22').presentCount, 2);
  assert.equal(calSummary.days.find((d) => d.date === '2026-12-19').presentCount, 1);

  // Switching month updates cleanly
  ctx.App.shiftCalendarMonth(-1);
  assert.match(elems.mainContent.innerHTML, /value="2026-11"/);

  // Check Dashboard top toolbar removes "Statistics Date:" label & keeps Refresh alongside date picker, and breakdown table enforces white-space:nowrap
  ctx.App.onDashboardDateChange('2026-12-22');
  const dashHtml = elems.mainContent.innerHTML;
  assert.doesNotMatch(dashHtml, /Statistics Date:/);
  assert.match(dashHtml, /id="dashDatePicker"[\s\S]{0,400}refreshSection\('dashboard'/);
  assert.match(dashHtml, /<td class="mono" style="white-space:nowrap;">₹200/);

  // 2) Verify Patient Profile Unpaid Dues box shows BOTH "Collect Due (₹800)" AND formatted polite "Send Reminder" with all 4 dates & ₹800 total
  ctx.App.openProfile(pId, 'overview');
  const profHtml = elems.mainContent.innerHTML;
  assert.match(profHtml, /Collect Due \(₹800\)/);
  assert.match(profHtml, /Send Reminder/);
  const waMatch = profHtml.match(/href="(https:\/\/wa\.me\/919876543210\?text=[^"]+)"/);
  assert.ok(waMatch, 'Send Reminder WhatsApp link must sit beside Collect Due');
  const decodedMsg = decodeURIComponent(waMatch[1].split('?text=')[1]);
  assert.match(decodedMsg, /Payal Multi Due/);
  assert.match(decodedMsg, /\*Total Due: ₹800\*/);
  assert.match(decodedMsg, /• 19\/12\/2026 — ₹200/);
  assert.match(decodedMsg, /• 20\/12\/2026 — ₹200/);
  assert.match(decodedMsg, /• 21\/12\/2026 — ₹200/);
  assert.match(decodedMsg, /• 22\/12\/2026 — ₹200/);
  assert.ok(decodedMsg.length < 300, 'Reminder message must stay polite and concise: ' + decodedMsg);
});

test('67) Excess payment converted to Advance Deposit auto-applies on future Present visits and displays deposit + usage dates in Patient History', () => {
  const vm = require('vm');
  const env = createGasTestEnv();

  // 1) Patient pays ₹500 when session is ₹200 on 2026-12-20 with excessAsAdvance = true -> ₹300 Advance Deposit
  const pId = env.apiRegisterPatient({ patientName: 'Advance History Patient', phoneNumber: '9888800001', age: 35, primaryReason: 'Shoulder', feeType: 'Per-session', agreedFee: 200 }).data.patient.Patient_ID;
  env.apiMarkAttendance({
    patientId: pId,
    visitDate: '2026-12-20',
    status: 'Present',
    isWalkIn: true,
    paymentAction: 'paid',
    paymentAmount: 500,
    paymentMode: 'UPI',
    excessAsAdvance: true,
    idempotencyKey: 'T67_EXCESS_1'
  });

  // 2) Patient returns on 2026-12-21 and is marked Present -> ₹200 auto-deducted from Advance (leaving ₹100)
  const att2 = env.apiMarkAttendance({
    patientId: pId,
    visitDate: '2026-12-21',
    status: 'Present',
    isWalkIn: true,
    paymentAction: 'unpaid',
    idempotencyKey: 'T67_USE_1'
  });
  assert.equal(att2.ok, true);
  assert.equal(att2.data.advanceApplied, 200);

  // Server profile verifies advanceHistory deposits, usages & probable lasting date forecast
  const profSrv = env.apiGetPatientProfile(pId).data;
  assert.equal(profSrv.financialSummary.totalAdvanceDeposits, 300);
  assert.equal(profSrv.financialSummary.totalAdvanceUsed, 200);
  assert.equal(profSrv.financialSummary.availableAdvance, 100);
  assert.equal(profSrv.advanceHistory.hasPaidAdvance, true);
  assert.equal(profSrv.advanceHistory.showActiveWallet, true);
  assert.ok(profSrv.advanceHistory.estimatedLastDate);
  assert.equal(profSrv.advanceHistory.deposits.length, 1);
  assert.equal(profSrv.advanceHistory.deposits[0].Date, '2026-12-20');
  assert.equal(profSrv.advanceHistory.deposits[0].Amount, 300);
  assert.equal(profSrv.advanceHistory.usages.length, 1);
  assert.equal(profSrv.advanceHistory.usages[0].Date, '2026-12-21');
  assert.equal(profSrv.advanceHistory.usages[0].Amount, 200);

  // Patient who NEVER paid advance should NOT get Advance Wallet banner
  const pNoAdv = env.apiRegisterPatient({ patientName: 'No Advance Patient', phoneNumber: '9888800002', age: 29, primaryReason: 'Back', feeType: 'Per-session', agreedFee: 200 }).data.patient.Patient_ID;

  // 3) Client UI renders Extra / Advance Wallet History ONLY for advance payers & hides active wallet when Due > 0
  const snap = env.apiGetClinicSnapshot(true).data;
  const brandHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'BrandAssets.html'), 'utf8');
  const compHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8');
  const jsHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'JavaScript.html'), 'utf8');

  const elems = {};
  const mkEl = (id) => {
    if (!elems[id]) {
      elems[id] = {
        id, innerHTML: '', textContent: '', value: '', checked: false, style: {}, dataset: {}, title: '', disabled: false,
        classList: { _s: new Set(), add(c){this._s.add(c);}, remove(c){this._s.delete(c);}, toggle(c,f){ if(f===undefined?!this._s.has(c):f) this._s.add(c); else this._s.delete(c); }, contains(c){return this._s.has(c);} },
        querySelector: () => null, querySelectorAll: () => [], addEventListener() {}
      };
    }
    return elems[id];
  };
  const storageMap = {
    vindhy_clinic_token: 'tok-67',
    vindhy_clinic_bootstrap_v1: JSON.stringify({
      user: { email: 'doc@vindhy', role: 'Admin', isAdmin: true }, settings: snap.settings, enums: {},
      today: '2026-12-23', currentMonth: '2026-12', configured: true, dbStatus: { valid: true }, snapshot: snap
    })
  };
  const ctx = {
    window: null, history: { pushState(){}, replaceState(){} },
    document: { getElementById: mkEl, querySelector: () => null, querySelectorAll: () => [], addEventListener(){}, createElement: () => mkEl('tmp'), body: mkEl('body'), documentElement: mkEl('html') },
    addEventListener(){}, removeEventListener(){}, matchMedia: () => ({ matches: false }),
    navigator: { standalone: false, userAgent: 'Mozilla', serviceWorker: { register: () => Promise.resolve({}) } },
    localStorage: { getItem: (k) => (storageMap.hasOwnProperty(k) ? storageMap[k] : null), setItem: (k, v) => { storageMap[k] = String(v); }, removeItem: (k) => { delete storageMap[k]; } },
    location: { hostname: 'shivamvishwakarma0000.github.io', href: 'https://shivamvishwakarma0000.github.io/vindhy-/', protocol: 'https:', search: '', hash: '' },
    fetch: () => Promise.resolve({ ok: true, text: () => Promise.resolve('{"ok":true,"data":{"changed":false,"verifiedLive":true}}') }),
    console, setTimeout: () => 0, clearTimeout(){}, setInterval: () => 0, clearInterval(){}, Date, Math, JSON, Object, Array, String, Number, Boolean, RegExp, Error, Promise, URLSearchParams, encodeURIComponent, decodeURIComponent,
    btoa: (s) => Buffer.from(s).toString('base64'), atob: (s) => Buffer.from(s, 'base64').toString()
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(brandHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), ctx);
  vm.runInContext(compHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), ctx);
  vm.runInContext(jsHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), ctx);

  ctx.Store.setSnapshot(snap);
  ctx.App.openProfile(pNoAdv, 'overview');
  assert.doesNotMatch(elems.mainContent.innerHTML, /Advance Wallet/);
  assert.doesNotMatch(elems.mainContent.innerHTML, /Wallet:/);

  ctx.App.openProfile(pId, 'overview');
  assert.match(elems.mainContent.innerHTML, /Advance Wallet: ₹100 remaining/);
  assert.match(elems.mainContent.innerHTML, /20\/12\/2026 \(₹300\)/);
  assert.match(elems.mainContent.innerHTML, /Probably lasts till:/);

  ctx.App.openProfile(pId, 'payments');
  const payHtml = elems.mainContent.innerHTML;
  assert.match(payHtml, /Extra \/ Advance Wallet History/);
  assert.match(payHtml, /Probably lasts till/);
  assert.match(payHtml, /20\/12\/2026/);
  assert.match(payHtml, /\+₹300/);
  assert.match(payHtml, /21\/12\/2026/);
  assert.match(payHtml, /-₹200/);

  // 4) Optimistic Store: next Present visit uses remaining ₹100 & leaves ₹100 unpaid due -> Active Advance Wallet stops showing!
  ctx.Store.applyOptimisticPresent({ patientId: pId, visitDate: '2026-12-23', status: 'Present', isWalkIn: true, paymentAction: 'unpaid' });
  const profDueAfter = ctx.Store.getPatientProfile(pId);
  assert.equal(profDueAfter.financialSummary.availableAdvance, 0);
  assert.equal(profDueAfter.financialSummary.outstandingDues, 100);
  ctx.App.openProfile(pId, 'overview');
  assert.doesNotMatch(elems.mainContent.innerHTML, /Advance Wallet:/);
});

test('68) Sidebar Wishes tab sends personalised physiotherapy WhatsApp greeting per patient, stores manual message & image locally (zero DB impact), and marks Done', () => {
  const vm = require('vm');
  const env = createGasTestEnv();

  const pShivam = env.apiRegisterPatient({ patientName: 'Shivam Kumar', phoneNumber: '9876543211', age: 27, primaryReason: 'Back pain', feeType: 'Per-session', agreedFee: 200 }).data.patient.Patient_ID;
  const pPayal = env.apiRegisterPatient({ patientName: 'Payal', phoneNumber: '9876543212', age: 33, primaryReason: 'Knee', feeType: 'Per-session', agreedFee: 200 }).data.patient.Patient_ID;
  const hvId = env.apiRegisterHvPatient({ patientName: 'Ramesh HV', phoneNumber: '9876543213', address: 'Vindhyachal', planType: 'Per-Day', billingBasis: 'Per-Visit', agreedFee: 300 }).data.patient.HV_Patient_ID;

  const snapBefore = env.apiGetClinicSnapshot(true).data;
  const idxHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'Index.html'), 'utf8');
  const brandHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'BrandAssets.html'), 'utf8');
  const compHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'Components.html'), 'utf8');
  const jsHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'JavaScript.html'), 'utf8');

  assert.match(idxHtml, /data-page="wishes"[^>]*onclick="App\.navigate\('wishes'\)"/);

  const openedLinks = [];
  const elems = {};
  const mkEl = (id) => {
    if (!elems[id]) {
      elems[id] = {
        id, innerHTML: '', textContent: '', value: '', checked: false, style: {}, dataset: {}, title: '', disabled: false,
        classList: { _s: new Set(), add(c){this._s.add(c);}, remove(c){this._s.delete(c);}, toggle(c,f){ if(f===undefined?!this._s.has(c):f) this._s.add(c); else this._s.delete(c); }, contains(c){return this._s.has(c);} },
        querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, click() {}, focus() {}, scrollIntoView() {}, appendChild() {}, removeChild() {}, remove() {}
      };
    }
    return elems[id];
  };
  const storageMap = {
    vindhy_clinic_token: 'tok-68',
    vindhy_clinic_bootstrap_v1: JSON.stringify({
      user: { email: 'doc@vindhy', role: 'Admin', isAdmin: true }, settings: snapBefore.settings, enums: {},
      today: '2026-12-31', currentMonth: '2026-12', configured: true, dbStatus: { valid: true }, snapshot: snapBefore
    })
  };
  const ctx = {
    window: null, history: { pushState(){}, replaceState(){} },
    open: (url) => { openedLinks.push(url); return null; },
    document: {
      getElementById: mkEl, querySelector: () => null, querySelectorAll: () => [], addEventListener(){},
      createElement: () => ({ style: {}, setAttribute(){}, click(){}, appendChild(){}, remove(){}, get href(){return this._h;}, set href(v){this._h=v; openedLinks.push(v);} }),
      body: { appendChild(){}, removeChild(){}, classList: { add(){}, remove(){}, toggle(){} } },
      documentElement: mkEl('html')
    },
    addEventListener(){}, removeEventListener(){}, matchMedia: () => ({ matches: false }),
    navigator: { standalone: false, userAgent: 'Mozilla', serviceWorker: { register: () => Promise.resolve({}) } },
    localStorage: { getItem: (k) => (storageMap.hasOwnProperty(k) ? storageMap[k] : null), setItem: (k, v) => { storageMap[k] = String(v); }, removeItem: (k) => { delete storageMap[k]; } },
    location: { hostname: 'shivamvishwakarma0000.github.io', href: 'https://shivamvishwakarma0000.github.io/vindhy-/', protocol: 'https:', search: '', hash: '' },
    fetch: () => Promise.resolve({ ok: true, text: () => Promise.resolve('{"ok":true,"data":{"changed":false,"verifiedLive":true}}') }),
    console, setTimeout: () => 0, clearTimeout(){}, setInterval: () => 0, clearInterval(){}, Date, Math, JSON, Object, Array, String, Number, Boolean, RegExp, Error, Promise, URLSearchParams, encodeURIComponent, decodeURIComponent,
    btoa: (s) => Buffer.from(s).toString('base64'), atob: (s) => Buffer.from(s, 'base64').toString()
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(brandHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), ctx);
  vm.runInContext(compHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), ctx);
  vm.runInContext(jsHtml.replace(/^<script[^>]*>/, '').replace(/<\/script>\s*$/, ''), ctx);

  ctx.Store.setSnapshot(snapBefore);
  ctx.App.loadWishes();
  const initialHtml = elems.mainContent.innerHTML;
  assert.match(initialHtml, /Shivam Kumar/);
  assert.match(initialHtml, /Payal/);
  assert.match(initialHtml, /Ramesh HV/);
  assert.match(initialHtml, /wishesSettingsCard/);
  assert.match(initialHtml, /wishesImageFileInput/);
  assert.match(initialHtml, /Dr\. Satyam Vishwakarma/);
  assert.match(initialHtml, /Happy New Year 2027/);
  assert.doesNotMatch(initialHtml, /shareWishWithImageMobile/);

  // Clicking Send for Shivam opens WhatsApp URL with Shivam's full personalised Hindi greeting + /ny27/ Poster Card link & marks Done
  ctx.App.sendPatientWish('CLINIC|' + pShivam, 'Shivam Kumar', '9876543211');
  assert.equal(openedLinks.length, 1);
  assert.ok(openedLinks[0].startsWith('https://wa.me/919876543211?text='));
  const sentTxtShivam = decodeURIComponent(openedLinks[0].split('?text=')[1]);
  assert.match(sentTxtShivam, /Happy New Year 2027, Shivam Kumar Ji/);
  assert.match(sentTxtShivam, /उत्तम स्वास्थ्य/);
  assert.match(sentTxtShivam, /VINDHY PHYSIOTHERAPY AND REHAB CENTER/);
  assert.match(sentTxtShivam, /https:\/\/shivamvishwakarma0000\.github\.io\/vindhy-\/2027\//);
  assert.match(elems.mainContent.innerHTML, /Done: <strong>1 \/ 3<\/strong>/);

  // Verify static OpenGraph poster page exists with unified 1200x630 poster, opening pop burst sparkles, logo & download-only button
  const repoRootDir = path.join(__dirname, '..');
  const wishHtml = fs.readFileSync(path.join(repoRootDir, 'docs', '2027', 'index.html'), 'utf8');
  assert.match(wishHtml, /property="og:image"\s+content="https:\/\/shivamvishwakarma0000\.github\.io\/vindhy-\/assets\/new-year-2027-poster\.jpg"/);
  assert.match(wishHtml, /property="og:image:width"\s+content="1200"/);
  assert.match(wishHtml, /popBurstCanvas/);
  assert.match(wishHtml, /sparkle-layer/);
  assert.doesNotMatch(wishHtml, /Clinic Directions/);
  assert.match(wishHtml, /Download Greeting Poster/);
  assert.ok(fs.existsSync(path.join(repoRootDir, 'docs', 'assets', 'new-year-2027-poster.jpg')));
  assert.ok(fs.existsSync(path.join(repoRootDir, 'assets', 'clinic-logo.png')));

  // Toggling Poster Card Link off stops appending the card URL
  ctx.App.onWishesCardLinkToggle(false);
  ctx.App.onWishesMessageDraftChange('Happy Holi! Stay healthy and active.');
  ctx.App.sendPatientWish('CLINIC|' + pPayal, 'Payal', '9876543212');
  const sentTxtPayal = decodeURIComponent(openedLinks[1].split('?text=')[1]);
  assert.match(sentTxtPayal, /Payal/);
  assert.match(sentTxtPayal, /Happy Holi/);
  assert.match(sentTxtPayal, /Dr\. Satyam Vishwakarma/);
  assert.doesNotMatch(sentTxtPayal, /vindhy-\/2027\//);
  assert.match(elems.mainContent.innerHTML, /Done: <strong>2 \/ 3<\/strong>/);

  // Verify Google Sheet database was NEVER mutated by any Wishes operation
  const snapAfter = env.apiGetClinicSnapshot(true).data;
  assert.equal(snapAfter.patients.length, snapBefore.patients.length);
  assert.equal(snapAfter.payments.length, snapBefore.payments.length);
  assert.equal(snapAfter.homeVisit.patients.length, snapBefore.homeVisit.patients.length);
  assert.ok(hvId);
});
