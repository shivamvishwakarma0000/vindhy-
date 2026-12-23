/**
 * Patients.gs
 * Patient registration, duplicate detection, search, profile aggregation,
 * and recalculation of First_Visit_Date / session metrics.
 */

var PatientsService = (function () {
  function getAllPatientsMap() {
    var rows = Database.readSheetObjects(CONFIG.SHEETS.PATIENTS);
    var map = {};
    for (var i = 0; i < rows.length; i++) {
      map[rows[i].Patient_ID] = rows[i];
    }
    return map;
  }

  function getPatientByIdOrThrow(patientId) {
    var id = Validation.cleanText(patientId, 30);
    if (!id) throw new Error('Patient ID is required.');
    var rows = Database.readSheetObjects(CONFIG.SHEETS.PATIENTS);
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].Patient_ID === id) return rows[i];
    }
    throw new Error('Patient "' + id + '" was not found.');
  }

  /**
   * Checks for potential duplicate patients by normalized phone numbers and name.
   */
  function checkDuplicatePatient(phone, alternatePhone, name, excludePatientId) {
    var normPrimary = Validation.normalizePhoneDigits(phone);
    var normAlt = Validation.normalizePhoneDigits(alternatePhone);
    var cleanName = Validation.cleanText(name, 120).toLowerCase();

    var patients = Database.readSheetObjects(CONFIG.SHEETS.PATIENTS);
    var matches = [];

    for (var i = 0; i < patients.length; i++) {
      var p = patients[i];
      if (excludePatientId && p.Patient_ID === excludePatientId) continue;

      var pPhone = Validation.normalizePhoneDigits(p.Phone_Number);
      var pAlt = Validation.normalizePhoneDigits(p.Alternate_Phone);
      var pName = Validation.cleanText(p.Patient_Name, 120).toLowerCase();

      var matchReason = [];
      if (normPrimary && (pPhone === normPrimary || pAlt === normPrimary)) {
        matchReason.push('Matching phone number');
      }
      if (normAlt && (pPhone === normAlt || pAlt === normAlt)) {
        matchReason.push('Matching alternate phone');
      }
      if (cleanName && pName === cleanName && (normPrimary || !pPhone)) {
        matchReason.push('Same patient name');
      }

      if (matchReason.length > 0) {
        matches.push({
          Patient_ID: p.Patient_ID,
          Patient_Name: p.Patient_Name,
          Phone_Number: p.Phone_Number,
          Alternate_Phone: p.Alternate_Phone,
          Age: p.Age,
          Gender: p.Gender,
          Patient_Status: p.Patient_Status,
          Registration_Date: p.Registration_Date,
          First_Visit_Date: p.First_Visit_Date,
          Fee_Type: p.Fee_Type,
          Agreed_Fee: p.Agreed_Fee,
          matchReason: matchReason.join(' & ')
        });
      }
    }

    return {
      hasDuplicates: matches.length > 0,
      matches: matches
    };
  }

  function registerPatient(payload) {
    return Database.withLock(function () {
      var ctx = Security.requirePermission('patient.write');

      var name = Validation.cleanText(payload.patientName, 120);
      if (!name) throw new Error('Patient name is required.');

      var phone = Validation.validatePhoneOptional(payload.phoneNumber, 'Mobile number');
      var altPhone = Validation.validatePhoneOptional(payload.alternatePhone, 'Alternate phone');

      var dob = Validation.assertOptionalDate(payload.dateOfBirth, 'Date of birth');
      var age = payload.age !== undefined && payload.age !== null && String(payload.age).trim() !== ''
        ? parseInt(payload.age, 10)
        : '';
      if (age !== '' && (isNaN(age) || age < 0 || age > 130)) {
        throw new Error('Age must be between 0 and 130.');
      }
      if (age === '' && dob) {
        age = Validation.computeAgeFromDob(dob);
      }
      if (age === '' && !dob) {
        throw new Error('Please enter either Age or Date of Birth.');
      }

      var primaryReason = Validation.cleanText(payload.primaryReason, 250);
      if (!primaryReason) throw new Error('Reason for visit is required.');

      var feeType = Validation.assertEnum(payload.feeType || 'Per-session', CONFIG.ENUMS.FEE_TYPES, 'Fee arrangement');
      var defaultFee = Number(SettingsService.getCachedSetting('default_session_fee', CONFIG.DEFAULT_SESSION_FEE));
      var agreedFee = payload.agreedFee !== undefined && payload.agreedFee !== ''
        ? Validation.assertNonNegativeMoney(payload.agreedFee, 'Agreed fee')
        : defaultFee;

      var plannedSessions = '';
      if (payload.totalPlannedSessions !== undefined && payload.totalPlannedSessions !== null && String(payload.totalPlannedSessions).trim() !== '') {
        plannedSessions = parseInt(payload.totalPlannedSessions, 10);
        if (isNaN(plannedSessions) || plannedSessions < 0) {
          throw new Error('Planned sessions must be a non-negative whole number.');
        }
      }

      var regDate = Validation.assertOptionalDate(payload.registrationDate, 'Registration date') || Validation.todayIST();
      var nextFollowup = Validation.assertOptionalDate(payload.nextFollowupDate, 'Next follow-up date');

      // Duplicate detection check unless explicitly acknowledged
      if (!payload.allowDuplicatePhone) {
        var dupCheck = checkDuplicatePatient(phone, altPhone, name);
        if (dupCheck.hasDuplicates) {
          return {
            duplicateWarning: true,
            matches: dupCheck.matches,
            message: 'A patient with matching contact details already exists. Review the existing profile before creating a new record.'
          };
        }
      }

      var prefix = SettingsService.getCachedSetting('patient_id_prefix', CONFIG.DEFAULT_PATIENT_ID_PREFIX);
      var patientId = Database.generateNextId(prefix, CONFIG.SHEETS.PATIENTS, 'Patient_ID', 4);
      var now = Validation.nowTimestampIST();

      var patientRecord = {
        Patient_ID: patientId,
        Patient_Name: name,
        Phone_Number: phone,
        Alternate_Phone: altPhone,
        Age: age,
        Date_of_Birth: dob,
        Gender: Validation.cleanText(payload.gender || '', 30),
        Address: Validation.cleanText(payload.address || '', 250),
        Registration_Date: regDate,
        First_Visit_Date: '', // Always blank until first actual Present attendance
        Patient_Status: Validation.assertEnum(payload.patientStatus || 'Active', CONFIG.ENUMS.PATIENT_STATUS, 'Patient Status'),
        Primary_Reason: primaryReason,
        Diagnosis: ctx.permissions.canViewClinicalNotes ? Validation.cleanText(payload.diagnosis || '', 250) : '',
        Treatment_Plan: ctx.permissions.canViewClinicalNotes ? Validation.cleanMultilineText(payload.treatmentPlan || '', 500) : '',
        Fee_Type: feeType,
        Agreed_Fee: agreedFee,
        Preferred_Frequency: Validation.cleanText(payload.preferredFrequency || '', 60),
        Total_Planned_Sessions: plannedSessions,
        Next_Followup_Date: nextFollowup,
        General_Notes: ctx.permissions.canViewClinicalNotes ? Validation.cleanMultilineText(payload.generalNotes || '', 500) : '',
        Created_At: now,
        Updated_At: now
      };

      Database.appendRowObject(CONFIG.SHEETS.PATIENTS, patientRecord);

      // If a follow-up / first appointment date is specified, schedule it automatically
      var createdAppointment = null;
      if (nextFollowup) {
        createdAppointment = AppointmentsService.createAppointmentInternal({
          patientId: patientId,
          appointmentDate: nextFollowup,
          appointmentType: 'New patient appointment',
          notes: 'Scheduled at registration'
        });
      }

      // Optional 30-day / custom Package OR Monthly Prepaid/Postpaid setup directly during registration
      var packageCreated = null;
      var monthlyChargeCreated = null;
      if (payload.createPackageOnRegister) {
        var pkgAmt = payload.packageAmount !== undefined && payload.packageAmount !== '' ? payload.packageAmount : agreedFee;
        var pkgDays = parseInt(payload.packageDays || payload.durationDays || (feeType === 'Monthly' ? 30 : 0), 10) || 30;
        var pkgStart = payload.packageStartDate || regDate;
        var pkgBilling = payload.packageBillingMode || payload.paymentTiming || 'Prepaid';
        packageCreated = PackagesService.createSessionPackageInternal({
          patientId: patientId,
          packageName: payload.packageName || (pkgDays === 30 ? '30-Day Monthly Physiotherapy Package' : (pkgDays + '-Day Physiotherapy Package')),
          startDate: pkgStart,
          expiryDate: payload.packageExpiryDate || '',
          durationDays: pkgDays,
          totalSessions: payload.packageSessions || pkgDays,
          packageAmount: pkgAmt,
          packageBillingMode: pkgBilling,
          amountPaidNow: pkgBilling === 'Postpaid' ? 0 : (payload.amountPaidNow !== undefined && payload.amountPaidNow !== '' ? payload.amountPaidNow : pkgAmt),
          paymentMode: payload.paymentMode || 'Cash',
          notes: payload.packageNotes || '',
          idempotencyKey: payload.idempotencyKey || ('REG_PKG_' + patientId)
        }, ctx);
      } else if (feeType === 'Monthly' && payload.paymentTiming && Validation.toPaise(agreedFee) > 0) {
        var mPeriod = Validation.monthKeyFromDate(regDate);
        var mChgRes = ChargesService.ensureMonthlyCharge(patientId, mPeriod, agreedFee, regDate);
        monthlyChargeCreated = mChgRes ? mChgRes.charge : null;
        if (String(payload.paymentTiming).toLowerCase() === 'prepaid' && monthlyChargeCreated) {
          var mPayAmt = payload.amountPaidNow !== undefined && payload.amountPaidNow !== ''
            ? Validation.assertNonNegativeMoney(payload.amountPaidNow, 'Prepaid monthly amount')
            : agreedFee;
          if (Validation.toPaise(mPayAmt) > 0) {
            PaymentsService.recordPaymentInternal({
              patientId: patientId,
              transactionDate: regDate,
              transactionType: 'Payment',
              amount: Math.min(mPayAmt, agreedFee),
              paymentMode: payload.paymentMode || 'Cash',
              relatedChargeId: monthlyChargeCreated.Charge_ID,
              notes: 'Monthly Prepaid (' + mPeriod + ')',
              idempotencyKey: payload.idempotencyKey || ('REG_MON_' + patientId + '_' + mPeriod)
            });
          }
        }
      }

      Security.logAudit('Patient', patientId, 'REGISTER_PATIENT', 'Registered patient ' + name, null, {
        Patient_ID: patientId,
        Phone_Number: phone,
        Fee_Type: feeType,
        Agreed_Fee: agreedFee
      });

      return {
        duplicateWarning: false,
        patient: Security.redactClinicalFieldsIfRestricted(ctx, patientRecord),
        appointment: createdAppointment,
        packageCreated: packageCreated,
        monthlyCharge: monthlyChargeCreated
      };
    });
  }

  function updatePatient(patientId, payload) {
    return Database.withLock(function () {
      var ctx = Security.requirePermission('patient.write');
      var existing = getPatientByIdOrThrow(patientId);

      var patch = { Updated_At: Validation.nowTimestampIST() };

      if (payload.patientName !== undefined) {
        var nm = Validation.cleanText(payload.patientName, 120);
        if (!nm) throw new Error('Patient name cannot be empty.');
        patch.Patient_Name = nm;
      }
      if (payload.phoneNumber !== undefined) {
        patch.Phone_Number = Validation.validatePhoneOptional(payload.phoneNumber, 'Mobile number');
      }
      if (payload.alternatePhone !== undefined) {
        patch.Alternate_Phone = Validation.validatePhoneOptional(payload.alternatePhone, 'Alternate phone');
      }
      if (payload.dateOfBirth !== undefined) {
        patch.Date_of_Birth = Validation.assertOptionalDate(payload.dateOfBirth, 'Date of birth');
      }
      if (payload.age !== undefined && payload.age !== '') {
        var age = parseInt(payload.age, 10);
        if (isNaN(age) || age < 0 || age > 130) throw new Error('Age must be between 0 and 130.');
        patch.Age = age;
      }
      if (payload.gender !== undefined) patch.Gender = Validation.cleanText(payload.gender, 30);
      if (payload.address !== undefined) patch.Address = Validation.cleanText(payload.address, 250);
      if (payload.patientStatus !== undefined) {
        patch.Patient_Status = Validation.assertEnum(payload.patientStatus, CONFIG.ENUMS.PATIENT_STATUS, 'Patient Status');
      }
      if (payload.primaryReason !== undefined) {
        var pr = Validation.cleanText(payload.primaryReason, 250);
        if (!pr) throw new Error('Reason for visit cannot be empty.');
        patch.Primary_Reason = pr;
      }
      if (ctx.permissions.canViewClinicalNotes) {
        if (payload.diagnosis !== undefined) patch.Diagnosis = Validation.cleanText(payload.diagnosis, 250);
        if (payload.treatmentPlan !== undefined) patch.Treatment_Plan = Validation.cleanMultilineText(payload.treatmentPlan, 500);
        if (payload.generalNotes !== undefined) patch.General_Notes = Validation.cleanMultilineText(payload.generalNotes, 500);
      }
      if (payload.feeType !== undefined) {
        patch.Fee_Type = Validation.assertEnum(payload.feeType, CONFIG.ENUMS.FEE_TYPES, 'Fee arrangement');
      }
      if (payload.agreedFee !== undefined && payload.agreedFee !== '') {
        patch.Agreed_Fee = Validation.assertNonNegativeMoney(payload.agreedFee, 'Agreed fee');
      }
      if (payload.preferredFrequency !== undefined) {
        patch.Preferred_Frequency = Validation.cleanText(payload.preferredFrequency, 60);
      }
      if (payload.totalPlannedSessions !== undefined) {
        if (payload.totalPlannedSessions === '' || payload.totalPlannedSessions === null) {
          patch.Total_Planned_Sessions = '';
        } else {
          var ps = parseInt(payload.totalPlannedSessions, 10);
          if (isNaN(ps) || ps < 0) throw new Error('Planned sessions must be a non-negative integer.');
          patch.Total_Planned_Sessions = ps;
        }
      }
      if (payload.nextFollowupDate !== undefined) {
        patch.Next_Followup_Date = Validation.assertOptionalDate(payload.nextFollowupDate, 'Next follow-up date');
      }
      if (payload.registrationDate !== undefined && payload.registrationDate !== '') {
        patch.Registration_Date = Validation.assertValidDate(payload.registrationDate, 'Registration date');
      }

      var updated = Database.updateRowById(CONFIG.SHEETS.PATIENTS, 'Patient_ID', patientId, patch);
      Security.logAudit('Patient', patientId, 'UPDATE_PATIENT', 'Updated patient details', {
        Phone_Number: existing.Phone_Number,
        Patient_Status: existing.Patient_Status,
        Fee_Type: existing.Fee_Type,
        Agreed_Fee: existing.Agreed_Fee
      }, patch);

      return Security.redactClinicalFieldsIfRestricted(ctx, updated);
    });
  }

  /**
   * Recalculates First_Visit_Date, Visit_Type ('New' on 1st visit, 'Existing' thereafter),
   * and Session_Number across all attendance records for a patient.
   * Called after Present marking or historical attendance corrections.
   */
  function recalculatePatientVisitMetrics(patientId) {
    var allAttendance = Database.readSheetObjects(CONFIG.SHEETS.ATTENDANCE).filter(function (a) {
      return a.Patient_ID === patientId;
    });

    var presentVisits = allAttendance.filter(function (a) {
      return a.Attendance_Status === 'Present';
    });

    presentVisits.sort(function (a, b) {
      if (a.Visit_Date !== b.Visit_Date) return a.Visit_Date < b.Visit_Date ? -1 : 1;
      if ((a.Arrival_Time || '') !== (b.Arrival_Time || '')) return (a.Arrival_Time || '') < (b.Arrival_Time || '') ? -1 : 1;
      return String(a.Attendance_ID) < String(b.Attendance_ID) ? -1 : 1;
    });

    var firstVisitDate = presentVisits.length > 0 ? presentVisits[0].Visit_Date : '';

    for (var i = 0; i < presentVisits.length; i++) {
      var att = presentVisits[i];
      var expectedSessionNum = i + 1;
      var expectedVisitType = i === 0 ? 'New' : 'Existing';
      if (Number(att.Session_Number) !== expectedSessionNum || att.Visit_Type !== expectedVisitType) {
        Database.updateRowById(CONFIG.SHEETS.ATTENDANCE, 'Attendance_ID', att.Attendance_ID, {
          Session_Number: expectedSessionNum,
          Visit_Type: expectedVisitType
        });
      }
    }

    // Clear session number on non-present rows if previously set
    for (var j = 0; j < allAttendance.length; j++) {
      var nonPres = allAttendance[j];
      if (nonPres.Attendance_Status !== 'Present' && (nonPres.Session_Number !== '' && nonPres.Session_Number !== 0 && nonPres.Session_Number !== undefined)) {
        Database.updateRowById(CONFIG.SHEETS.ATTENDANCE, 'Attendance_ID', nonPres.Attendance_ID, {
          Session_Number: '',
          Visit_Type: nonPres.Visit_Type || ''
        });
      }
    }

    Database.updateRowById(CONFIG.SHEETS.PATIENTS, 'Patient_ID', patientId, {
      First_Visit_Date: firstVisitDate,
      Updated_At: Validation.nowTimestampIST()
    });

    return {
      firstVisitDate: firstVisitDate,
      completedSessions: presentVisits.length
    };
  }

  /**
   * Case-insensitive partial search across Name, Phone_Number, Alternate_Phone, and Patient_ID.
   * Supports status filter and pagination.
   */
  function searchPatients(query, options) {
    var ctx = Security.requirePermission('patient.read');
    var opts = options || {};
    var q = Validation.cleanText(query || '', 100).toLowerCase();
    var qDigits = q.replace(/\D/g, '');
    var statusFilter = opts.status || 'All';
    var feeTypeFilter = opts.feeType || 'All';
    var page = Math.max(1, parseInt(opts.page || 1, 10));
    var pageSize = Math.min(200, Math.max(10, parseInt(opts.pageSize || 50, 10)));

    var patients = Database.readSheetObjects(CONFIG.SHEETS.PATIENTS);
    var charges = Database.readSheetObjects(CONFIG.SHEETS.CHARGES);
    var payments = Database.readSheetObjects(CONFIG.SHEETS.PAYMENTS);
    var allocations = Database.readSheetObjects(CONFIG.SHEETS.ALLOCATIONS);
    var attendance = Database.readSheetObjects(CONFIG.SHEETS.ATTENDANCE);
    var packages = Database.readSheetObjects(CONFIG.SHEETS.PACKAGES);

    var packagesAllByPt = {};
    for (var pkAll = 0; pkAll < packages.length; pkAll++) {
      var pkA = packages[pkAll];
      if (!packagesAllByPt[pkA.Patient_ID]) packagesAllByPt[pkA.Patient_ID] = [];
      packagesAllByPt[pkA.Patient_ID].push(pkA);
    }
    var chargesByPt = {}, paymentsByPt = {}, allocsByPt = {}, activePkgByPt = {}, completedCountByPt = {}, attByPtToday = {}, lastVisitByPt = {};
    var todayStr = Validation.todayIST();
    for (var pkIdx = 0; pkIdx < packages.length; pkIdx++) {
      var pkRow = packages[pkIdx];
      if (pkRow.Package_Status === 'Active' && Number(pkRow.Sessions_Remaining || 0) > 0 && (!pkRow.Expiry_Date || pkRow.Expiry_Date >= todayStr)) {
        var prevPk = activePkgByPt[pkRow.Patient_ID];
        if (!prevPk || String(pkRow.Package_ID) > String(prevPk.Package_ID)) {
          activePkgByPt[pkRow.Patient_ID] = pkRow;
        }
      }
    }
    for (var i = 0; i < charges.length; i++) {
      var c = charges[i];
      if (!chargesByPt[c.Patient_ID]) chargesByPt[c.Patient_ID] = [];
      chargesByPt[c.Patient_ID].push(c);
    }
    for (var j = 0; j < payments.length; j++) {
      var p = payments[j];
      if (!paymentsByPt[p.Patient_ID]) paymentsByPt[p.Patient_ID] = [];
      paymentsByPt[p.Patient_ID].push(p);
    }
    for (var k = 0; k < allocations.length; k++) {
      var a = allocations[k];
      if (!allocsByPt[a.Patient_ID]) allocsByPt[a.Patient_ID] = [];
      allocsByPt[a.Patient_ID].push(a);
    }
    for (var m = 0; m < attendance.length; m++) {
      var att = attendance[m];
      var pid = att.Patient_ID;
      if (att.Attendance_Status === 'Present') {
        completedCountByPt[pid] = (completedCountByPt[pid] || 0) + 1;
        if (!lastVisitByPt[pid] || att.Visit_Date > lastVisitByPt[pid]) {
          lastVisitByPt[pid] = att.Visit_Date;
        }
      }
      if (att.Visit_Date === todayStr) {
        var cur = attByPtToday[pid];
        if (!cur || att.Attendance_Status === 'Present' || (att.Attendance_Status === 'Absent' && cur.Attendance_Status !== 'Present')) {
          attByPtToday[pid] = att;
        }
      }
    }

    var todayAttFilter = opts.todayAttendance || 'All';
    var counts = { all: 0, present: 0, absent: 0, unmarked: 0 };
    var filtered = [];
    for (var idx = 0; idx < patients.length; idx++) {
      var pt = patients[idx];
      if (statusFilter !== 'All' && pt.Patient_Status !== statusFilter) continue;
      if (feeTypeFilter !== 'All' && pt.Fee_Type !== feeTypeFilter) continue;

      if (q) {
        var nameMatch = String(pt.Patient_Name || '').toLowerCase().indexOf(q) !== -1;
        var idMatch = String(pt.Patient_ID || '').toLowerCase().indexOf(q) !== -1;
        var phoneRaw = String(pt.Phone_Number || '').toLowerCase();
        var altRaw = String(pt.Alternate_Phone || '').toLowerCase();
        var phoneMatch = phoneRaw.indexOf(q) !== -1 || altRaw.indexOf(q) !== -1;
        var digitsMatch = qDigits.length >= 3 && (
          String(pt.Phone_Number || '').replace(/\D/g, '').indexOf(qDigits) !== -1 ||
          String(pt.Alternate_Phone || '').replace(/\D/g, '').indexOf(qDigits) !== -1
        );
        if (!nameMatch && !idMatch && !phoneMatch && !digitsMatch) continue;
      }

      var todayRec = attByPtToday[pt.Patient_ID] || null;
      var todayStatus = todayRec ? (todayRec.Attendance_Status || '') : '';
      counts.all++;
      if (todayStatus === 'Present') counts.present++;
      else if (todayStatus === 'Absent') counts.absent++;
      else counts.unmarked++;

      if (todayAttFilter === 'Present' && todayStatus !== 'Present') continue;
      if (todayAttFilter === 'Absent' && todayStatus !== 'Absent') continue;
      if (todayAttFilter === 'Unmarked' && (todayStatus === 'Present' || todayStatus === 'Absent')) continue;

      var fin = PaymentsService.computePatientFinancialSummary(pt.Patient_ID, {
        charges: chargesByPt[pt.Patient_ID] || [],
        payments: paymentsByPt[pt.Patient_ID] || [],
        allocations: allocsByPt[pt.Patient_ID] || [],
        packages: packagesAllByPt[pt.Patient_ID] || []
      });

      var safePt = Security.redactClinicalFieldsIfRestricted(ctx, pt);
      var ptChgs = chargesByPt[pt.Patient_ID] || [];
      var actPkg = activePkgByPt[pt.Patient_ID] || null;
      safePt.Completed_Sessions = completedCountByPt[pt.Patient_ID] || 0;
      safePt.Outstanding_Dues = fin.outstandingDues;
      safePt.Available_Advance = fin.availableAdvance;
      safePt.Active_Package = actPkg;
      safePt.Package_Info = actPkg ? PackagesService.getPackageBillingInfo(actPkg, ptChgs) : null;
      safePt.Is_New_Patient = !pt.First_Visit_Date;
      safePt.Today_Attendance = todayStatus;
      safePt.Today_Attendance_ID = todayRec ? (todayRec.Attendance_ID || '') : '';
      safePt.Today_Appointment_ID = todayRec ? (todayRec.Appointment_ID || '') : '';
      safePt.Today_Arrival_Time = todayRec ? (todayRec.Arrival_Time || '') : '';
      safePt.Last_Visit_Date = lastVisitByPt[pt.Patient_ID] || pt.First_Visit_Date || '';
      filtered.push(safePt);
    }

    // Sort: 1) query prefix, 2) Active patients, 3) Present today, 4) Frequent sessions DESC, 5) Latest visit & ID
    filtered.sort(function (a, b) {
      if (q) {
        var aStarts = String(a.Patient_Name || '').toLowerCase().indexOf(q) === 0 ? 0 : 1;
        var bStarts = String(b.Patient_Name || '').toLowerCase().indexOf(q) === 0 ? 0 : 1;
        if (aStarts !== bStarts) return aStarts - bStarts;
      }
      var aAct = a.Patient_Status === 'Active' ? 0 : 1;
      var bAct = b.Patient_Status === 'Active' ? 0 : 1;
      if (aAct !== bAct) return aAct - bAct;
      var aPresToday = a.Today_Attendance === 'Present' ? 1 : 0;
      var bPresToday = b.Today_Attendance === 'Present' ? 1 : 0;
      if (aPresToday !== bPresToday) return bPresToday - aPresToday;
      var aSess = Number(a.Completed_Sessions || 0);
      var bSess = Number(b.Completed_Sessions || 0);
      if (aSess !== bSess) return bSess - aSess;
      if ((a.Last_Visit_Date || '') !== (b.Last_Visit_Date || '')) {
        return (b.Last_Visit_Date || '') > (a.Last_Visit_Date || '') ? 1 : -1;
      }
      return String(b.Patient_ID) > String(a.Patient_ID) ? 1 : -1;
    });

    var total = filtered.length;
    var start = (page - 1) * pageSize;
    var items = filtered.slice(start, start + pageSize);

    return {
      total: total,
      counts: counts,
      page: page,
      pageSize: pageSize,
      items: items
    };
  }

  /**
   * Builds complete Patient Profile payload for a single patient.
   */
  function getPatientProfile(patientId) {
    var ctx = Security.requirePermission('patient.read');
    var pt = getPatientByIdOrThrow(patientId);

    var attendance = Database.readSheetObjects(CONFIG.SHEETS.ATTENDANCE).filter(function (a) {
      return a.Patient_ID === patientId;
    }).sort(function (a, b) {
      if (a.Visit_Date !== b.Visit_Date) return a.Visit_Date > b.Visit_Date ? -1 : 1;
      return String(b.Attendance_ID) > String(a.Attendance_ID) ? 1 : -1;
    });

    var appointments = Database.readSheetObjects(CONFIG.SHEETS.APPOINTMENTS).filter(function (a) {
      return a.Patient_ID === patientId;
    }).sort(function (a, b) {
      if (a.Appointment_Date !== b.Appointment_Date) return a.Appointment_Date > b.Appointment_Date ? -1 : 1;
      return String(b.Appointment_ID) > String(a.Appointment_ID) ? 1 : -1;
    });

    var treatmentRecords = Database.readSheetObjects(CONFIG.SHEETS.TREATMENT_RECORDS).filter(function (t) {
      return t.Patient_ID === patientId;
    }).sort(function (a, b) {
      if (a.Record_Date !== b.Record_Date) return a.Record_Date > b.Record_Date ? -1 : 1;
      return String(b.Treatment_Record_ID) > String(a.Treatment_Record_ID) ? 1 : -1;
    }).map(function (t) {
      return Security.redactClinicalFieldsIfRestricted(ctx, t);
    });

    var charges = Database.readSheetObjects(CONFIG.SHEETS.CHARGES).filter(function (c) {
      return c.Patient_ID === patientId;
    }).sort(function (a, b) {
      if (a.Charge_Date !== b.Charge_Date) return a.Charge_Date > b.Charge_Date ? -1 : 1;
      return String(b.Charge_ID) > String(a.Charge_ID) ? 1 : -1;
    });

    var payments = Database.readSheetObjects(CONFIG.SHEETS.PAYMENTS).filter(function (p) {
      return p.Patient_ID === patientId;
    }).sort(function (a, b) {
      if (a.Transaction_Date !== b.Transaction_Date) return a.Transaction_Date > b.Transaction_Date ? -1 : 1;
      return String(b.Transaction_ID) > String(a.Transaction_ID) ? 1 : -1;
    });

    var allocations = Database.readSheetObjects(CONFIG.SHEETS.ALLOCATIONS).filter(function (a) {
      return a.Patient_ID === patientId;
    });

    var packages = PackagesService.getPatientPackages(patientId);

    var chMapProf = {};
    for (var cpI = 0; cpI < charges.length; cpI++) {
      chMapProf[charges[cpI].Charge_ID] = charges[cpI];
    }
    var allocsByTxProf = {};
    for (var apI = 0; apI < allocations.length; apI++) {
      var apRow = allocations[apI];
      if (!apRow || !apRow.Transaction_ID || Validation.toPaise(apRow.Amount) <= 0) continue;
      if (!allocsByTxProf[apRow.Transaction_ID]) allocsByTxProf[apRow.Transaction_ID] = [];
      allocsByTxProf[apRow.Transaction_ID].push(apRow);
    }
    payments = payments.map(function (tx) {
      var drP = PaymentsService.classifyDueRecoveryTx(tx, allocsByTxProf, chMapProf);
      var outTx = {};
      for (var k in tx) if (tx.hasOwnProperty(k)) outTx[k] = tx[k];
      outTx.Is_Due_Recovery = drP.isDueRecovery;
      outTx.Due_Recovery_Amount = drP.dueRecoveryAmount;
      outTx.Settled_Due_Dates = drP.settledDueDates;
      outTx.Settled_Due_Label = drP.settledDueLabel;
      return outTx;
    });

    var financialSummary = PaymentsService.computePatientFinancialSummary(patientId, {
      charges: charges,
      payments: payments,
      allocations: allocations
    });

    var completedSessions = attendance.filter(function (a) {
      return a.Attendance_Status === 'Present';
    }).length;
    var absentCount = attendance.filter(function (a) {
      return a.Attendance_Status === 'Absent';
    }).length;

    var planned = pt.Total_Planned_Sessions !== '' && pt.Total_Planned_Sessions !== undefined
      ? Number(pt.Total_Planned_Sessions)
      : null;
    var remainingPlanned = planned !== null ? Math.max(0, planned - completedSessions) : null;

    var monthlyCharges = charges.filter(function (c) {
      return c.Charge_Type === 'Monthly' && c.Charge_Status !== 'Cancelled';
    });
    var currentMonthStatus = PaymentsService.getMonthlyBillingStatus(
      patientId,
      Validation.monthKeyFromDate(Validation.todayIST()),
      pt.Agreed_Fee
    );

    var safeAttendance = attendance.map(function (a) {
      return Security.redactClinicalFieldsIfRestricted(ctx, a);
    });

    var defaultSessionFee = Number(SettingsService.getCachedSetting('default_session_fee', CONFIG.DEFAULT_SESSION_FEE));
    return {
      patient: Security.redactClinicalFieldsIfRestricted(ctx, pt),
      classification: pt.First_Visit_Date ? 'Existing' : 'New (No completed visit yet)',
      sessionStats: {
        completedSessions: completedSessions,
        absentCount: absentCount,
        plannedSessions: planned,
        remainingPlannedSessions: remainingPlanned
      },
      financialSummary: financialSummary,
      currentMonthStatus: currentMonthStatus,
      monthlyHistory: monthlyCharges,
      packages: packages,
      charges: charges,
      payments: payments,
      allocations: allocations,
      advanceHistory: PaymentsService.buildAdvanceHistory(payments, allocations, charges, pt, financialSummary, defaultSessionFee, Validation.todayIST()),
      attendanceHistory: safeAttendance,
      appointments: appointments,
      treatmentRecords: treatmentRecords
    };
  }

  function saveTreatmentRecord(payload) {
    return Database.withLock(function () {
      var ctx = Security.requirePermission('patient.write');
      if (!ctx.permissions.canViewClinicalNotes) {
        throw new Error('Access denied: You do not have permission to edit clinical treatment records.');
      }
      var patientId = Validation.cleanText(payload.patientId, 30);
      var pt = getPatientByIdOrThrow(patientId);
      var recDate = Validation.assertValidDate(payload.recordDate || Validation.todayIST(), 'Record date');
      var reason = Validation.cleanText(payload.reasonForVisit || pt.Primary_Reason || '', 200);
      var treatment = Validation.cleanMultilineText(payload.treatmentProvided || '', 400);
      var exercise = Validation.cleanMultilineText(payload.exerciseNotes || '', 400);
      var progress = Validation.cleanMultilineText(payload.progressNotes || '', 400);
      var nextPlan = Validation.cleanMultilineText(payload.nextPlan || '', 300);

      if (!treatment && !exercise && !progress && !nextPlan) {
        throw new Error('Please enter treatment, exercise, progress, or next plan details.');
      }

      var now = Validation.nowTimestampIST();
      var trId = Validation.cleanText(payload.treatmentRecordId || '', 40);
      if (trId) {
        var existingRows = Database.readSheetObjects(CONFIG.SHEETS.TREATMENT_RECORDS).filter(function (t) {
          return t.Treatment_Record_ID === trId && t.Patient_ID === patientId;
        });
        if (!existingRows.length) throw new Error('Treatment record "' + trId + '" not found.');
        var updated = Database.updateRowById(CONFIG.SHEETS.TREATMENT_RECORDS, 'Treatment_Record_ID', trId, {
          Record_Date: recDate,
          Reason_For_Visit: reason,
          Treatment_Provided: treatment,
          Exercise_Notes: exercise,
          Progress_Notes: progress,
          Next_Plan: nextPlan,
          Updated_At: now
        });
        Security.logAudit('TreatmentRecord', trId, 'UPDATE_TREATMENT_RECORD', 'Updated treatment note for ' + patientId, existingRows[0], updated);
        return updated;
      }

      var newId = Database.generateNextId('TRT', CONFIG.SHEETS.TREATMENT_RECORDS, 'Treatment_Record_ID', 5);
      var rec = {
        Treatment_Record_ID: newId,
        Patient_ID: patientId,
        Attendance_ID: Validation.cleanText(payload.attendanceId || '', 40),
        Record_Date: recDate,
        Reason_For_Visit: reason,
        Treatment_Provided: treatment,
        Exercise_Notes: exercise,
        Progress_Notes: progress,
        Next_Plan: nextPlan,
        Created_At: now,
        Updated_At: now
      };
      Database.appendRowObject(CONFIG.SHEETS.TREATMENT_RECORDS, rec);
      Security.logAudit('TreatmentRecord', newId, 'CREATE_TREATMENT_RECORD', 'Added treatment note for ' + patientId, null, rec);
      return rec;
    });
  }

  /**
   * Permanently removes a Dropped patient and erases all of their records (fees, payments,
   * charges, attendance, appointments, packages, allocations, and notes) across all Google Sheets.
   */
  function deleteDroppedPatient(patientId) {
    return Database.withLock(function () {
      Security.requirePermission('patient.delete');
      var pt = getPatientByIdOrThrow(patientId);
      if (pt.Patient_Status !== 'Dropped') {
        throw new Error('Only Dropped patients can be removed. Please mark "' + pt.Patient_Name + '" as Dropped first.');
      }

      var sheets = [
        { sheet: CONFIG.SHEETS.PATIENTS, col: 'Patient_ID' },
        { sheet: CONFIG.SHEETS.APPOINTMENTS, col: 'Patient_ID' },
        { sheet: CONFIG.SHEETS.ATTENDANCE, col: 'Patient_ID' },
        { sheet: CONFIG.SHEETS.PAYMENTS, col: 'Patient_ID' },
        { sheet: CONFIG.SHEETS.CHARGES, col: 'Patient_ID' },
        { sheet: CONFIG.SHEETS.PACKAGES, col: 'Patient_ID' },
        { sheet: CONFIG.SHEETS.TREATMENT_RECORDS, col: 'Patient_ID' },
        { sheet: CONFIG.SHEETS.ALLOCATIONS, col: 'Patient_ID' },
        { sheet: CONFIG.SHEETS.AUDIT_LOGS, col: 'Entity_ID' }
      ];

      var counts = {};
      for (var i = 0; i < sheets.length; i++) {
        counts[sheets[i].sheet] = Database.deleteRowsByColumn(sheets[i].sheet, sheets[i].col, patientId);
      }

      return {
        deletedPatientId: patientId,
        deletedPatientName: pt.Patient_Name,
        deletedCounts: counts
      };
    });
  }

  return {
    getAllPatientsMap: getAllPatientsMap,
    getPatientByIdOrThrow: getPatientByIdOrThrow,
    checkDuplicatePatient: checkDuplicatePatient,
    registerPatient: registerPatient,
    updatePatient: updatePatient,
    deleteDroppedPatient: deleteDroppedPatient,
    saveTreatmentRecord: saveTreatmentRecord,
    recalculatePatientVisitMetrics: recalculatePatientVisitMetrics,
    searchPatients: searchPatients,
    getPatientProfile: getPatientProfile
  };
})();
