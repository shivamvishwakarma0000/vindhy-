/**
 * Reports.gs
 * Live dashboard KPIs, daily reports, monthly/date-range reports, and CSV exports.
 * Clearly separates money collected, charges generated, outstanding receivables,
 * advance deposits, and refunds.
 */

var ReportsService = (function () {
  function initPaymentModesMap() {
    var map = {};
    for (var i = 0; i < CONFIG.ENUMS.PAYMENT_MODES.length; i++) {
      map[CONFIG.ENUMS.PAYMENT_MODES[i]] = 0;
    }
    return map;
  }

  function getDashboardSummary(dateStr) {
    Security.requirePermission('dashboard.read');
    var date = Validation.assertOptionalDate(dateStr, 'Date') || Validation.todayIST();
    var upcomingEnd = Validation.addDaysIST(date, 7);

    var patients = Database.readSheetObjects(CONFIG.SHEETS.PATIENTS);
    var appointments = Database.readSheetObjects(CONFIG.SHEETS.APPOINTMENTS);
    var attendance = Database.readSheetObjects(CONFIG.SHEETS.ATTENDANCE);
    var charges = Database.readSheetObjects(CONFIG.SHEETS.CHARGES);
    var payments = Database.readSheetObjects(CONFIG.SHEETS.PAYMENTS);
    var packages = Database.readSheetObjects(CONFIG.SHEETS.PACKAGES);
    var ptDashMap = {}, chDashMap = {}, pkgsByPt = {};
    for (var pd = 0; pd < patients.length; pd++) ptDashMap[patients[pd].Patient_ID] = patients[pd];
    for (var cd = 0; cd < charges.length; cd++) chDashMap[charges[cd].Charge_ID] = charges[cd];
    for (var pk = 0; pk < packages.length; pk++) {
      var pkRow = packages[pk];
      if (!pkgsByPt[pkRow.Patient_ID]) pkgsByPt[pkRow.Patient_ID] = [];
      pkgsByPt[pkRow.Patient_ID].push(pkRow);
    }

    var totalRegistered = patients.length;
    var activePatients = 0;
    for (var p = 0; p < patients.length; p++) {
      if (patients[p].Patient_Status === 'Active') activePatients++;
    }

    var board = AttendanceService.getDailyAttendanceBoard(date);

    // Selected date, Selected month & All-time collections (Payment + Advance Deposit ONLY; unpaid Postpaid excluded until paid)
    var monthKey = Validation.monthKeyFromDate(date);
    var directCollectedPaise = 0;
    var advanceCollectedPaise = 0;
    var refundsPaise = 0;
    var modePaise = {};

    var monthCollectedPaise = 0;
    var monthDirectPaise = 0;
    var monthAdvancePaise = 0;
    var monthRefundsPaise = 0;
    var monthModePaise = {};

    var allTimeCollectedPaise = 0;
    var allTimeDirectPaise = 0;
    var allTimeAdvancePaise = 0;
    var allTimeRefundsPaise = 0;
    var allTimeModePaise = {};

    for (var t = 0; t < payments.length; t++) {
      var tx = payments[t];
      if (tx.Correction_Status === 'Voided') continue;
      if (!ptDashMap[tx.Patient_ID]) continue;
      if (tx.Related_Charge_ID && chDashMap[tx.Related_Charge_ID]) {
        var rCh = chDashMap[tx.Related_Charge_ID];
        if (rCh.Charge_Status === 'Cancelled' && Validation.toPaise(rCh.Amount_Paid) === 0) continue;
      }
      var amtP = Validation.toPaise(tx.Amount);
      var txDate = String(tx.Transaction_Date || '');
      var txMon = txDate.slice(0, 7);
      var mName = tx.Payment_Mode || 'Cash';

      if (tx.Transaction_Type === 'Payment' || tx.Transaction_Type === 'Advance Deposit') {
        var isDirect = tx.Transaction_Type === 'Payment';
        allTimeCollectedPaise += amtP;
        if (isDirect) allTimeDirectPaise += amtP; else allTimeAdvancePaise += amtP;
        allTimeModePaise[mName] = (allTimeModePaise[mName] || 0) + amtP;

        if (txMon === monthKey) {
          monthCollectedPaise += amtP;
          if (isDirect) monthDirectPaise += amtP; else monthAdvancePaise += amtP;
          monthModePaise[mName] = (monthModePaise[mName] || 0) + amtP;
        }
        if (txDate === date) {
          if (isDirect) directCollectedPaise += amtP; else advanceCollectedPaise += amtP;
          modePaise[mName] = (modePaise[mName] || 0) + amtP;
        }
      } else if (tx.Transaction_Type === 'Refund') {
        allTimeRefundsPaise += amtP;
        if (txMon === monthKey) monthRefundsPaise += amtP;
        if (txDate === date) refundsPaise += amtP;
      }
    }

    // Count unpaid/postpaid Package per-day share for Present patients on `date` (never Absent)
    var packageTodayDuePaise = 0;
    for (var pdIdx = 0; pdIdx < board.rows.length; pdIdx++) {
      var bRow = board.rows[pdIdx];
      if (!bRow || bRow.Attendance_Status !== 'Present' || bRow.Today_Charge) continue;
      var pPkg = (pkgsByPt[bRow.Patient_ID] || []).filter(function (pk) {
        if (!pk || pk.Package_Status === 'Cancelled') return false;
        if (Number(pk.Total_Sessions || 0) <= 0 || Validation.toPaise(pk.Package_Amount || 0) <= 0) return false;
        if (pk.Start_Date && pk.Start_Date > date) return false;
        if (pk.Package_Status === 'Active') return true;
        return pk.Package_Status === 'Completed' && (!pk.End_Date || pk.End_Date >= date);
      }).sort(function (a, b) {
        if ((a.Package_Status === 'Active') !== (b.Package_Status === 'Active')) return a.Package_Status === 'Active' ? -1 : 1;
        return String(b.Package_ID) > String(a.Package_ID) ? 1 : -1;
      })[0] || null;
      if (!pPkg) continue;
      var pPkgInfo = PackagesService.getPackageBillingInfo(pPkg, charges.filter(function (ch) { return ch.Patient_ID === bRow.Patient_ID; }));
      var pPkgBalP = pPkgInfo ? Validation.toPaise(pPkgInfo.balanceDue || 0) : Validation.toPaise(pPkg.Balance_Amount || 0);
      if (pPkgBalP > 0) {
        var perDayDueP = Math.min(pPkgBalP, Math.round(Validation.toPaise(pPkg.Package_Amount || 0) / Number(pPkg.Total_Sessions || 1)));
        packageTodayDuePaise += perDayDueP;
      }
    }

    var totalOutstandingDuesPaise = 0;
    var todayNewDuesPaise = 0;
    var monthBilledBudgetPaise = 0;
    var monthUnpaidPendingPaise = 0;
    var allTimeBilledBudgetPaise = 0;
    var chargeByAttPaise = {};
    var monthlyChargeByPtPaise = {};
    for (var c = 0; c < charges.length; c++) {
      if (charges[c].Charge_Status === 'Cancelled') continue;
      var cNetP = Validation.toPaise(charges[c].Net_Amount);
      var cAcc = PackagesService.getChargeAccruedBreakdown(charges[c], pkgsByPt[charges[c].Patient_ID] || []);
      var cRemP = cAcc.effectiveDuePaise;
      totalOutstandingDuesPaise += cRemP;
      allTimeBilledBudgetPaise += cNetP;
      if (charges[c].Related_Attendance_ID) {
        chargeByAttPaise[charges[c].Related_Attendance_ID] = (chargeByAttPaise[charges[c].Related_Attendance_ID] || 0) + cNetP;
      }
      if (charges[c].Charge_Type === 'Monthly' && String(charges[c].Billing_Period || '') === monthKey) {
        monthlyChargeByPtPaise[charges[c].Patient_ID] = cNetP;
      }
      if (String(charges[c].Charge_Date || '') === date && charges[c].Charge_Type !== 'Package') {
        todayNewDuesPaise += cRemP;
      }
      if (String(charges[c].Charge_Date || '').slice(0, 7) === monthKey) {
        monthBilledBudgetPaise += cNetP;
        monthUnpaidPendingPaise += cRemP;
      }
    }
    todayNewDuesPaise += packageTodayDuePaise;

    // Total value earned/generated by ALL Present patients on `date` (Paid + Due + Package per-day rate)
    var todayPresentTotalValuePaise = 0;
    for (var atIdx = 0; atIdx < attendance.length; atIdx++) {
      var attRow = attendance[atIdx];
      if (!attRow || attRow.Visit_Date !== date || attRow.Attendance_Status !== 'Present') continue;
      if (chargeByAttPaise[attRow.Attendance_ID] > 0) {
        todayPresentTotalValuePaise += chargeByAttPaise[attRow.Attendance_ID];
        continue;
      }
      var ptPkgs = (pkgsByPt[attRow.Patient_ID] || []).filter(function (pk) {
        if (!pk || pk.Package_Status === 'Cancelled') return false;
        if (Number(pk.Total_Sessions || 0) <= 0 || Validation.toPaise(pk.Package_Amount || 0) <= 0) return false;
        if (pk.Start_Date && pk.Start_Date > date) return false;
        if (pk.Package_Status === 'Active') return true;
        return pk.Package_Status === 'Completed' && (!pk.End_Date || pk.End_Date >= date);
      }).sort(function (a, b) {
        if ((a.Package_Status === 'Active') !== (b.Package_Status === 'Active')) return a.Package_Status === 'Active' ? -1 : 1;
        return String(b.Package_ID) > String(a.Package_ID) ? 1 : -1;
      });
      if (ptPkgs.length > 0) {
        todayPresentTotalValuePaise += Math.round(Validation.toPaise(ptPkgs[0].Package_Amount || 0) / Number(ptPkgs[0].Total_Sessions || 1));
        continue;
      }
      var ptInfo = ptDashMap[attRow.Patient_ID];
      if (ptInfo && ptInfo.Fee_Type === 'Monthly') {
        var mRateP = monthlyChargeByPtPaise[attRow.Patient_ID] || Validation.toPaise(ptInfo.Agreed_Fee || 0);
        if (mRateP > 0) todayPresentTotalValuePaise += Math.round(mRateP / 30);
      }
    }

    // Upcoming & overdue follow-ups relative to `date`
    var upcomingFollowups = 0;
    var overdueFollowups = 0;
    for (var a = 0; a < appointments.length; a++) {
      var ap = appointments[a];
      if (ap.Appointment_Status !== 'Scheduled') continue;
      if (ap.Appointment_Date > date && ap.Appointment_Date <= upcomingEnd) {
        upcomingFollowups++;
      } else if (ap.Appointment_Date < date) {
        overdueFollowups++;
      }
    }

    function fillModeMap(src) {
      var m = initPaymentModesMap();
      for (var mk in src) {
        if (src.hasOwnProperty(mk)) m[mk] = Validation.fromPaise(src[mk]);
      }
      return m;
    }

    var allocationsDash = Database.readSheetObjects(CONFIG.SHEETS.ALLOCATIONS);
    var todayDueRecovery = PaymentsService.summarizeDueRecoveriesForDate(date, payments, allocationsDash, charges, ptDashMap);

    return {
      date: date,
      monthKey: monthKey,
      totalRegisteredPatients: totalRegistered,
      activePatients: activePatients,
      newPatientsToday: board.summary.newPatientsPresent,
      existingPatientsToday: board.summary.existingPatientsPresent,
      totalScheduledToday: board.summary.totalScheduled,
      presentToday: board.summary.present,
      uniquePatientsPresentToday: board.summary.uniquePatientsPresent || board.summary.present,
      extraSameDayToday: board.summary.extraSameDayCount || 0,
      absentToday: board.summary.absent,
      pendingAttendance: board.summary.pending,
      walkInsToday: board.summary.walkIns,
      todayPaymentCollection: Validation.fromPaise(Math.max(0, directCollectedPaise + advanceCollectedPaise - refundsPaise)),
      todayPresentTotalValue: Validation.fromPaise(todayPresentTotalValuePaise),
      todayDirectPayments: Validation.fromPaise(directCollectedPaise),
      todayAdvanceDeposits: Validation.fromPaise(advanceCollectedPaise),
      todayRefunds: Validation.fromPaise(refundsPaise),
      todayDueRecoveryTotal: todayDueRecovery.todayDueRecoveryTotal,
      todayDueRecoveryCount: todayDueRecovery.todayDueRecoveryCount,
      todayDueRecoveryList: todayDueRecovery.todayDueRecoveryList,
      monthCollection: Validation.fromPaise(Math.max(0, monthCollectedPaise - monthRefundsPaise)),
      monthDirectPayments: Validation.fromPaise(monthDirectPaise),
      monthAdvanceDeposits: Validation.fromPaise(monthAdvancePaise),
      monthRefunds: Validation.fromPaise(monthRefundsPaise),
      monthNetCollection: Validation.fromPaise(monthCollectedPaise - monthRefundsPaise),
      monthBilledBudget: Validation.fromPaise(monthBilledBudgetPaise),
      monthUnpaidPending: Validation.fromPaise(monthUnpaidPendingPaise),
      allTimeCollection: Validation.fromPaise(Math.max(0, allTimeCollectedPaise - allTimeRefundsPaise)),
      allTimeDirectPayments: Validation.fromPaise(allTimeDirectPaise),
      allTimeAdvanceDeposits: Validation.fromPaise(allTimeAdvancePaise),
      allTimeRefunds: Validation.fromPaise(allTimeRefundsPaise),
      allTimeNetCollection: Validation.fromPaise(allTimeCollectedPaise - allTimeRefundsPaise),
      allTimeBilledBudget: Validation.fromPaise(allTimeBilledBudgetPaise),
      todayNewDues: Validation.fromPaise(todayNewDuesPaise),
      outstandingPatientDues: Validation.fromPaise(totalOutstandingDuesPaise),
      upcomingFollowups: upcomingFollowups,
      overdueFollowups: overdueFollowups,
      paymentModesBreakdown: fillModeMap(modePaise),
      monthModesBreakdown: fillModeMap(monthModePaise),
      allTimeModesBreakdown: fillModeMap(allTimeModePaise),
      duplicatePresentAlerts: board.duplicatePresentAlerts || [],
      duplicateActivePackageAlerts: PackagesService.findDuplicateActivePackageAlerts(packages, charges, patients),
      todayScheduleRows: board.rows.slice(0, 30)
    };
  }

  function getDailyReport(dateStr) {
    Security.requirePermission('reports.read');
    var date = Validation.assertValidDate(dateStr || Validation.todayIST(), 'Report Date');
    var board = AttendanceService.getDailyAttendanceBoard(date);
    var charges = Database.readSheetObjects(CONFIG.SHEETS.CHARGES);
    var payments = Database.readSheetObjects(CONFIG.SHEETS.PAYMENTS);
    var packagesDaily = Database.readSheetObjects(CONFIG.SHEETS.PACKAGES);
    var pkgsByPtDaily = {};
    for (var pkD = 0; pkD < packagesDaily.length; pkD++) {
      var pkDRow = packagesDaily[pkD];
      if (!pkgsByPtDaily[pkDRow.Patient_ID]) pkgsByPtDaily[pkDRow.Patient_ID] = [];
      pkgsByPtDaily[pkDRow.Patient_ID].push(pkDRow);
    }
    var patientsMap = PatientsService.getAllPatientsMap();

    var chargesGeneratedPaise = 0;
    var newDuesPaise = 0;
    var totalClinicDuesPaise = 0;
    var dayCharges = [];
    var duesDetailsList = [];
    var chargeByAttDailyP = {}, monthlyChargeDailyP = {};
    for (var c = 0; c < charges.length; c++) {
      var ch = charges[c];
      if (ch.Charge_Status === 'Cancelled') continue;
      var dNetP = Validation.toPaise(ch.Net_Amount);
      var dAcc = PackagesService.getChargeAccruedBreakdown(ch, pkgsByPtDaily[ch.Patient_ID] || []);
      totalClinicDuesPaise += dAcc.effectiveDuePaise;
      if (ch.Related_Attendance_ID) {
        chargeByAttDailyP[ch.Related_Attendance_ID] = (chargeByAttDailyP[ch.Related_Attendance_ID] || 0) + dNetP;
      }
      if (ch.Charge_Type === 'Monthly' && String(ch.Billing_Period || '') === Validation.monthKeyFromDate(date)) {
        monthlyChargeDailyP[ch.Patient_ID] = dNetP;
      }
      if (ch.Charge_Date !== date) continue;
      chargesGeneratedPaise += dNetP;
      dayCharges.push(ch);
      if (ch.Charge_Type !== 'Package' && dAcc.effectiveDuePaise > 0) {
        newDuesPaise += dAcc.effectiveDuePaise;
        var ptD = patientsMap[ch.Patient_ID] || {};
        duesDetailsList.push({
          Charge_ID: ch.Charge_ID,
          Patient_ID: ch.Patient_ID,
          Patient_Name: ptD.Patient_Name || ch.Patient_ID,
          Phone_Number: ptD.Phone_Number || '',
          Charge_Date: ch.Charge_Date,
          Description: ch.Description || ch.Charge_Type || 'Session Fee',
          Net_Amount: Validation.roundMoney(ch.Net_Amount),
          Amount_Paid: Validation.roundMoney(ch.Amount_Paid),
          Remaining_Due: Validation.fromPaise(dAcc.effectiveDuePaise),
          Is_Package_Per_Day: false,
          Charge_Status: ch.Charge_Status
        });
      }
    }
    var todayPresentValDailyP = 0;
    for (var bpIdx = 0; bpIdx < board.rows.length; bpIdx++) {
      var bDr = board.rows[bpIdx];
      if (!bDr || bDr.Attendance_Status !== 'Present') continue;
      if (bDr.Attendance_ID && chargeByAttDailyP[bDr.Attendance_ID] > 0) {
        todayPresentValDailyP += chargeByAttDailyP[bDr.Attendance_ID];
        continue;
      }
      var drPkg = (pkgsByPtDaily[bDr.Patient_ID] || []).filter(function (pk) {
        if (!pk || pk.Package_Status === 'Cancelled') return false;
        if (Number(pk.Total_Sessions || 0) <= 0 || Validation.toPaise(pk.Package_Amount || 0) <= 0) return false;
        if (pk.Start_Date && pk.Start_Date > date) return false;
        if (pk.Package_Status === 'Active') return true;
        return pk.Package_Status === 'Completed' && (!pk.End_Date || pk.End_Date >= date);
      }).sort(function (a, b) {
        if ((a.Package_Status === 'Active') !== (b.Package_Status === 'Active')) return a.Package_Status === 'Active' ? -1 : 1;
        return String(b.Package_ID) > String(a.Package_ID) ? 1 : -1;
      })[0] || null;
      if (drPkg) {
        var pkgDayRateP = Math.round(Validation.toPaise(drPkg.Package_Amount || 0) / Number(drPkg.Total_Sessions || 1));
        todayPresentValDailyP += pkgDayRateP;
        var drPkgInfo = PackagesService.getPackageBillingInfo(drPkg, charges.filter(function (xc) { return xc.Patient_ID === bDr.Patient_ID; }));
        var drPkgBalP = drPkgInfo ? Validation.toPaise(drPkgInfo.balanceDue || 0) : Validation.toPaise(drPkg.Balance_Amount || 0);
        if (drPkgBalP > 0) {
          var pkgDayDueP = Math.min(drPkgBalP, pkgDayRateP);
          newDuesPaise += pkgDayDueP;
          var ptPk = patientsMap[bDr.Patient_ID] || {};
          duesDetailsList.push({
            Charge_ID: (drPkgInfo && drPkgInfo.linkedChargeId) || drPkg.Package_ID,
            Patient_ID: bDr.Patient_ID,
            Patient_Name: ptPk.Patient_Name || bDr.Patient_Name || bDr.Patient_ID,
            Phone_Number: ptPk.Phone_Number || bDr.Phone_Number || '',
            Charge_Date: date,
            Description: 'Package (' + (drPkg.Package_Name || (drPkg.Total_Sessions + ' Days')) + ' • Per-Day)',
            Net_Amount: Validation.roundMoney(drPkg.Package_Amount),
            Amount_Paid: Validation.roundMoney(drPkgInfo ? drPkgInfo.amountPaid : (drPkg.Amount_Paid || 0)),
            Remaining_Due: Validation.fromPaise(pkgDayDueP),
            Is_Package_Per_Day: true,
            Charge_Status: 'Package'
          });
        }
        continue;
      }
      var drPt = patientsMap[bDr.Patient_ID];
      if (drPt && drPt.Fee_Type === 'Monthly') {
        var drMonP = monthlyChargeDailyP[bDr.Patient_ID] || Validation.toPaise(drPt.Agreed_Fee || 0);
        if (drMonP > 0) todayPresentValDailyP += Math.round(drMonP / 30);
      }
    }

    var tomorrowStr = Validation.addDaysIST(date, 1);
    var appointments = Database.readSheetObjects(CONFIG.SHEETS.APPOINTMENTS);
    var allocationsDaily = Database.readSheetObjects(CONFIG.SHEETS.ALLOCATIONS);
    var chMapDaily = {};
    for (var cdI = 0; cdI < charges.length; cdI++) {
      chMapDaily[charges[cdI].Charge_ID] = charges[cdI];
    }
    var allocsByTxDaily = {};
    for (var adI = 0; adI < allocationsDaily.length; adI++) {
      var adRow = allocationsDaily[adI];
      if (!adRow || !adRow.Transaction_ID || Validation.toPaise(adRow.Amount) <= 0) continue;
      if (!allocsByTxDaily[adRow.Transaction_ID]) allocsByTxDaily[adRow.Transaction_ID] = [];
      allocsByTxDaily[adRow.Transaction_ID].push(adRow);
    }
    var dailyDueRecovery = PaymentsService.summarizeDueRecoveriesForDate(date, payments, allocationsDaily, charges, patientsMap);
    var tomorrowFollowupsCount = 0;
    for (var ap = 0; ap < appointments.length; ap++) {
      if (appointments[ap].Appointment_Date === tomorrowStr && appointments[ap].Appointment_Status === 'Scheduled') {
        tomorrowFollowupsCount++;
      }
    }
    var activePatientsCount = 0;
    for (var pKey in patientsMap) {
      if (patientsMap.hasOwnProperty(pKey) && patientsMap[pKey].Patient_Status === 'Active') {
        activePatientsCount++;
      }
    }

    var directCollectedPaise = 0;
    var advanceDepositsPaise = 0;
    var refundsPaise = 0;
    var modePaise = {};
    var dayTransactions = [];

    for (var p = 0; p < payments.length; p++) {
      var tx = payments[p];
      if (tx.Correction_Status === 'Voided' || tx.Transaction_Date !== date) continue;
      var amtP = Validation.toPaise(tx.Amount);
      var pt = patientsMap[tx.Patient_ID] || {};
      if (tx.Transaction_Type === 'Payment') {
        directCollectedPaise += amtP;
        modePaise[tx.Payment_Mode] = (modePaise[tx.Payment_Mode] || 0) + amtP;
      } else if (tx.Transaction_Type === 'Advance Deposit') {
        advanceDepositsPaise += amtP;
        modePaise[tx.Payment_Mode] = (modePaise[tx.Payment_Mode] || 0) + amtP;
      } else if (tx.Transaction_Type === 'Refund') {
        refundsPaise += amtP;
      }
      var txTime = String(tx.Created_At || '').split(' ')[1] || '';
      var drTx = PaymentsService.classifyDueRecoveryTx(tx, allocsByTxDaily, chMapDaily);
      dayTransactions.push({
        Transaction_ID: tx.Transaction_ID,
        Patient_ID: tx.Patient_ID,
        Patient_Name: pt.Patient_Name || tx.Patient_ID,
        Phone_Number: pt.Phone_Number || '',
        Transaction_Date: tx.Transaction_Date || date,
        Transaction_Time: txTime,
        Created_At: tx.Created_At || '',
        Transaction_Type: tx.Transaction_Type,
        Amount: Validation.roundMoney(tx.Amount),
        Payment_Mode: tx.Payment_Mode,
        Notes: tx.Notes || '',
        Is_Due_Recovery: drTx.isDueRecovery,
        Due_Recovery_Amount: drTx.dueRecoveryAmount,
        Settled_Due_Dates: drTx.settledDueDates,
        Settled_Due_Label: drTx.settledDueLabel
      });
    }

    var modeBreakdown = initPaymentModesMap();
    for (var m in modePaise) {
      if (modePaise.hasOwnProperty(m)) {
        modeBreakdown[m] = Validation.fromPaise(modePaise[m]);
      }
    }

    var presentPatients = board.rows.filter(function (r) { return r.Attendance_Status === 'Present'; });
    var absentPatients = board.rows.filter(function (r) { return r.Attendance_Status === 'Absent'; });
    var pendingPatients = board.rows.filter(function (r) { return r.Attendance_Status === 'Pending'; });

    return {
      date: date,
      counts: {
        totalScheduled: board.summary.totalScheduled,
        present: board.summary.present,
        uniquePatientsPresent: board.summary.uniquePatientsPresent || board.summary.present,
        extraSameDayVisits: board.summary.extraSameDayCount || 0,
        absent: board.summary.absent,
        pending: board.summary.pending,
        walkIns: board.summary.walkIns,
        newPatients: board.summary.newPatientsPresent,
        existingPatients: board.summary.existingPatientsPresent,
        tomorrowFollowups: tomorrowFollowupsCount,
        activePatients: activePatientsCount
      },
      financials: {
        totalCollected: Validation.fromPaise(directCollectedPaise + advanceDepositsPaise),
        todayPresentTotalValue: Validation.fromPaise(todayPresentValDailyP),
        directPaymentsCollected: Validation.fromPaise(directCollectedPaise),
        advanceDepositsCollected: Validation.fromPaise(advanceDepositsPaise),
        refundsIssued: Validation.fromPaise(refundsPaise),
        todayDueRecoveryTotal: dailyDueRecovery.todayDueRecoveryTotal,
        todayDueRecoveryCount: dailyDueRecovery.todayDueRecoveryCount,
        totalChargesGenerated: Validation.fromPaise(chargesGeneratedPaise),
        newDues: Validation.fromPaise(newDuesPaise),
        totalClinicOutstandingDues: Validation.fromPaise(totalClinicDuesPaise),
        avgPerVisit: board.summary.present > 0 ? Validation.roundMoney(Validation.fromPaise(directCollectedPaise + advanceDepositsPaise) / board.summary.present) : 0,
        paymentModesBreakdown: modeBreakdown
      },
      presentPatients: presentPatients,
      absentPatients: absentPatients,
      pendingPatients: pendingPatients,
      duplicatePresentAlerts: board.duplicatePresentAlerts || [],
      transactions: dayTransactions,
      dueRecoveries: {
        total: dailyDueRecovery.todayDueRecoveryTotal,
        count: dailyDueRecovery.todayDueRecoveryCount,
        list: dailyDueRecovery.todayDueRecoveryList
      },
      charges: dayCharges,
      duesCharges: duesDetailsList
    };
  }

  function resolveDateRange_(params) {
    var p = params || {};
    if (p.startDate && p.endDate) {
      var start = Validation.assertValidDate(p.startDate, 'Start date');
      var end = Validation.assertValidDate(p.endDate, 'End date');
      if (end < start) throw new Error('End date cannot be earlier than start date.');
      return { startDate: start, endDate: end, label: start + ' to ' + end };
    }
    var ym = Validation.cleanText(p.yearMonth || Validation.monthKeyFromDate(Validation.todayIST()), 7);
    if (!/^\d{4}-\d{2}$/.test(ym)) {
      throw new Error('Month must be in YYYY-MM format.');
    }
    var parts = ym.split('-').map(Number);
    var lastDayDate = new Date(Date.UTC(parts[0], parts[1], 0, 12, 0, 0));
    var lastDay = String(lastDayDate.getUTCDate()).padStart(2, '0');
    return {
      startDate: ym + '-01',
      endDate: ym + '-' + lastDay,
      yearMonth: ym,
      label: ym
    };
  }

  function getMonthlyReport(params) {
    Security.requirePermission('reports.read');
    var range = resolveDateRange_(params);

    var patients = Database.readSheetObjects(CONFIG.SHEETS.PATIENTS);
    var attendance = Database.readSheetObjects(CONFIG.SHEETS.ATTENDANCE);
    var charges = Database.readSheetObjects(CONFIG.SHEETS.CHARGES);
    var payments = Database.readSheetObjects(CONFIG.SHEETS.PAYMENTS);
    var allocations = Database.readSheetObjects(CONFIG.SHEETS.ALLOCATIONS);
    var packagesMon = Database.readSheetObjects(CONFIG.SHEETS.PACKAGES);
    var pkgsByPtMon = {};
    for (var pkM = 0; pkM < packagesMon.length; pkM++) {
      var pkMRow = packagesMon[pkM];
      if (!pkgsByPtMon[pkMRow.Patient_ID]) pkgsByPtMon[pkMRow.Patient_ID] = [];
      pkgsByPtMon[pkMRow.Patient_ID].push(pkMRow);
    }

    var ptMap = {};
    var completedTreatmentPatients = [];
    var activePatientsList = [];
    for (var i = 0; i < patients.length; i++) {
      var pt = patients[i];
      ptMap[pt.Patient_ID] = pt;
      if (pt.Patient_Status === 'Completed') {
        completedTreatmentPatients.push({
          Patient_ID: pt.Patient_ID,
          Patient_Name: pt.Patient_Name,
          Phone_Number: pt.Phone_Number,
          Primary_Reason: pt.Primary_Reason,
          First_Visit_Date: pt.First_Visit_Date
        });
      } else if (pt.Patient_Status === 'Active') {
        activePatientsList.push({
          Patient_ID: pt.Patient_ID,
          Patient_Name: pt.Patient_Name,
          Phone_Number: pt.Phone_Number,
          Primary_Reason: pt.Primary_Reason,
          Next_Followup_Date: pt.Next_Followup_Date
        });
      }
    }

    var totalPresent = 0;
    var totalAbsent = 0;
    var uniquePresentPatients = {};
    var newPatientsInPeriod = {};
    var existingPatientsInPeriod = {};
    var attendanceLog = [];

    var chargesMonMap = {}, chargeByAttMon = {}, payByChargeMon = {};
    for (var cmM = 0; cmM < charges.length; cmM++) {
      chargesMonMap[charges[cmM].Charge_ID] = charges[cmM];
      if (charges[cmM].Related_Attendance_ID && charges[cmM].Charge_Status !== 'Cancelled') {
        chargeByAttMon[charges[cmM].Related_Attendance_ID] = charges[cmM];
      }
    }
    for (var pcM = 0; pcM < payments.length; pcM++) {
      var pRowM = payments[pcM];
      if (pRowM.Correction_Status !== 'Voided' && pRowM.Related_Charge_ID && pRowM.Transaction_Type === 'Payment') {
        payByChargeMon[pRowM.Related_Charge_ID] = pRowM;
      }
    }

    for (var a = 0; a < attendance.length; a++) {
      var att = attendance[a];
      if (att.Visit_Date < range.startDate || att.Visit_Date > range.endDate) continue;
      var ptObj = ptMap[att.Patient_ID] || {};
      var mAttCh = chargeByAttMon[att.Attendance_ID] || null;
      var mPayBadge = 'Clear';
      if (att.Attendance_Status === 'Absent') mPayBadge = 'Absent (No fee)';
      else if (att.Attendance_Status === 'Pending') mPayBadge = 'Pending';
      else if (mAttCh) {
        var mPayObj = payByChargeMon[mAttCh.Charge_ID];
        mPayBadge = mAttCh.Charge_Status + (mPayObj && mPayObj.Payment_Mode ? ' (' + mPayObj.Payment_Mode + ')' : '');
      }
      attendanceLog.push({
        Attendance_ID: att.Attendance_ID,
        Patient_ID: att.Patient_ID,
        Patient_Name: ptObj.Patient_Name || att.Patient_ID,
        Phone_Number: ptObj.Phone_Number || '',
        Visit_Date: att.Visit_Date,
        Arrival_Time: att.Arrival_Time || (String(att.Created_At || '').split(' ')[1] || ''),
        Attendance_Status: att.Attendance_Status,
        Visit_Type: att.Visit_Type || (ptObj.First_Visit_Date && att.Visit_Date > ptObj.First_Visit_Date ? 'Existing' : 'New'),
        Session_Number: att.Session_Number || '',
        Payment_Badge: mPayBadge,
        Session_Notes: att.Session_Notes || ''
      });
      if (att.Attendance_Status === 'Present') {
        totalPresent++;
        uniquePresentPatients[att.Patient_ID] = true;
        if (att.Visit_Type === 'New' || (ptObj && ptObj.First_Visit_Date >= range.startDate && ptObj.First_Visit_Date <= range.endDate)) {
          newPatientsInPeriod[att.Patient_ID] = true;
        } else {
          existingPatientsInPeriod[att.Patient_ID] = true;
        }
      } else if (att.Attendance_Status === 'Absent') {
        totalAbsent++;
      }
    }
    attendanceLog.sort(function (x, y) {
      if (x.Visit_Date !== y.Visit_Date) return x.Visit_Date < y.Visit_Date ? -1 : 1;
      return (x.Arrival_Time || '') < (y.Arrival_Time || '') ? -1 : 1;
    });

    // Ensure no patient is counted in both new and existing
    for (var nid in newPatientsInPeriod) {
      if (newPatientsInPeriod.hasOwnProperty(nid)) {
        delete existingPatientsInPeriod[nid];
      }
    }

    // Financial calculations separated cleanly:
    // 1. Money collected (cash/UPI/etc. inflows)
    // 2. Charges generated (earned billable fees)
    // 3. Outstanding receivables
    // 4. Advance deposits (separate liability until used)
    // 5. Refunds
    var directPaymentsPaise = 0;
    var advanceDepositsPaise = 0;
    var refundsPaise = 0;
    var modePaise = {};
    var modeCounts = {};
    var periodTransactions = [];

    for (var p = 0; p < payments.length; p++) {
      var tx = payments[p];
      if (tx.Correction_Status === 'Voided') continue;
      if (!ptMap[tx.Patient_ID]) continue;
      if (tx.Related_Charge_ID && chargesMonMap[tx.Related_Charge_ID]) {
        var rCm = chargesMonMap[tx.Related_Charge_ID];
        if (rCm.Charge_Status === 'Cancelled' && Validation.toPaise(rCm.Amount_Paid) === 0) continue;
      }
      if (tx.Transaction_Date < range.startDate || tx.Transaction_Date > range.endDate) continue;
      var amtP = Validation.toPaise(tx.Amount);
      var ptPay = ptMap[tx.Patient_ID] || {};
      var txMode = tx.Payment_Mode || 'Other';
      if (tx.Transaction_Type === 'Payment') {
        directPaymentsPaise += amtP;
        modePaise[txMode] = (modePaise[txMode] || 0) + amtP;
        modeCounts[txMode] = (modeCounts[txMode] || 0) + 1;
      } else if (tx.Transaction_Type === 'Advance Deposit') {
        advanceDepositsPaise += amtP;
        modePaise[txMode] = (modePaise[txMode] || 0) + amtP;
        modeCounts[txMode] = (modeCounts[txMode] || 0) + 1;
      } else if (tx.Transaction_Type === 'Refund') {
        refundsPaise += amtP;
      }
      periodTransactions.push({
        Transaction_ID: tx.Transaction_ID,
        Patient_ID: tx.Patient_ID,
        Patient_Name: ptPay.Patient_Name || tx.Patient_ID,
        Phone_Number: ptPay.Phone_Number || '',
        Transaction_Date: tx.Transaction_Date,
        Transaction_Time: String(tx.Created_At || '').split(' ')[1] || '',
        Created_At: tx.Created_At || '',
        Transaction_Type: tx.Transaction_Type,
        Payment_Mode: txMode,
        Amount: Validation.roundMoney(tx.Amount),
        Notes: tx.Notes || ''
      });
    }
    periodTransactions.sort(function (x, y) {
      if (x.Transaction_Date !== y.Transaction_Date) return x.Transaction_Date < y.Transaction_Date ? -1 : 1;
      return (x.Transaction_Time || '') < (y.Transaction_Time || '') ? -1 : 1;
    });

    var chargesGeneratedPaise = 0;
    var periodReceivablesPaise = 0;
    var totalClinicOutstandingPaise = 0;
    var periodDuesCharges = [];

    for (var c = 0; c < charges.length; c++) {
      var ch = charges[c];
      if (ch.Charge_Status === 'Cancelled') continue;
      var mAcc = PackagesService.getChargeAccruedBreakdown(ch, pkgsByPtMon[ch.Patient_ID] || []);
      totalClinicOutstandingPaise += mAcc.effectiveDuePaise;
      if (ch.Charge_Date >= range.startDate && ch.Charge_Date <= range.endDate) {
        chargesGeneratedPaise += Validation.toPaise(ch.Net_Amount);
        periodReceivablesPaise += mAcc.effectiveDuePaise;
        if (mAcc.effectiveDuePaise > 0) {
          var ptCh = ptMap[ch.Patient_ID] || {};
          periodDuesCharges.push({
            Charge_ID: ch.Charge_ID,
            Patient_ID: ch.Patient_ID,
            Patient_Name: ptCh.Patient_Name || ch.Patient_ID,
            Phone_Number: ptCh.Phone_Number || '',
            Charge_Date: ch.Charge_Date,
            Description: ch.Description || ch.Charge_Type,
            Net_Amount: Validation.roundMoney(ch.Net_Amount),
            Amount_Paid: Validation.roundMoney(ch.Amount_Paid),
            Remaining_Due: Validation.fromPaise(mAcc.effectiveDuePaise),
            Charge_Status: ch.Charge_Status,
            Charge_Type: ch.Charge_Type
          });
        }
      }
    }

    var advanceUtilizedPaise = 0;
    for (var al = 0; al < allocations.length; al++) {
      var alloc = allocations[al];
      var allocDate = String(alloc.Created_At || '').substring(0, 10);
      if (alloc.Source_Type === 'Advance Credit' && allocDate >= range.startDate && allocDate <= range.endDate) {
        advanceUtilizedPaise += Validation.toPaise(alloc.Amount);
      }
    }

    var modeBreakdown = initPaymentModesMap();
    for (var mk in modePaise) {
      if (modePaise.hasOwnProperty(mk)) {
        modeBreakdown[mk] = Validation.fromPaise(modePaise[mk]);
      }
    }

    var dailyMapMon = {};
    function ensureDayRow_(dStr) {
      if (!dailyMapMon[dStr]) {
        dailyMapMon[dStr] = { date: dStr, presentCount: 0, absentCount: 0, cashP: 0, upiP: 0, otherP: 0, refP: 0, paidP: 0, dueP: 0 };
      }
      return dailyMapMon[dStr];
    }
    for (var dlA = 0; dlA < attendanceLog.length; dlA++) {
      var dRec = ensureDayRow_(attendanceLog[dlA].Visit_Date);
      if (attendanceLog[dlA].Attendance_Status === 'Present') dRec.presentCount++;
      else if (attendanceLog[dlA].Attendance_Status === 'Absent') dRec.absentCount++;
    }
    for (var dlT = 0; dlT < periodTransactions.length; dlT++) {
      var txD = ensureDayRow_(periodTransactions[dlT].Transaction_Date);
      var amtDp = Validation.toPaise(periodTransactions[dlT].Amount);
      if (periodTransactions[dlT].Transaction_Type === 'Refund') {
        txD.refP += amtDp;
      } else if (periodTransactions[dlT].Transaction_Type === 'Payment' || periodTransactions[dlT].Transaction_Type === 'Advance Deposit') {
        txD.paidP += amtDp;
        if (periodTransactions[dlT].Payment_Mode === 'Cash') txD.cashP += amtDp;
        else if (periodTransactions[dlT].Payment_Mode === 'UPI') txD.upiP += amtDp;
        else txD.otherP += amtDp;
      }
    }
    for (var dlC = 0; dlC < periodDuesCharges.length; dlC++) {
      if (periodDuesCharges[dlC].Charge_Type !== 'Package') {
        ensureDayRow_(periodDuesCharges[dlC].Charge_Date).dueP += Validation.toPaise(periodDuesCharges[dlC].Remaining_Due);
      }
    }
    // Add unpaid/postpaid Package per-day due strictly on days the patient was Present (never Absent)
    for (var dlPk = 0; dlPk < attendance.length; dlPk++) {
      var attMonRow = attendance[dlPk];
      if (!attMonRow || attMonRow.Attendance_Status !== 'Present') continue;
      if (attMonRow.Visit_Date < range.startDate || attMonRow.Visit_Date > range.endDate) continue;
      if (chargeByAttMon[attMonRow.Attendance_ID]) continue;
      var monPkg = (pkgsByPtMon[attMonRow.Patient_ID] || []).filter(function (pk) {
        if (!pk || pk.Package_Status === 'Cancelled') return false;
        if (Number(pk.Total_Sessions || 0) <= 0 || Validation.toPaise(pk.Package_Amount || 0) <= 0) return false;
        if (pk.Start_Date && pk.Start_Date > attMonRow.Visit_Date) return false;
        if (pk.Package_Status === 'Active') return true;
        return pk.Package_Status === 'Completed' && (!pk.End_Date || pk.End_Date >= attMonRow.Visit_Date);
      }).sort(function (a, b) {
        if ((a.Package_Status === 'Active') !== (b.Package_Status === 'Active')) return a.Package_Status === 'Active' ? -1 : 1;
        return String(b.Package_ID) > String(a.Package_ID) ? 1 : -1;
      })[0] || null;
      if (!monPkg) continue;
      var monPkgInfo = PackagesService.getPackageBillingInfo(monPkg, charges.filter(function (xc) { return xc.Patient_ID === attMonRow.Patient_ID; }));
      var monPkgBalP = monPkgInfo ? Validation.toPaise(monPkgInfo.balanceDue || 0) : Validation.toPaise(monPkg.Balance_Amount || 0);
      if (monPkgBalP > 0) {
        var monPerDayDueP = Math.min(monPkgBalP, Math.round(Validation.toPaise(monPkg.Package_Amount || 0) / Number(monPkg.Total_Sessions || 1)));
        ensureDayRow_(attMonRow.Visit_Date).dueP += monPerDayDueP;
      }
    }
    var dailyBreakdown = Object.keys(dailyMapMon).sort().reverse().map(function (dk) {
      var dr = dailyMapMon[dk];
      var netPaidP = Math.max(0, dr.paidP - dr.refP);
      return {
        date: dr.date,
        presentCount: dr.presentCount,
        absentCount: dr.absentCount,
        cashPaid: Validation.fromPaise(dr.cashP),
        upiPaid: Validation.fromPaise(dr.upiP),
        otherPaid: Validation.fromPaise(dr.otherP),
        refunds: Validation.fromPaise(dr.refP),
        totalPaid: Validation.fromPaise(netPaidP),
        dueAmount: Validation.fromPaise(dr.dueP),
        totalEarnedWithDue: Validation.fromPaise(netPaidP + dr.dueP)
      };
    });

    return {
      range: range,
      dailyBreakdown: dailyBreakdown,
      attendance: {
        totalVisits: totalPresent,
        uniquePatients: Object.keys(uniquePresentPatients).length,
        newPatients: Object.keys(newPatientsInPeriod).length,
        existingPatients: Object.keys(existingPatientsInPeriod).length,
        totalAttendance: totalPresent,
        totalAbsences: totalAbsent
      },
      financials: {
        moneyCollected: Validation.fromPaise(directPaymentsPaise + advanceDepositsPaise),
        directPaymentsCollected: Validation.fromPaise(directPaymentsPaise),
        advanceDeposits: Validation.fromPaise(advanceDepositsPaise),
        advanceUtilized: Validation.fromPaise(advanceUtilizedPaise),
        chargesGenerated: Validation.fromPaise(chargesGeneratedPaise),
        outstandingReceivablesInPeriod: Validation.fromPaise(periodReceivablesPaise),
        totalClinicOutstandingDues: Validation.fromPaise(totalClinicOutstandingPaise),
        refunds: Validation.fromPaise(refundsPaise),
        cashCollection: modeBreakdown.Cash || 0,
        upiCollection: modeBreakdown.UPI || 0,
        paymentModesBreakdown: modeBreakdown,
        modeCounts: modeCounts
      },
      treatmentStatus: {
        completedTreatmentCount: completedTreatmentPatients.length,
        activePatientsCount: activePatientsList.length,
        completedPatients: completedTreatmentPatients,
        activePatients: activePatientsList
      },
      attendanceLog: attendanceLog,
      transactions: periodTransactions,
      duesCharges: periodDuesCharges
    };
  }

  function exportReportCsv(reportType, params) {
    Security.requirePermission('reports.export');
    var lines = [];
    var filename = 'vindhy-report.csv';

    if (reportType === 'daily') {
      var dRep = getDailyReport(params && params.date);
      filename = 'vindhy-daily-report-' + dRep.date + '.csv';
      lines.push(['Daily Report', dRep.date].map(Validation.csvCell).join(','));
      lines.push('');
      lines.push(['Metric', 'Value'].map(Validation.csvCell).join(','));
      lines.push(['Total Scheduled', dRep.counts.totalScheduled].map(Validation.csvCell).join(','));
      lines.push(['Present', dRep.counts.present].map(Validation.csvCell).join(','));
      lines.push(['Absent', dRep.counts.absent].map(Validation.csvCell).join(','));
      lines.push(['Pending', dRep.counts.pending].map(Validation.csvCell).join(','));
      lines.push(['Walk-ins', dRep.counts.walkIns].map(Validation.csvCell).join(','));
      lines.push(['New Patients', dRep.counts.newPatients].map(Validation.csvCell).join(','));
      lines.push(['Existing Patients', dRep.counts.existingPatients].map(Validation.csvCell).join(','));
      lines.push(['Total Collected (INR)', dRep.financials.totalCollected].map(Validation.csvCell).join(','));
      lines.push(['Direct Payments (INR)', dRep.financials.directPaymentsCollected].map(Validation.csvCell).join(','));
      lines.push(['Advance Deposits (INR)', dRep.financials.advanceDepositsCollected].map(Validation.csvCell).join(','));
      lines.push(['Total Charges Generated (INR)', dRep.financials.totalChargesGenerated].map(Validation.csvCell).join(','));
      lines.push(['New Dues (INR)', dRep.financials.newDues].map(Validation.csvCell).join(','));
      lines.push(['Refunds (INR)', dRep.financials.refundsIssued].map(Validation.csvCell).join(','));
      lines.push('');
      lines.push(['Attendance List', 'Patient ID', 'Patient Name', 'Phone', 'Status', 'New/Existing', 'Arrival Time', 'Notes'].map(Validation.csvCell).join(','));
      var combined = dRep.presentPatients.concat(dRep.absentPatients, dRep.pendingPatients);
      for (var i = 0; i < combined.length; i++) {
        var r = combined[i];
        lines.push([
          'Attendance', r.Patient_ID, r.Patient_Name, r.Phone_Number, r.Attendance_Status, r.Visit_Type, r.Arrival_Time, r.Session_Notes
        ].map(Validation.csvCell).join(','));
      }
      lines.push('');
      lines.push(['Transactions', 'Transaction ID', 'Patient ID', 'Patient Name', 'Type', 'Mode', 'Amount (INR)', 'Notes'].map(Validation.csvCell).join(','));
      for (var t = 0; t < dRep.transactions.length; t++) {
        var tx = dRep.transactions[t];
        lines.push([
          'Transaction', tx.Transaction_ID, tx.Patient_ID, tx.Patient_Name, tx.Transaction_Type, tx.Payment_Mode, tx.Amount, tx.Notes
        ].map(Validation.csvCell).join(','));
      }
    } else if (reportType === 'monthly') {
      var mRep = getMonthlyReport(params);
      filename = 'vindhy-monthly-report-' + mRep.range.label.replace(/\s+/g, '_') + '.csv';
      lines.push(['Monthly / Date-Range Report', mRep.range.startDate + ' to ' + mRep.range.endDate].map(Validation.csvCell).join(','));
      lines.push('');
      lines.push(['Metric', 'Value'].map(Validation.csvCell).join(','));
      lines.push(['Total Visits (Present)', mRep.attendance.totalVisits].map(Validation.csvCell).join(','));
      lines.push(['Unique Patients', mRep.attendance.uniquePatients].map(Validation.csvCell).join(','));
      lines.push(['New Patients', mRep.attendance.newPatients].map(Validation.csvCell).join(','));
      lines.push(['Existing Patients', mRep.attendance.existingPatients].map(Validation.csvCell).join(','));
      lines.push(['Total Absences', mRep.attendance.totalAbsences].map(Validation.csvCell).join(','));
      lines.push(['Money Collected (INR)', mRep.financials.moneyCollected].map(Validation.csvCell).join(','));
      lines.push(['Direct Payments (INR)', mRep.financials.directPaymentsCollected].map(Validation.csvCell).join(','));
      lines.push(['Advance Deposits (INR)', mRep.financials.advanceDeposits].map(Validation.csvCell).join(','));
      lines.push(['Advance Utilized (INR)', mRep.financials.advanceUtilized].map(Validation.csvCell).join(','));
      lines.push(['Charges Generated (INR)', mRep.financials.chargesGenerated].map(Validation.csvCell).join(','));
      lines.push(['Period Receivables (INR)', mRep.financials.outstandingReceivablesInPeriod].map(Validation.csvCell).join(','));
      lines.push(['Total Clinic Outstanding Dues (INR)', mRep.financials.totalClinicOutstandingDues].map(Validation.csvCell).join(','));
      lines.push(['Refunds (INR)', mRep.financials.refunds].map(Validation.csvCell).join(','));
      lines.push(['Cash Collection (INR)', mRep.financials.cashCollection].map(Validation.csvCell).join(','));
      lines.push(['UPI Collection (INR)', mRep.financials.upiCollection].map(Validation.csvCell).join(','));
      lines.push(['Active Patients', mRep.treatmentStatus.activePatientsCount].map(Validation.csvCell).join(','));
      lines.push(['Completed Treatment Patients', mRep.treatmentStatus.completedTreatmentCount].map(Validation.csvCell).join(','));
    } else if (reportType === 'patient') {
      var prof = PatientsService.getPatientProfile(params && params.patientId);
      var pt = prof.patient;
      filename = 'vindhy-patient-' + pt.Patient_ID + '.csv';
      lines.push(['VINDHY PHYSIOTHERAPY AND REHAB CENTER - PATIENT SUMMARY'].map(Validation.csvCell).join(','));
      lines.push(['Patient ID', pt.Patient_ID, 'Name', pt.Patient_Name, 'Phone', pt.Phone_Number].map(Validation.csvCell).join(','));
      lines.push(['Status', pt.Patient_Status, 'Registration Date', pt.Registration_Date, 'First Visit', pt.First_Visit_Date].map(Validation.csvCell).join(','));
      lines.push(['Fee Arrangement', pt.Fee_Type, 'Agreed Fee (INR)', pt.Agreed_Fee, 'Completed Sessions', prof.sessionStats.completedSessions].map(Validation.csvCell).join(','));
      lines.push(['Total Charges (INR)', prof.financialSummary.totalCharges, 'Total Direct Payments (INR)', prof.financialSummary.totalDirectPayments, 'Outstanding Dues (INR)', prof.financialSummary.outstandingDues, 'Available Advance (INR)', prof.financialSummary.availableAdvance].map(Validation.csvCell).join(','));
      lines.push('');
      lines.push(['Attendance History', 'Date', 'Status', 'Visit Type', 'Session #', 'Notes'].map(Validation.csvCell).join(','));
      for (var ai = 0; ai < prof.attendanceHistory.length; ai++) {
        var ah = prof.attendanceHistory[ai];
        lines.push(['Attendance', ah.Visit_Date, ah.Attendance_Status, ah.Visit_Type, ah.Session_Number, ah.Session_Notes].map(Validation.csvCell).join(','));
      }
      lines.push('');
      lines.push(['Transactions', 'Transaction ID', 'Date', 'Type', 'Mode', 'Amount (INR)', 'Notes'].map(Validation.csvCell).join(','));
      for (var pi = 0; pi < prof.payments.length; pi++) {
        var py = prof.payments[pi];
        lines.push(['Payment', py.Transaction_ID, py.Transaction_Date, py.Transaction_Type, py.Payment_Mode, py.Amount, py.Notes].map(Validation.csvCell).join(','));
      }
    } else {
      throw new Error('Unknown report export type: ' + reportType);
    }

    return {
      filename: filename,
      mimeType: 'text/csv;charset=utf-8;',
      csvContent: lines.join('\r\n')
    };
  }

  return {
    getDashboardSummary: getDashboardSummary,
    getDailyReport: getDailyReport,
    getMonthlyReport: getMonthlyReport,
    exportReportCsv: exportReportCsv
  };
})();
