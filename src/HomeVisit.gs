/**
 * HomeVisit.gs
 * Completely isolated Home Visit physiotherapy & rehab portal service.
 * Uses dedicated Home_Visit_Patients, Home_Visit_Logs, and Home_Visit_Payments tabs
 * so clinic records and balances are never mixed or overwritten.
 */

var HomeVisitService = (function () {
  function getPatients_() {
    return Database.readSheetObjectsOptional(CONFIG.SHEETS.HV_PATIENTS);
  }

  function getLogs_() {
    return Database.readSheetObjectsOptional(CONFIG.SHEETS.HV_LOGS);
  }

  function getPayments_() {
    return Database.readSheetObjectsOptional(CONFIG.SHEETS.HV_PAYMENTS);
  }

  function findPatientOrThrow_(hvPatientId) {
    var cleanId = Validation.cleanText(hvPatientId, 30);
    if (!cleanId) throw new Error('Home Visit Patient ID is required.');
    var list = getPatients_();
    for (var i = 0; i < list.length; i++) {
      if (list[i].HV_Patient_ID === cleanId) return list[i];
    }
    throw new Error('Home Visit patient "' + cleanId + '" was not found.');
  }

  function isAdvancePlan_(plan) {
    return plan === 'Monthly Advance' || plan === '15-Day Advance';
  }

  function isPostpaidPlan_(plan) {
    return plan === 'Postpaid After Month' || plan === 'Postpaid After 15 Days';
  }

  function normalizePlanCycleDays_(days, plan) {
    var def = (plan === '15-Day Advance' || plan === 'Postpaid After 15 Days') ? 15 : 30;
    var n = parseInt(days || def, 10);
    if (!isFinite(n) || n < 1 || n > 365) return def;
    return n;
  }

  /**
   * Recomputes Total_Visits, Total_Paid, Pending_Due, Accrued_Postpaid_Due, and
   * Advance_Balance directly from Home_Visit_Logs + Home_Visit_Payments ledger rows.
   */
  function recalculateHvPatientTotals_(hvPatientId) {
    var pt = findPatientOrThrow_(hvPatientId);
    var logs = getLogs_().filter(function (l) { return l.HV_Patient_ID === hvPatientId; });
    var payments = getPayments_().filter(function (p) {
      return p.HV_Patient_ID === hvPatientId && p.Status !== 'Voided';
    });

    logs.sort(function (a, b) {
      if (a.Visit_Date !== b.Visit_Date) return a.Visit_Date < b.Visit_Date ? -1 : 1;
      return String(a.HV_Visit_ID) < String(b.HV_Visit_ID) ? -1 : 1;
    });

    var visitCount = 0;
    var billedPaise = 0;
    for (var i = 0; i < logs.length; i++) {
      var l = logs[i];
      if (l.Visit_Status === 'Visited') {
        visitCount++;
        billedPaise += Validation.toPaise(l.Session_Fee);
      }
    }

    var paidTotalPaise = 0;
    var advanceCyclePaidPaise = 0;
    var nonCyclePaidPaise = 0;
    for (var j = 0; j < payments.length; j++) {
      var py = payments[j];
      var amtP = Validation.toPaise(py.Amount);
      if (py.Payment_Type === 'Refund') {
        paidTotalPaise -= amtP;
        nonCyclePaidPaise -= amtP;
      } else if ((py.Payment_Type === 'Monthly Advance' || py.Payment_Type === '15-Day Advance') && pt.Billing_Basis !== 'Per-Visit') {
        paidTotalPaise += amtP;
        advanceCyclePaidPaise += amtP;
      } else {
        paidTotalPaise += amtP;
        nonCyclePaidPaise += amtP;
      }
    }

    var effectivePaidForLogsP = (isAdvancePlan_(pt.Plan_Type) && pt.Billing_Basis !== 'Per-Visit')
      ? nonCyclePaidPaise
      : paidTotalPaise;

    var pendingDueP = Math.max(0, billedPaise - Math.max(0, effectivePaidForLogsP));
    var advanceBalP = 0;
    if (isAdvancePlan_(pt.Plan_Type) && pt.Billing_Basis === 'Per-Visit') {
      advanceBalP = Math.max(0, paidTotalPaise - billedPaise);
    } else if (effectivePaidForLogsP > billedPaise) {
      advanceBalP = effectivePaidForLogsP - billedPaise;
    }

    var accruedPostpaidP = isPostpaidPlan_(pt.Plan_Type) ? pendingDueP : 0;

    // Synchronize log Payment_Status FIFO based on effective cumulative payments
    var remainingCreditP = Math.max(0, effectivePaidForLogsP);
    for (var k = 0; k < logs.length; k++) {
      var row = logs[k];
      if (row.Visit_Status !== 'Visited') continue;
      var feeP = Validation.toPaise(row.Session_Fee);
      if (feeP <= 0) continue;
      var newPaidP = Math.min(feeP, remainingCreditP);
      remainingCreditP -= newPaidP;
      var targetStatus = row.Payment_Status;
      if (newPaidP >= feeP) {
        if (String(row.Payment_Status || '').indexOf('Paid') !== 0) {
          targetStatus = 'Paid';
        }
      } else if (newPaidP > 0) {
        targetStatus = 'Partially Paid';
      } else if (isPostpaidPlan_(pt.Plan_Type)) {
        if (String(row.Payment_Status || '').indexOf('Postpaid') !== 0) {
          targetStatus = pt.Plan_Type === 'Postpaid After 15 Days' ? 'Postpaid (Pay After 15D)' : 'Postpaid (Pay After Month)';
        }
      } else {
        targetStatus = 'Due';
      }
      if (Validation.toPaise(row.Paid_Amount) !== newPaidP || row.Payment_Status !== targetStatus) {
        Database.updateRowById(CONFIG.SHEETS.HV_LOGS, 'HV_Visit_ID', row.HV_Visit_ID, {
          Paid_Amount: Validation.fromPaise(newPaidP),
          Payment_Status: targetStatus,
          Updated_At: Validation.nowTimestampIST()
        });
      }
    }

    var updatedPt = Database.updateRowById(CONFIG.SHEETS.HV_PATIENTS, 'HV_Patient_ID', hvPatientId, {
      Total_Visits: visitCount,
      Total_Paid: Validation.fromPaise(Math.max(0, paidTotalPaise)),
      Pending_Due: Validation.fromPaise(pendingDueP),
      Accrued_Postpaid_Due: Validation.fromPaise(accruedPostpaidP),
      Advance_Balance: Validation.fromPaise(advanceBalP),
      Updated_At: Validation.nowTimestampIST()
    });

    return {
      patient: updatedPt,
      totalVisits: visitCount,
      totalPaid: Validation.fromPaise(Math.max(0, paidTotalPaise)),
      pendingDue: Validation.fromPaise(pendingDueP),
      advanceBalance: Validation.fromPaise(advanceBalP)
    };
  }

  function assertNoDuplicateHvPatient_(name, phone, address, excludeHvId) {
    var list = getPatients_();
    var targetPhone = Validation.normalizePhoneDigits(phone);
    var targetName = String(name || '').trim().toLowerCase();
    var targetAddr = String(address || '').trim().toLowerCase();
    for (var i = 0; i < list.length; i++) {
      var pt = list[i];
      if (excludeHvId && pt.HV_Patient_ID === excludeHvId) continue;
      if (targetPhone && Validation.normalizePhoneDigits(pt.Phone_Number) === targetPhone) {
        throw new Error('Duplicate Home Visit patient: Phone number "' + phone + '" is already registered to ' + pt.Patient_Name + ' (' + pt.HV_Patient_ID + ').');
      }
      if (targetName && targetAddr &&
          String(pt.Patient_Name || '').trim().toLowerCase() === targetName &&
          String(pt.Address || '').trim().toLowerCase() === targetAddr) {
        throw new Error('Duplicate Home Visit patient: "' + pt.Patient_Name + '" at the same address is already registered (' + pt.HV_Patient_ID + ').');
      }
    }
  }

  function registerPatient(payload) {
    return Database.withLock(function () {
      var ctx = Security.requirePermission('patient.write');
      Database.ensureHomeVisitSheets();

      var p = payload || {};
      var name = Validation.cleanText(p.patientName, 120);
      if (!name) throw new Error('Home Visit patient name is required.');
      var phone = Validation.validatePhoneOptional(p.phoneNumber, 'Phone Number');
      if (!phone) throw new Error('Phone number is compulsory for Home Visit patient.');
      var altPhone = Validation.validatePhoneOptional(p.alternatePhone, 'Alternate Phone');
      var address = Validation.cleanText(p.address, 250);
      if (!address) throw new Error('Home address / area is compulsory for home visit.');
      assertNoDuplicateHvPatient_(name, phone, address, '');

      var planType = Validation.assertEnum(
        p.planType || 'Per-Day',
        CONFIG.ENUMS.HV_PLAN_TYPES,
        'Home Visit Plan Type'
      );
      var billingBasis = Validation.assertEnum(
        p.billingBasis || (isAdvancePlan_(planType) ? 'Monthly Fixed' : 'Per-Visit'),
        CONFIG.ENUMS.HV_BILLING_BASIS,
        'Billing Basis'
      );
      var agreedFee = Validation.assertNonNegativeMoney(
        p.agreedFee !== undefined && p.agreedFee !== '' ? p.agreedFee : 300,
        'Home Visit Fee'
      );
      var cycleDays = normalizePlanCycleDays_(p.planCycleDays, planType);
      var startDate = Validation.assertValidDate(p.planStartDate || Validation.todayIST(), 'Start Date');
      var collectAdvanceNow = Boolean(p.collectAdvanceNow);
      var advancePaidAmt = collectAdvanceNow
        ? Validation.assertPositiveMoney(
            p.advanceAmount !== undefined && p.advanceAmount !== '' ? p.advanceAmount : agreedFee,
            'Advance Amount'
          )
        : 0;
      var paymentMode = Validation.assertEnum(
        p.paymentMode || 'Cash',
        CONFIG.ENUMS.PAYMENT_MODES,
        'Payment Mode'
      );

      var endDate = '';
      if (isPostpaidPlan_(planType) || (isAdvancePlan_(planType) && collectAdvanceNow)) {
        endDate = Validation.addDaysIST(startDate, cycleDays - 1);
      }

      var hvId = Database.generateNextId('HV', CONFIG.SHEETS.HV_PATIENTS, 'HV_Patient_ID', 4);
      var now = Validation.nowTimestampIST();
      var ptRecord = Database.appendRowObject(CONFIG.SHEETS.HV_PATIENTS, {
        HV_Patient_ID: hvId,
        Patient_Name: name,
        Phone_Number: phone,
        Alternate_Phone: altPhone,
        Age: Validation.cleanText(p.age, 12),
        Gender: Validation.cleanText(p.gender, 20),
        Address: address,
        Landmark_Or_Map: Validation.cleanText(p.landmarkOrMap, 250),
        Preferred_Time_Slot: Validation.cleanText(p.preferredTimeSlot, 60),
        Primary_Reason: Validation.cleanText(p.primaryReason, 200),
        Plan_Type: planType,
        Billing_Basis: billingBasis,
        Agreed_Fee: Validation.roundMoney(agreedFee),
        Plan_Cycle_Days: cycleDays,
        Plan_Start_Date: startDate,
        Plan_End_Date: endDate,
        Advance_Balance: 0,
        Accrued_Postpaid_Due: 0,
        Total_Visits: 0,
        Total_Paid: 0,
        Pending_Due: 0,
        Status: 'Active',
        Notes: Validation.cleanText(p.notes, 300),
        Created_At: now,
        Updated_At: now
      });

      var advancePayment = null;
      if (collectAdvanceNow && advancePaidAmt > 0) {
        var payId = Database.generateNextId('HVP', CONFIG.SHEETS.HV_PAYMENTS, 'HV_Payment_ID', 5);
        var advPayType = planType === '15-Day Advance' ? '15-Day Advance' : 'Monthly Advance';
        advancePayment = Database.appendRowObject(CONFIG.SHEETS.HV_PAYMENTS, {
          HV_Payment_ID: payId,
          HV_Patient_ID: hvId,
          HV_Visit_ID: '',
          Payment_Date: startDate,
          Payment_Time: Validation.currentTimeIST(),
          Payment_Type: advPayType,
          Billing_Mode: billingBasis,
          Payment_Mode: paymentMode,
          Amount: Validation.roundMoney(advancePaidAmt),
          Cycle_Period: startDate + '_to_' + (endDate || Validation.addDaysIST(startDate, cycleDays - 1)),
          Notes: (planType === '15-Day Advance' ? '15-Day Advance Deposit (' : '1-Month Advance Deposit (') + billingBasis + ')',
          Recorded_By: ctx.email,
          Status: 'Active',
          Idempotency_Key: Validation.cleanText(p.idempotencyKey || '', 80),
          Created_At: now
        });
      }

      var metrics = recalculateHvPatientTotals_(hvId);
      Security.logAudit('HomeVisitPatient', hvId, 'HV_REGISTER',
        'Registered Home Visit patient ' + name + ' (' + planType + ', ₹' + agreedFee + ')', null, ptRecord);

      return {
        patient: metrics.patient,
        advancePayment: advancePayment
      };
    });
  }

  function updatePatient(hvPatientId, payload) {
    return Database.withLock(function () {
      Security.requirePermission('patient.write');
      Database.ensureHomeVisitSheets();
      var existing = findPatientOrThrow_(hvPatientId);
      var p = payload || {};
      var patch = { Updated_At: Validation.nowTimestampIST() };

      if (p.patientName !== undefined) {
        var nm = Validation.cleanText(p.patientName, 120);
        if (!nm) throw new Error('Patient name cannot be empty.');
        patch.Patient_Name = nm;
      }
      if (p.phoneNumber !== undefined) {
        var ph = Validation.validatePhoneOptional(p.phoneNumber, 'Phone Number');
        if (!ph) throw new Error('Phone number cannot be empty.');
        patch.Phone_Number = ph;
      }
      if (p.alternatePhone !== undefined) patch.Alternate_Phone = Validation.validatePhoneOptional(p.alternatePhone, 'Alternate Phone');
      if (p.age !== undefined) patch.Age = Validation.cleanText(p.age, 12);
      if (p.gender !== undefined) patch.Gender = Validation.cleanText(p.gender, 20);
      if (p.address !== undefined) {
        var addr = Validation.cleanText(p.address, 250);
        if (!addr) throw new Error('Home address cannot be empty.');
        patch.Address = addr;
      }
      assertNoDuplicateHvPatient_(
        patch.Patient_Name !== undefined ? patch.Patient_Name : existing.Patient_Name,
        patch.Phone_Number !== undefined ? patch.Phone_Number : existing.Phone_Number,
        patch.Address !== undefined ? patch.Address : existing.Address,
        hvPatientId
      );
      if (p.landmarkOrMap !== undefined) patch.Landmark_Or_Map = Validation.cleanText(p.landmarkOrMap, 250);
      if (p.preferredTimeSlot !== undefined) patch.Preferred_Time_Slot = Validation.cleanText(p.preferredTimeSlot, 60);
      if (p.primaryReason !== undefined) patch.Primary_Reason = Validation.cleanText(p.primaryReason, 200);
      if (p.planType !== undefined) patch.Plan_Type = Validation.assertEnum(p.planType, CONFIG.ENUMS.HV_PLAN_TYPES, 'Plan Type');
      if (p.billingBasis !== undefined) patch.Billing_Basis = Validation.assertEnum(p.billingBasis, CONFIG.ENUMS.HV_BILLING_BASIS, 'Billing Basis');
      if (p.agreedFee !== undefined && p.agreedFee !== '') patch.Agreed_Fee = Validation.assertNonNegativeMoney(p.agreedFee, 'Home Visit Fee');
      if (p.planCycleDays !== undefined) patch.Plan_Cycle_Days = normalizePlanCycleDays_(p.planCycleDays, patch.Plan_Type || existing.Plan_Type);
      if (p.planStartDate !== undefined && p.planStartDate !== '') patch.Plan_Start_Date = Validation.assertValidDate(p.planStartDate, 'Cycle Start Date');
      if (p.planEndDate !== undefined) patch.Plan_End_Date = p.planEndDate ? Validation.assertValidDate(p.planEndDate, 'Cycle End Date') : '';
      if (p.status !== undefined) patch.Status = Validation.assertEnum(p.status, CONFIG.ENUMS.PATIENT_STATUS, 'Status');
      if (p.notes !== undefined) patch.Notes = Validation.cleanText(p.notes, 300);

      Database.updateRowById(CONFIG.SHEETS.HV_PATIENTS, 'HV_Patient_ID', hvPatientId, patch);
      var metrics = recalculateHvPatientTotals_(hvPatientId);
      Security.logAudit('HomeVisitPatient', hvPatientId, 'HV_UPDATE', 'Updated Home Visit patient ' + metrics.patient.Patient_Name, existing, metrics.patient);
      return { patient: metrics.patient };
    });
  }

  function deletePatient(hvPatientId) {
    return Database.withLock(function () {
      Security.requirePermission('patient.delete');
      Database.ensureHomeVisitSheets();
      var existing = findPatientOrThrow_(hvPatientId);
      var removedPayments = Database.deleteRowsByColumn(CONFIG.SHEETS.HV_PAYMENTS, 'HV_Patient_ID', hvPatientId);
      var removedLogs = Database.deleteRowsByColumn(CONFIG.SHEETS.HV_LOGS, 'HV_Patient_ID', hvPatientId);
      var removedPatients = Database.deleteRowsByColumn(CONFIG.SHEETS.HV_PATIENTS, 'HV_Patient_ID', hvPatientId);

      Security.logAudit('HomeVisitPatient', hvPatientId, 'HV_DELETE',
        'Deleted Home Visit patient ' + existing.Patient_Name + ' (isolated from Clinic records)',
        existing, { removedPatients: removedPatients, removedLogs: removedLogs, removedPayments: removedPayments });

      return {
        deletedHvPatientId: hvPatientId,
        deletedName: existing.Patient_Name,
        removedLogs: removedLogs,
        removedPayments: removedPayments
      };
    });
  }

  /**
   * Records a Home Visit outcome for a date:
   * - Visited (with Per-Day payment/due, Monthly Advance auto-cover/renew, or Postpaid accrual)
   * - Missed - Patient Refused (with Patient reason)
   * - Missed - Doctor Unavailable (with Doctor reason)
   * - Pending
   */
  function markVisit(payload) {
    return Database.withLock(function () {
      var ctx = Security.requirePermission('attendance.mark');
      Database.ensureHomeVisitSheets();

      var p = payload || {};
      var hvId = Validation.cleanText(p.hvPatientId, 30);
      var pt = findPatientOrThrow_(hvId);
      var visitDate = Validation.assertValidDate(p.visitDate || Validation.todayIST(), 'Visit Date');
      var visitStatus = Validation.assertEnum(p.visitStatus || 'Visited', CONFIG.ENUMS.HV_VISIT_STATUS, 'Visit Status');
      var now = Validation.nowTimestampIST();
      var visitTime = Validation.cleanText(p.visitTime, 20) || (visitStatus === 'Pending' ? '' : Validation.currentTimeIST());

      var allLogs = getLogs_();
      var existingLog = null;
      for (var i = 0; i < allLogs.length; i++) {
        if (p.hvVisitId && allLogs[i].HV_Visit_ID === p.hvVisitId) {
          existingLog = allLogs[i];
          break;
        }
        if (allLogs[i].HV_Patient_ID === hvId && allLogs[i].Visit_Date === visitDate && !p.forceExtraVisit) {
          existingLog = allLogs[i];
          break;
        }
      }

      if (existingLog && existingLog.Visit_Status === 'Visited' && visitStatus === 'Visited' && !p.hvVisitId && !p.allowOverwriteVisit) {
        return {
          duplicatePrevented: true,
          visit: existingLog,
          payment: null,
          patient: pt,
          message: pt.Patient_Name + ' is already marked Visited on ' + visitDate + '.'
        };
      }

      var missedBy = '';
      var missedReason = '';
      if (visitStatus === 'Missed - Patient Refused') {
        missedBy = 'Patient';
        missedReason = Validation.cleanText(p.missedReason, 220) || 'Patient absent / unavailable today';
      } else if (visitStatus === 'Missed - Doctor Unavailable') {
        missedBy = 'Doctor';
        missedReason = Validation.cleanText(p.missedReason, 220) || 'Doctor unavailable today';
      }

      var sessionFee = 0;
      var paymentStatus = visitStatus === 'Pending' ? 'Pending' : 'No Charge';
      var paidAmtNow = 0;
      var paymentMode = Validation.assertEnum(p.paymentMode || 'Cash', CONFIG.ENUMS.PAYMENT_MODES, 'Payment Mode');
      var cycleKey = '';
      var paymentRecord = null;
      var agreedFee = Validation.roundMoney(pt.Agreed_Fee || 0);
      var cycleDays = normalizePlanCycleDays_(pt.Plan_Cycle_Days, pt.Plan_Type);

      if (visitStatus === 'Visited') {
        if (isAdvancePlan_(pt.Plan_Type)) {
          var advLabel = pt.Plan_Type === '15-Day Advance' ? '15D Advance' : '1M Advance';
          var cycleActive = Boolean(
            pt.Plan_Start_Date && pt.Plan_End_Date &&
            visitDate >= pt.Plan_Start_Date && visitDate <= pt.Plan_End_Date
          );

          // Allow collecting/renewing 15-Day or 1-Month Advance right inside the Mark Visited action
          if (!cycleActive && p.paymentAction === 'collect_advance') {
            var advAmt = Validation.assertPositiveMoney(
              p.paymentAmount !== undefined && p.paymentAmount !== '' ? p.paymentAmount : agreedFee,
              advLabel + ' Amount'
            );
            var newEnd = Validation.addDaysIST(visitDate, cycleDays - 1);
            cycleKey = visitDate + '_to_' + newEnd;
            Database.updateRowById(CONFIG.SHEETS.HV_PATIENTS, 'HV_Patient_ID', hvId, {
              Plan_Start_Date: visitDate,
              Plan_End_Date: newEnd,
              Updated_At: now
            });
            pt.Plan_Start_Date = visitDate;
            pt.Plan_End_Date = newEnd;
            cycleActive = true;
            var advPayId = Database.generateNextId('HVP', CONFIG.SHEETS.HV_PAYMENTS, 'HV_Payment_ID', 5);
            paymentRecord = Database.appendRowObject(CONFIG.SHEETS.HV_PAYMENTS, {
              HV_Payment_ID: advPayId,
              HV_Patient_ID: hvId,
              HV_Visit_ID: existingLog ? existingLog.HV_Visit_ID : '',
              Payment_Date: visitDate,
              Payment_Time: visitTime || Validation.currentTimeIST(),
              Payment_Type: pt.Plan_Type === '15-Day Advance' ? '15-Day Advance' : 'Monthly Advance',
              Billing_Mode: pt.Billing_Basis || 'Monthly Fixed',
              Payment_Mode: paymentMode,
              Amount: Validation.roundMoney(advAmt),
              Cycle_Period: cycleKey,
              Notes: Validation.cleanText(p.notes, 200) || (advLabel + ' Deposit'),
              Recorded_By: ctx.email,
              Status: 'Active',
              Idempotency_Key: Validation.cleanText(p.idempotencyKey || '', 80),
              Created_At: now
            });
          }

          if (pt.Plan_Start_Date && pt.Plan_End_Date) {
            cycleKey = pt.Plan_Start_Date + '_to_' + pt.Plan_End_Date;
          }
          if (pt.Billing_Basis === 'Per-Visit') {
            sessionFee = p.sessionFee !== undefined && p.sessionFee !== ''
              ? Validation.assertNonNegativeMoney(p.sessionFee, 'Visit Fee')
              : agreedFee;
            paymentStatus = Number(pt.Advance_Balance || 0) >= sessionFee
              ? ('Paid (' + advLabel + ')')
              : 'Due';
          } else {
            sessionFee = 0;
            paymentStatus = cycleActive ? ('Paid (' + advLabel + ')') : (advLabel + ' Pending / Renew');
          }
        } else if (isPostpaidPlan_(pt.Plan_Type)) {
          var postLbl = pt.Plan_Type === 'Postpaid After 15 Days' ? '15D' : '1M';
          var startD = pt.Plan_Start_Date || visitDate;
          var endD = pt.Plan_End_Date || Validation.addDaysIST(startD, cycleDays - 1);
          // Start a fresh postpaid cycle if previous cycle already finished
          if (visitDate > endD) {
            startD = visitDate;
            endD = Validation.addDaysIST(startD, cycleDays - 1);
          }
          if (pt.Plan_Start_Date !== startD || pt.Plan_End_Date !== endD) {
            Database.updateRowById(CONFIG.SHEETS.HV_PATIENTS, 'HV_Patient_ID', hvId, {
              Plan_Start_Date: startD,
              Plan_End_Date: endD,
              Updated_At: now
            });
          }
          cycleKey = startD + '_to_' + endD;

          if (pt.Billing_Basis === 'Monthly Fixed') {
            var alreadyBilledCycle = allLogs.some(function (ol) {
              return ol.HV_Patient_ID === hvId &&
                ol.Billing_Cycle_Key === cycleKey &&
                ol.Visit_Status === 'Visited' &&
                Validation.toPaise(ol.Session_Fee) > 0 &&
                (!existingLog || ol.HV_Visit_ID !== existingLog.HV_Visit_ID);
            });
            sessionFee = alreadyBilledCycle ? 0 : agreedFee;
            paymentStatus = alreadyBilledCycle
              ? ('Postpaid (' + postLbl + ' Cycle Covered)')
              : ('Postpaid (Pay After ' + postLbl + ')');
          } else {
            sessionFee = p.sessionFee !== undefined && p.sessionFee !== ''
              ? Validation.assertNonNegativeMoney(p.sessionFee, 'Visit Fee')
              : agreedFee;
            paymentStatus = 'Postpaid (Pay After ' + postLbl + ')';
          }

          if (p.paymentAction === 'paid' && Number(p.paymentAmount || 0) > 0) {
            paidAmtNow = Validation.assertPositiveMoney(p.paymentAmount, 'Payment Amount');
          }
        } else {
          // Per-Day Payment
          sessionFee = p.sessionFee !== undefined && p.sessionFee !== ''
            ? Validation.assertNonNegativeMoney(p.sessionFee, 'Visit Fee')
            : agreedFee;
          if (p.paymentAction === 'paid') {
            paidAmtNow = p.paymentAmount !== undefined && p.paymentAmount !== ''
              ? Validation.assertNonNegativeMoney(p.paymentAmount, 'Payment Amount')
              : sessionFee;
            paymentStatus = paidAmtNow >= sessionFee
              ? ('Paid (' + paymentMode + ')')
              : (paidAmtNow > 0 ? 'Partially Paid' : 'Due');
          } else {
            paymentStatus = 'Due';
          }
        }
      }

      var logPatch = {
        HV_Patient_ID: hvId,
        Visit_Date: visitDate,
        Visit_Time: visitTime,
        Visit_Status: visitStatus,
        Missed_By: missedBy,
        Missed_Reason: missedReason,
        Plan_Type: pt.Plan_Type,
        Session_Fee: Validation.roundMoney(sessionFee),
        Payment_Status: paymentStatus,
        Paid_Amount: Validation.roundMoney(paidAmtNow),
        Payment_Mode: paidAmtNow > 0 || paymentRecord ? paymentMode : '',
        Billing_Cycle_Key: cycleKey,
        Treatment_Notes: Validation.cleanText(p.treatmentNotes, 300),
        Next_Visit_Date: p.nextVisitDate ? Validation.assertOptionalDate(p.nextVisitDate, 'Next Visit Date') : '',
        Recorded_By: ctx.email,
        Updated_At: now
      };

      var visitRecord;
      if (existingLog) {
        visitRecord = Database.updateRowById(CONFIG.SHEETS.HV_LOGS, 'HV_Visit_ID', existingLog.HV_Visit_ID, logPatch);
      } else {
        logPatch.HV_Visit_ID = Database.generateNextId('HVV', CONFIG.SHEETS.HV_LOGS, 'HV_Visit_ID', 5);
        logPatch.Created_At = now;
        visitRecord = Database.appendRowObject(CONFIG.SHEETS.HV_LOGS, logPatch);
      }

      if (visitStatus === 'Visited' && paidAmtNow > 0 && !paymentRecord) {
        var payType = isPostpaidPlan_(pt.Plan_Type) ? 'Postpaid Settlement' : 'Per-Day Payment';
        var pId = Database.generateNextId('HVP', CONFIG.SHEETS.HV_PAYMENTS, 'HV_Payment_ID', 5);
        paymentRecord = Database.appendRowObject(CONFIG.SHEETS.HV_PAYMENTS, {
          HV_Payment_ID: pId,
          HV_Patient_ID: hvId,
          HV_Visit_ID: visitRecord.HV_Visit_ID,
          Payment_Date: visitDate,
          Payment_Time: visitTime || Validation.currentTimeIST(),
          Payment_Type: payType,
          Billing_Mode: pt.Billing_Basis || 'Per-Visit',
          Payment_Mode: paymentMode,
          Amount: Validation.roundMoney(paidAmtNow),
          Cycle_Period: cycleKey,
          Notes: Validation.cleanText(p.notes, 200) || ('Visit on ' + visitDate),
          Recorded_By: ctx.email,
          Status: 'Active',
          Idempotency_Key: Validation.cleanText(p.idempotencyKey || '', 80),
          Created_At: now
        });
      }

      var metrics = recalculateHvPatientTotals_(hvId);
      Security.logAudit('HomeVisitLog', visitRecord.HV_Visit_ID, 'HV_MARK_VISIT',
        'Marked ' + pt.Patient_Name + ' as ' + visitStatus + ' on ' + visitDate + (missedReason ? ' (' + missedReason + ')' : ''),
        existingLog, visitRecord);

      return {
        visit: visitRecord,
        payment: paymentRecord,
        patient: metrics.patient
      };
    });
  }

  function recordPayment(payload) {
    return Database.withLock(function () {
      var ctx = Security.requirePermission('payment.record');
      Database.ensureHomeVisitSheets();

      var p = payload || {};
      var hvId = Validation.cleanText(p.hvPatientId, 30);
      var pt = findPatientOrThrow_(hvId);
      var idempKey = Validation.cleanText(p.idempotencyKey || '', 80);

      if (idempKey) {
        var allPays = getPayments_();
        for (var i = 0; i < allPays.length; i++) {
          if (allPays[i].Idempotency_Key === idempKey) {
            return {
              duplicatePrevented: true,
              payment: allPays[i],
              patient: pt
            };
          }
        }
      }

      var paymentType = Validation.assertEnum(
        p.paymentType || (pt.Plan_Type === '15-Day Advance' ? '15-Day Advance' : (pt.Plan_Type === 'Monthly Advance' ? 'Monthly Advance' : (isPostpaidPlan_(pt.Plan_Type) ? 'Postpaid Settlement' : 'Per-Day Payment'))),
        CONFIG.ENUMS.HV_PAYMENT_TYPES,
        'Home Visit Payment Type'
      );
      var paymentMode = Validation.assertEnum(p.paymentMode || 'Cash', CONFIG.ENUMS.PAYMENT_MODES, 'Payment Mode');
      var amount = Validation.assertPositiveMoney(p.amount, 'Payment Amount');
      var payDate = Validation.assertValidDate(p.paymentDate || Validation.todayIST(), 'Payment Date');
      var payTime = Validation.cleanText(p.paymentTime, 20) || Validation.currentTimeIST();
      var now = Validation.nowTimestampIST();
      var defaultCycleDays = paymentType === '15-Day Advance' ? 15 : (paymentType === 'Monthly Advance' ? 30 : pt.Plan_Cycle_Days);
      var cycleDays = normalizePlanCycleDays_(p.planCycleDays || defaultCycleDays, pt.Plan_Type);
      var cyclePeriod = Validation.cleanText(p.cyclePeriod, 40);

      if (paymentType === 'Monthly Advance' || paymentType === '15-Day Advance') {
        var cStart = Validation.assertValidDate(p.cycleStartDate || payDate, 'Advance Cycle Start');
        var cEnd = Validation.addDaysIST(cStart, cycleDays - 1);
        cyclePeriod = cStart + '_to_' + cEnd;
        Database.updateRowById(CONFIG.SHEETS.HV_PATIENTS, 'HV_Patient_ID', hvId, {
          Plan_Type: paymentType === '15-Day Advance' ? '15-Day Advance' : 'Monthly Advance',
          Plan_Cycle_Days: cycleDays,
          Plan_Start_Date: cStart,
          Plan_End_Date: cEnd,
          Updated_At: now
        });
      }

      var payId = Database.generateNextId('HVP', CONFIG.SHEETS.HV_PAYMENTS, 'HV_Payment_ID', 5);
      var payRow = Database.appendRowObject(CONFIG.SHEETS.HV_PAYMENTS, {
        HV_Payment_ID: payId,
        HV_Patient_ID: hvId,
        HV_Visit_ID: Validation.cleanText(p.hvVisitId, 30),
        Payment_Date: payDate,
        Payment_Time: payTime,
        Payment_Type: paymentType,
        Billing_Mode: pt.Billing_Basis || 'Per-Visit',
        Payment_Mode: paymentMode,
        Amount: Validation.roundMoney(amount),
        Cycle_Period: cyclePeriod,
        Notes: Validation.cleanText(p.notes, 250) || paymentType,
        Recorded_By: ctx.email,
        Status: 'Active',
        Idempotency_Key: idempKey,
        Created_At: now
      });

      var metrics = recalculateHvPatientTotals_(hvId);
      Security.logAudit('HomeVisitPayment', payId, 'HV_RECORD_PAYMENT',
        paymentType + ' ₹' + amount + ' (' + paymentMode + ') for ' + pt.Patient_Name, null, payRow);

      return {
        duplicatePrevented: false,
        payment: payRow,
        patient: metrics.patient
      };
    });
  }

  function findLogOrThrow_(hvVisitId) {
    var cleanId = Validation.cleanText(hvVisitId, 30);
    var logs = getLogs_();
    for (var i = 0; i < logs.length; i++) {
      if (logs[i].HV_Visit_ID === cleanId) return logs[i];
    }
    throw new Error('Home Visit log not found: ' + cleanId);
  }

  function promoteRemainingPostpaidCycleFeeIfNeeded_(pt, removedOrDemotedLog, logsAfter) {
    if (!pt || !isPostpaidPlan_(pt.Plan_Type) || pt.Billing_Basis !== 'Monthly Fixed') return;
    if (!removedOrDemotedLog || !removedOrDemotedLog.Billing_Cycle_Key) return;
    if (Validation.toPaise(removedOrDemotedLog.Session_Fee) <= 0) return;

    var cKey = removedOrDemotedLog.Billing_Cycle_Key;
    var stillHasFee = logsAfter.some(function (l) {
      return l.HV_Patient_ID === pt.HV_Patient_ID &&
        l.Billing_Cycle_Key === cKey &&
        l.Visit_Status === 'Visited' &&
        Validation.toPaise(l.Session_Fee) > 0;
    });
    if (stillHasFee) return;

    var candidate = logsAfter.find(function (l) {
      return l.HV_Patient_ID === pt.HV_Patient_ID &&
        l.Billing_Cycle_Key === cKey &&
        l.Visit_Status === 'Visited';
    });
    if (candidate) {
      var postLbl = pt.Plan_Type === 'Postpaid After 15 Days' ? '15D' : '1M';
      Database.updateRowById(CONFIG.SHEETS.HV_LOGS, 'HV_Visit_ID', candidate.HV_Visit_ID, {
        Session_Fee: Validation.roundMoney(pt.Agreed_Fee || removedOrDemotedLog.Session_Fee || 0),
        Payment_Status: 'Postpaid (Pay After ' + postLbl + ')',
        Updated_At: Validation.nowTimestampIST()
      });
    }
  }

  function updateVisitLog(hvVisitId, payload) {
    return Database.withLock(function () {
      var ctx = Security.requirePermission('attendance.correct');
      Database.ensureHomeVisitSheets();

      var existingLog = findLogOrThrow_(hvVisitId);
      var hvId = existingLog.HV_Patient_ID;
      var pt = findPatientOrThrow_(hvId);
      var p = payload || {};
      var now = Validation.nowTimestampIST();

      var newDate = Validation.assertValidDate(p.visitDate || existingLog.Visit_Date, 'Visit Date');
      var newStatus = Validation.assertEnum(p.visitStatus || existingLog.Visit_Status, CONFIG.ENUMS.HV_VISIT_STATUS, 'Visit Status');
      var allLogs = getLogs_();

      if (newStatus === 'Visited') {
        var dupOnDate = allLogs.find(function (l) {
          return l.HV_Patient_ID === hvId &&
            l.HV_Visit_ID !== hvVisitId &&
            l.Visit_Date === newDate &&
            l.Visit_Status === 'Visited';
        });
        if (dupOnDate && !p.forceExtraVisit) {
          throw new Error(pt.Patient_Name + ' already has a Visited entry on ' + newDate + '. Pick another date or delete the duplicate first.');
        }
      }

      var missedBy = '';
      var missedReason = '';
      if (newStatus === 'Missed - Patient Refused') {
        missedBy = 'Patient';
        missedReason = Validation.cleanText(p.missedReason, 220) || 'Patient absent / unavailable';
      } else if (newStatus === 'Missed - Doctor Unavailable') {
        missedBy = 'Doctor';
        missedReason = Validation.cleanText(p.missedReason, 220) || 'Doctor unavailable';
      }

      // Remove stale per-visit payment rows linked to this specific log before re-applying
      Database.deleteRowsByColumn(CONFIG.SHEETS.HV_PAYMENTS, 'HV_Visit_ID', hvVisitId);

      var sessionFee = 0;
      var paymentStatus = newStatus === 'Pending' ? 'Pending' : 'No Charge';
      var paidAmtNow = 0;
      var paymentMode = Validation.assertEnum(p.paymentMode || existingLog.Payment_Mode || 'Cash', CONFIG.ENUMS.PAYMENT_MODES, 'Payment Mode');
      var cycleKey = '';
      var paymentRecord = null;
      var agreedFee = Validation.roundMoney(pt.Agreed_Fee || 0);
      var cycleDays = normalizePlanCycleDays_(pt.Plan_Cycle_Days, pt.Plan_Type);

      if (newStatus === 'Visited') {
        if (isAdvancePlan_(pt.Plan_Type)) {
          var advLabel = pt.Plan_Type === '15-Day Advance' ? '15D Advance' : '1M Advance';
          var cycleActive = Boolean(pt.Plan_Start_Date && pt.Plan_End_Date && newDate >= pt.Plan_Start_Date && newDate <= pt.Plan_End_Date);
          cycleKey = (pt.Plan_Start_Date && pt.Plan_End_Date) ? (pt.Plan_Start_Date + '_to_' + pt.Plan_End_Date) : '';
          if (pt.Billing_Basis === 'Per-Visit') {
            sessionFee = agreedFee;
            paymentStatus = Number(pt.Advance_Balance || 0) >= sessionFee ? ('Paid (' + advLabel + ')') : 'Due';
          } else {
            sessionFee = 0;
            paymentStatus = cycleActive ? ('Paid (' + advLabel + ')') : (advLabel + ' Pending / Renew');
          }
        } else if (isPostpaidPlan_(pt.Plan_Type)) {
          var postLbl = pt.Plan_Type === 'Postpaid After 15 Days' ? '15D' : '1M';
          var startD = pt.Plan_Start_Date || newDate;
          var endD = pt.Plan_End_Date || Validation.addDaysIST(startD, cycleDays - 1);
          cycleKey = startD + '_to_' + endD;
          if (pt.Billing_Basis === 'Monthly Fixed') {
            var otherBilledCycle = allLogs.some(function (ol) {
              return ol.HV_Patient_ID === hvId &&
                ol.HV_Visit_ID !== hvVisitId &&
                ol.Billing_Cycle_Key === cycleKey &&
                ol.Visit_Status === 'Visited' &&
                Validation.toPaise(ol.Session_Fee) > 0;
            });
            sessionFee = otherBilledCycle ? 0 : agreedFee;
            paymentStatus = otherBilledCycle
              ? ('Postpaid (' + postLbl + ' Cycle Covered)')
              : ('Postpaid (Pay After ' + postLbl + ')');
          } else {
            sessionFee = agreedFee;
            paymentStatus = 'Postpaid (Pay After ' + postLbl + ')';
          }
          if (p.paymentAction === 'paid' && Number(p.paymentAmount || 0) > 0) {
            paidAmtNow = Validation.assertPositiveMoney(p.paymentAmount, 'Payment Amount');
          }
        } else {
          sessionFee = agreedFee;
          if (p.paymentAction === 'paid') {
            paidAmtNow = p.paymentAmount !== undefined && p.paymentAmount !== ''
              ? Validation.assertNonNegativeMoney(p.paymentAmount, 'Payment Amount')
              : sessionFee;
            paymentStatus = paidAmtNow >= sessionFee ? ('Paid (' + paymentMode + ')') : (paidAmtNow > 0 ? 'Partially Paid' : 'Due');
          } else {
            paymentStatus = 'Due';
          }
        }
      }

      var updatedLog = Database.updateRowById(CONFIG.SHEETS.HV_LOGS, 'HV_Visit_ID', hvVisitId, {
        Visit_Date: newDate,
        Visit_Status: newStatus,
        Missed_By: missedBy,
        Missed_Reason: missedReason,
        Session_Fee: Validation.roundMoney(sessionFee),
        Payment_Status: paymentStatus,
        Paid_Amount: Validation.roundMoney(paidAmtNow),
        Payment_Mode: paidAmtNow > 0 ? paymentMode : '',
        Billing_Cycle_Key: cycleKey,
        Treatment_Notes: p.treatmentNotes !== undefined ? Validation.cleanText(p.treatmentNotes, 300) : (existingLog.Treatment_Notes || ''),
        Recorded_By: ctx.email,
        Updated_At: now
      });

      if (newStatus === 'Visited' && paidAmtNow > 0) {
        var payType = isPostpaidPlan_(pt.Plan_Type) ? 'Postpaid Settlement' : 'Per-Day Payment';
        var pId = Database.generateNextId('HVP', CONFIG.SHEETS.HV_PAYMENTS, 'HV_Payment_ID', 5);
        paymentRecord = Database.appendRowObject(CONFIG.SHEETS.HV_PAYMENTS, {
          HV_Payment_ID: pId,
          HV_Patient_ID: hvId,
          HV_Visit_ID: hvVisitId,
          Payment_Date: newDate,
          Payment_Time: existingLog.Visit_Time || Validation.currentTimeIST(),
          Payment_Type: payType,
          Billing_Mode: pt.Billing_Basis || 'Per-Visit',
          Payment_Mode: paymentMode,
          Amount: Validation.roundMoney(paidAmtNow),
          Cycle_Period: cycleKey,
          Notes: (p.treatmentNotes ? Validation.cleanText(p.treatmentNotes, 120) + ' • ' : '') + 'Edited visit on ' + newDate,
          Recorded_By: ctx.email,
          Status: 'Active',
          Idempotency_Key: '',
          Created_At: now
        });
      }

      if (newStatus !== 'Visited' && existingLog.Visit_Status === 'Visited') {
        promoteRemainingPostpaidCycleFeeIfNeeded_(pt, existingLog, getLogs_());
      }

      var metrics = recalculateHvPatientTotals_(hvId);
      Security.logAudit('HomeVisitLog', hvVisitId, 'HV_UPDATE_VISIT',
        'Updated Home Visit log for ' + pt.Patient_Name + ' (' + existingLog.Visit_Date + ' ' + existingLog.Visit_Status + ' -> ' + newDate + ' ' + newStatus + ')',
        existingLog, updatedLog);

      return {
        visit: updatedLog,
        payment: paymentRecord,
        patient: metrics.patient
      };
    });
  }

  function deleteVisitLog(hvVisitId, reason) {
    return Database.withLock(function () {
      Security.requirePermission('attendance.correct');
      Database.ensureHomeVisitSheets();

      var existingLog = findLogOrThrow_(hvVisitId);
      var hvId = existingLog.HV_Patient_ID;
      var pt = findPatientOrThrow_(hvId);

      var removedPayments = Database.deleteRowsByColumn(CONFIG.SHEETS.HV_PAYMENTS, 'HV_Visit_ID', hvVisitId);
      var removedLogs = Database.deleteRowsByColumn(CONFIG.SHEETS.HV_LOGS, 'HV_Visit_ID', hvVisitId);

      if (existingLog.Visit_Status === 'Visited') {
        promoteRemainingPostpaidCycleFeeIfNeeded_(pt, existingLog, getLogs_());
      }

      var metrics = recalculateHvPatientTotals_(hvId);
      Security.logAudit('HomeVisitLog', hvVisitId, 'HV_DELETE_VISIT',
        'Deleted mistaken Home Visit log (' + existingLog.Visit_Date + ' ' + existingLog.Visit_Status + ') for ' + pt.Patient_Name + (reason ? ': ' + reason : ''),
        existingLog, { removedLogs: removedLogs, removedPayments: removedPayments });

      return {
        deletedHvVisitId: hvVisitId,
        hvPatientId: hvId,
        removedLogs: removedLogs,
        removedPayments: removedPayments,
        patient: metrics.patient
      };
    });
  }

  function getHomeVisitDashboard(dateStr) {
    Security.requirePermission('patient.read');
    var targetDate = Validation.assertOptionalDate(dateStr, 'Date') || Validation.todayIST();
    var patients = getPatients_();
    var logs = getLogs_();
    var payments = getPayments_();
    return {
      date: targetDate,
      patients: patients,
      logs: logs,
      payments: payments
    };
  }

  return {
    registerPatient: registerPatient,
    updatePatient: updatePatient,
    deletePatient: deletePatient,
    markVisit: markVisit,
    updateVisitLog: updateVisitLog,
    deleteVisitLog: deleteVisitLog,
    recordPayment: recordPayment,
    getHomeVisitDashboard: getHomeVisitDashboard
  };
})();
