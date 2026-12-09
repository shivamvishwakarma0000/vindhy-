const test = require('node:test');
const assert = require('node:assert/strict');
const { createGasTestEnv } = require('./gas-mock');

test('TEST 1: Register a new patient -> unique Patient_ID (VPH0001) & saved in Patients sheet', () => {
  const env = createGasTestEnv();
  const res = env.apiRegisterPatient({
    patientName: 'Ramesh Kumar',
    phoneNumber: '9876543210',
    age: 42,
    gender: 'Male',
    primaryReason: 'Lower back pain',
    feeType: 'Per-session',
    agreedFee: 200
  });
  assert.equal(res.ok, true);
  assert.equal(res.data.duplicateWarning, false);
  assert.equal(res.data.patient.Patient_ID, 'VPH0001');
  assert.equal(res.data.patient.First_Visit_Date, '');

  const rows = env.Database.readSheetObjects('Patients');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].Patient_Name, 'Ramesh Kumar');

  // Register a second patient without a phone number -> allowed & sequential ID VPH0002
  const res2 = env.apiRegisterPatient({
    patientName: 'Sita Devi',
    phoneNumber: '',
    age: 64,
    primaryReason: 'Knee osteoarthritis',
    feeType: 'Per-session',
    agreedFee: 250
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.data.patient.Patient_ID, 'VPH0002');
});

test('TEST 2: Register the same phone number again -> duplicate warning without auto-merging', () => {
  const env = createGasTestEnv();
  env.apiRegisterPatient({
    patientName: 'Anita Sharma',
    phoneNumber: '+91 9811122233',
    age: 35,
    primaryReason: 'Shoulder pain',
    feeType: 'Per-session',
    agreedFee: 200
  });

  const dupRes = env.apiRegisterPatient({
    patientName: 'Anita S',
    phoneNumber: '9811122233',
    age: 35,
    primaryReason: 'Neck pain',
    feeType: 'Per-session',
    agreedFee: 200
  });
  assert.equal(dupRes.ok, true);
  assert.equal(dupRes.data.duplicateWarning, true);
  assert.equal(dupRes.data.matches.length, 1);
  assert.equal(dupRes.data.matches[0].Patient_ID, 'VPH0001');

  // Verify no second patient was created
  assert.equal(env.Database.readSheetObjects('Patients').length, 1);
});

test('TEST 15: Search using partial patient name, phone number, and Patient ID (case-insensitive)', () => {
  const env = createGasTestEnv();
  env.apiRegisterPatient({
    patientName: 'Vikramaditya Singh',
    phoneNumber: '9988776655',
    age: 50,
    primaryReason: 'Sciatica',
    feeType: 'Per-session',
    agreedFee: 200
  });
  env.apiRegisterPatient({
    patientName: 'Meera Nair',
    phoneNumber: '9123456780',
    age: 29,
    primaryReason: 'Ankle sprain',
    feeType: 'Per-session',
    agreedFee: 200
  });

  const byPartialName = env.apiSearchPatients('vikram', {});
  assert.equal(byPartialName.data.items.length, 1);
  assert.equal(byPartialName.data.items[0].Patient_ID, 'VPH0001');

  const byPartialPhone = env.apiSearchPatients('456780', {});
  assert.equal(byPartialPhone.data.items.length, 1);
  assert.equal(byPartialPhone.data.items[0].Patient_Name, 'Meera Nair');

  const byId = env.apiSearchPatients('vph0002', {});
  assert.equal(byId.data.items.length, 1);
  assert.equal(byId.data.items[0].Patient_Name, 'Meera Nair');
});

test('TEST 20: Run setupDatabase() a second time -> preserves all patient & financial data', () => {
  const env = createGasTestEnv();
  env.apiRegisterPatient({
    patientName: 'Deepak Verma',
    phoneNumber: '9000011111',
    age: 40,
    primaryReason: 'Frozen shoulder',
    feeType: 'Per-session',
    agreedFee: 300
  });
  env.apiMarkAttendance({
    patientId: 'VPH0001',
    visitDate: '2026-12-01',
    status: 'Present',
    isWalkIn: true,
    paymentAction: 'paid',
    paymentAmount: 300,
    paymentMode: 'UPI',
    idempotencyKey: 'T20_1'
  });

  // Run setupDatabase() again
  const setup2 = env.setupDatabase();
  assert.equal(setup2.ok, true);
  assert.equal(env.Database.readSheetObjects('Patients').length, 1);
  assert.equal(env.Database.readSheetObjects('Attendance').length, 1);
  assert.equal(env.Database.readSheetObjects('Payments').length, 1);
  assert.equal(env.Database.readSheetObjects('Charges').length, 1);
});

test('Delete Dropped Patient: blocked while Active, erases all Sheets & subtracts monthly fees once Dropped', () => {
  const env = createGasTestEnv();
  const r1 = env.apiRegisterPatient({
    patientName: 'Keep Patient',
    phoneNumber: '9000010001',
    age: 35,
    primaryReason: 'Neck pain',
    feeType: 'Per-session',
    agreedFee: 200
  });
  const r2 = env.apiRegisterPatient({
    patientName: 'To Drop Patient',
    phoneNumber: '9000010002',
    age: 38,
    primaryReason: 'Back pain',
    feeType: 'Per-session',
    agreedFee: 500
  });
  const pid1 = r1.data.patient.Patient_ID;
  const pid2 = r2.data.patient.Patient_ID;

  env.apiMarkAttendance({
    patientId: pid1,
    visitDate: '2026-12-01',
    status: 'Present',
    isWalkIn: true,
    paymentAction: 'paid',
    paymentAmount: 200,
    paymentMode: 'Cash',
    idempotencyKey: 'DEL_T1'
  });
  env.apiMarkAttendance({
    patientId: pid2,
    visitDate: '2026-12-01',
    status: 'Present',
    isWalkIn: true,
    paymentAction: 'paid',
    paymentAmount: 500,
    paymentMode: 'UPI',
    idempotencyKey: 'DEL_T2'
  });

  // Verify monthly earning includes both (200 + 500 = 700)
  const beforeReport = env.apiGetMonthlyReport({ yearMonth: '2026-12' });
  assert.equal(beforeReport.data.financials.moneyCollected, 700);

  // Blocked while patient is Active
  const blockedActive = env.apiDeleteDroppedPatient(pid2);
  assert.equal(blockedActive.ok, false);
  assert.match(blockedActive.error, /Dropped/i);

  // Mark patient Dropped
  const dropRes = env.apiUpdatePatient(pid2, { patientStatus: 'Dropped' });
  assert.equal(dropRes.ok, true);

  // Delete Dropped patient completely
  const delRes = env.apiDeleteDroppedPatient(pid2);
  assert.equal(delRes.ok, true);
  assert.equal(delRes.data.deletedPatientId, pid2);

  // All sheet tabs must only contain pid1 now
  assert.equal(env.Database.readSheetObjects('Patients').length, 1);
  assert.equal(env.Database.readSheetObjects('Patients')[0].Patient_ID, pid1);
  assert.equal(env.Database.readSheetObjects('Attendance').length, 1);
  assert.equal(env.Database.readSheetObjects('Payments').length, 1);
  assert.equal(env.Database.readSheetObjects('Charges').length, 1);
  assert.equal(env.Database.readSheetObjects('Payment_Allocations').length, 1);

  // Monthly earning automatically subtracts all deleted patient fees (700 - 500 = 200)
  const afterReport = env.apiGetMonthlyReport({ yearMonth: '2026-12' });
  assert.equal(afterReport.data.financials.moneyCollected, 200);
});

test('Security sanitization prevents spreadsheet/CSV formula injection', () => {
  const env = createGasTestEnv();
  assert.equal(env.Validation.sanitizeForSheet('=CMD()'), "'=CMD()");
  assert.equal(env.Validation.sanitizeForSheet('+919876543210'), "'+919876543210");
  assert.equal(env.Validation.sanitizeForSheet('-1+1'), "'-1+1");
  assert.equal(env.Validation.sanitizeForSheet('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(env.Validation.csvCell('=HYPERLINK("http://evil")'), "'=HYPERLINK(\"\"http://evil\"\")".replace(/^/, '"').replace(/$/, '"'));
});
