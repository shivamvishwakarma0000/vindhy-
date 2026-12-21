/**
 * Attendance.gs
 * Daily attendance board, marking Present/Absent/Pending, walk-ins,
 * automatic fee/advance/monthly evaluation, Close Day, and traceable corrections.
 */

var AttendanceService = (function () {
  function isExtraSameDayRow_(att) {
    return !!(att && String(att.Session_Notes || '').indexOf('[2nd Visit Same Day') !== -1);
  }

  function getDailyAttendanceBoard(dateStr) {
    var ctx = Security.requirePermission('attendance.read');
    var date = Validation.assertOptionalDate(dateStr, 'Date') || Validation.todayIST();

    var patients = Database.readSheetObjects(CONFIG.SHEETS.PATIENTS);
    var appointments = Database.readSheetObjects(CONFIG.SHEETS.APPOINTMENTS);
    var attendanceAll = Database.readSheetObjects(CONFIG.SHEETS.ATTENDANCE);
    var chargesAll = Database.readSheetObjects(CONFIG.SHEETS.CHARGES);
    var paymentsAll = Database.readSheetObjects(CONFIG.SHEETS.PAYMENTS);
    var allocsAll = Database.readSheetObjects(CONFIG.SHEETS.ALLOCATIONS);
    var packagesAll = Database.readSheetObjects(CONFIG.SHEETS.PACKAGES);

    var ptMap = {};
    for (var i = 0; i < patients.length; i++) {
      ptMap[patients[i].Patient_ID] = patients[i];
    }

    // Track prior Present attendance strictly before `date` and on `date`
    var priorPresentCount = {};
    var attendanceOnDate = [];
    var attByAppId = {};
    for (var a = 0; a < attendanceAll.length; a++) {
      var att = attendanceAll[a];
      if (att.Attendance_Status === 'Present' && att.Visit_Date < date) {
        priorPresentCount[att.Patient_ID] = (priorPresentCount[att.Patient_ID] || 0) + 1;
      }
      if (att.Visit_Date === date) {
        attendanceOnDate.push(att);
        if (att.Appointment_ID) attByAppId[att.Appointment_ID] = att;
      }
    }

    var chargesByPt = {}, paymentsByPt = {}, allocsByPt = {}, packagesByPt = {}, activePkgByPt = {};
    for (var c = 0; c < chargesAll.length; c++) {
      var ch = chargesAll[c];
      if (!chargesByPt[ch.Patient_ID]) chargesByPt[ch.Patient_ID] = [];
      chargesByPt[ch.Patient_ID].push(ch);
    }
    for (var p = 0; p < paymentsAll.length; p++) {
      var py = paymentsAll[p];
      if (!paymentsByPt[py.Patient_ID]) paymentsByPt[py.Patient_ID] = [];
      paymentsByPt[py.Patient_ID].push(py);
    }
    for (var al = 0; al < allocsAll.length; al++) {
      var alo = allocsAll[al];
      if (!allocsByPt[alo.Patient_ID]) allocsByPt[alo.Patient_ID] = [];
      allocsByPt[alo.Patient_ID].push(alo);
    }
    for (var pk = 0; pk < packagesAll.length; pk++) {
      var pkg = packagesAll[pk];
      if (!packagesByPt[pkg.Patient_ID]) packagesByPt[pkg.Patient_ID] = [];
      packagesByPt[pkg.Patient_ID].push(pkg);
      if (pkg.Package_Status === 'Active' && Number(pkg.Sessions_Remaining || 0) > 0) {
        if ((!pkg.Start_Date || pkg.Start_Date <= date) && (!pkg.Expiry_Date || pkg.Expiry_Date >= date)) {
          activePkgByPt[pkg.Patient_ID] = pkg;
        }
      }
    }

    var billingPeriod = Validation.monthKeyFromDate(date);
    var dayAppointments = appointments.filter(function (ap) {
      return ap.Appointment_Date === date && ap.Appointment_Status !== 'Cancelled' && ap.Appointment_Status !== 'Rescheduled';
    });

    var rows = [];
    var seenAttIds = {};

    function buildRow(patientId, appObj, attObj) {
      var pt = ptMap[patientId] || {};
      var fin = PaymentsService.computePatientFinancialSummary(patientId, {
        charges: chargesByPt[patientId] || [],
        payments: paymentsByPt[patientId] || [],
        allocations: allocsByPt[patientId] || [],
        packages: packagesByPt[patientId] || []
      });

      var isNewClassification = (priorPresentCount[patientId] || 0) === 0;
      if (attObj && attObj.Attendance_Status === 'Present' && attObj.Visit_Type) {
        isNewClassification = attObj.Visit_Type === 'New';
      }

      var status = attObj ? attObj.Attendance_Status : 'Pending';
      var isWalkIn = appObj ? appObj.Appointment_Type === 'Walk-in' : (!appObj && !!attObj);

      // Monthly status if monthly
      var monthlyInfo = null;
      if (pt.Fee_Type === 'Monthly') {
        var mCharge = (chargesByPt[patientId] || []).find(function (ch) {
          return ch.Charge_Type === 'Monthly' && String(ch.Billing_Period) === billingPeriod && ch.Charge_Status !== 'Cancelled';
        });
        monthlyInfo = {
          billingPeriod: billingPeriod,
          hasCharge: !!mCharge,
          monthlyFee: mCharge ? Validation.roundMoney(mCharge.Net_Amount) : Validation.roundMoney(pt.Agreed_Fee || 0),
          amountPaid: mCharge ? Validation.roundMoney(mCharge.Amount_Paid) : 0,
          remainingDue: mCharge ? Validation.roundMoney(mCharge.Remaining_Due) : Validation.roundMoney(pt.Agreed_Fee || 0),
          status: mCharge ? mCharge.Charge_Status : 'Not Billed Yet'
        };
      }

      // Today's charge linked to this attendance if already marked
      var todayCharge = null;
      if (attObj) {
        todayCharge = (chargesByPt[patientId] || []).find(function (ch) {
          return ch.Related_Attendance_ID === attObj.Attendance_ID && ch.Charge_Status !== 'Cancelled';
        }) || null;
      }

      var paymentBadge = 'Clear';
      var pkgBillingInfo = activePkgByPt[patientId] ? PackagesService.getPackageBillingInfo(activePkgByPt[patientId], chargesByPt[patientId] || []) : null;
      if (todayCharge) {
        var modeSuffix = '';
        if (todayCharge.Charge_Status === 'Paid' || todayCharge.Charge_Status === 'Partially Paid') {
          var linkedPays = (paymentsByPt[patientId] || []).filter(function (py) {
            return py.Correction_Status !== 'Voided' && (py.Related_Charge_ID === todayCharge.Charge_ID || (py.Transaction_Date === date && py.Transaction_Type === 'Payment'));
          });
          if (linkedPays.length > 0 && linkedPays[linkedPays.length - 1].Payment_Mode) {
            modeSuffix = ' (' + linkedPays[linkedPays.length - 1].Payment_Mode + ')';
          }
        }
        paymentBadge = todayCharge.Charge_Status + modeSuffix;
      } else if (pkgBillingInfo) {
        paymentBadge = pkgBillingInfo.detailedBadge;
      } else if (pt.Fee_Type === 'Monthly' && monthlyInfo && monthlyInfo.hasCharge) {
        if (Validation.toPaise(monthlyInfo.remainingDue) <= 0) {
          paymentBadge = 'Monthly Prepaid • Paid';
        } else if (Validation.toPaise(monthlyInfo.amountPaid) > 0) {
          paymentBadge = 'Monthly • Partially Paid (Due ₹' + monthlyInfo.remainingDue + ')';
        } else {
          paymentBadge = 'Monthly Postpaid • Unpaid ₹' + monthlyInfo.remainingDue;
        }
      } else if (Validation.toPaise(fin.outstandingDues) > 0) {
        paymentBadge = 'Unpaid • Due ₹' + fin.outstandingDues;
      } else if (Validation.toPaise(fin.availableAdvance) > 0) {
        paymentBadge = 'Advance ₹' + fin.availableAdvance;
      } else if (pt.Fee_Type === 'Monthly') {
        paymentBadge = monthlyInfo ? ('Monthly: ' + monthlyInfo.status) : 'Monthly';
      } else if (status === 'Pending') {
        paymentBadge = 'Est. ₹' + Validation.roundMoney(pt.Agreed_Fee || 0);
      } else {
        paymentBadge = 'Clear';
      }

      return {
        rowKey: (appObj ? appObj.Appointment_ID : '') + '_' + (attObj ? attObj.Attendance_ID : 'NEW'),
        Patient_ID: patientId,
        Patient_Name: pt.Patient_Name || patientId,
        Phone_Number: pt.Phone_Number || '',
        Primary_Reason: pt.Primary_Reason || '',
        Fee_Type: pt.Fee_Type || 'Per-session',
        Agreed_Fee: Validation.roundMoney(pt.Agreed_Fee || 0),
        Appointment_ID: appObj ? appObj.Appointment_ID : (attObj ? attObj.Appointment_ID : ''),
        Appointment_Type: appObj ? appObj.Appointment_Type : (isWalkIn ? 'Walk-in' : 'Regular follow-up'),
        Attendance_ID: attObj ? attObj.Attendance_ID : '',
        Attendance_Status: status,
        Arrival_Time: attObj ? attObj.Arrival_Time : '',
        Session_Number: attObj ? attObj.Session_Number : '',
        Visit_Type: isNewClassification ? 'New' : 'Existing',
        Followup_Date: (attObj && attObj.Followup_Date) || pt.Next_Followup_Date || '',
        Session_Notes: attObj && ctx.permissions.canViewClinicalNotes ? (attObj.Session_Notes || '') : (attObj && attObj.Session_Notes ? '[Restricted]' : ''),
        Corrected_By: attObj ? (attObj.Corrected_By || '') : '',
        Correction_Reason: attObj ? (attObj.Correction_Reason || '') : '',
        Is_Walk_In: isWalkIn,
        Is_Extra_Same_Day: isExtraSameDayRow_(attObj),
        Outstanding_Dues: fin.outstandingDues,
        Available_Advance: fin.availableAdvance,
        Active_Package: activePkgByPt[patientId] || null,
        Package_Info: pkgBillingInfo,
        Monthly_Status: monthlyInfo,
        Today_Charge: todayCharge,
        Today_Paid_Amount: todayCharge ? Validation.roundMoney(todayCharge.Amount_Paid || 0) : 0,
        Payment_Badge: paymentBadge
      };
    }

    var representedPt = {};
    for (var d = 0; d < dayAppointments.length; d++) {
      var ap = dayAppointments[d];
      var linkedAtt = attByAppId[ap.Appointment_ID] || null;
      if (linkedAtt) seenAttIds[linkedAtt.Attendance_ID] = true;
      representedPt[ap.Patient_ID] = true;
      rows.push(buildRow(ap.Patient_ID, ap, linkedAtt));
    }

    // Include any standalone attendance rows on `date` (e.g., walk-ins without appointment row match)
    for (var s = 0; s < attendanceOnDate.length; s++) {
      var stAtt = attendanceOnDate[s];
      if (seenAttIds[stAtt.Attendance_ID]) continue;
      representedPt[stAtt.Patient_ID] = true;
      rows.push(buildRow(stAtt.Patient_ID, null, stAtt));
    }

    // Auto-include ALL Active clinic patients (registered on or before `date`) so
    // daily attendance shows every active patient (package, monthly, or per-session)
    // as Pending when not yet marked Present or Absent for `date`.
    for (var actIdx = 0; actIdx < patients.length; actIdx++) {
      var actPt = patients[actIdx];
      var actPid = actPt.Patient_ID;
      if (!actPid || representedPt[actPid]) continue;
      if (actPt.Patient_Status !== 'Active') continue;
      if (actPt.Registration_Date && actPt.Registration_Date > date) continue;
      var actPkg = activePkgByPt[actPid] || null;
      var autoType = actPkg
        ? (Number(actPkg.Total_Sessions || 0) === 30 ? '30-Day Package' : 'Active Package')
        : (actPt.Fee_Type === 'Monthly' ? 'Monthly Plan' : 'Active Patient');
      representedPt[actPid] = true;
      rows.push(buildRow(actPid, {
        Appointment_ID: '',
        Patient_ID: actPid,
        Appointment_Date: date,
        Appointment_Type: autoType,
        Appointment_Status: 'Scheduled'
      }, null));
    }

    // Detect any accidental duplicate Present rows per Patient_ID and deduplicate board rows
    // Intentional [2nd Visit Same Day] sessions are explicitly preserved without triggering duplicate alerts.
    var allowMultiple = SettingsService.getCachedSetting('allow_multiple_sessions_per_day', 'false') === 'true';
    var duplicatePresentAlerts = [];
    if (!allowMultiple) {
      var presentByPt = {};
      for (var dp = 0; dp < rows.length; dp++) {
        if (rows[dp].Attendance_Status === 'Present' && !rows[dp].Is_Extra_Same_Day) {
          var pKey = rows[dp].Patient_ID;
          if (!presentByPt[pKey]) presentByPt[pKey] = [];
          presentByPt[pKey].push(rows[dp]);
        }
      }
      for (var dpk in presentByPt) {
        if (presentByPt.hasOwnProperty(dpk) && presentByPt[dpk].length > 1) {
          var dupGroup = presentByPt[dpk].slice().sort(function (a, b) {
            return String(a.Arrival_Time || a.Attendance_ID || '') < String(b.Arrival_Time || b.Attendance_ID || '') ? -1 : 1;
          });
          var extraPaidP = 0;
          for (var dk = 1; dk < dupGroup.length; dk++) {
            extraPaidP += Validation.toPaise(dupGroup[dk].Today_Paid_Amount || 0);
          }
          duplicatePresentAlerts.push({
            patientId: dpk,
            patientName: dupGroup[0].Patient_Name || dpk,
            count: dupGroup.length,
            times: dupGroup.map(function (x) { return x.Arrival_Time || '—'; }),
            extraPaidAmount: Validation.fromPaise(extraPaidP)
          });
        }
      }

      var bestByPt = {};
      var rowScore = function (row) {
        var st = row.Attendance_Status === 'Present' ? 300 : (row.Attendance_Status === 'Absent' ? 200 : 100);
        var ch = row.Today_Charge ? (row.Today_Charge.Charge_Status === 'Paid' ? 50 : 30) : (String(row.Payment_Badge || '').indexOf('Paid') === 0 ? 50 : 0);
        var tm = row.Arrival_Time ? 10 : 0;
        var att = row.Attendance_ID ? 5 : 0;
        return st + ch + tm + att;
      };
      for (var dr = 0; dr < rows.length; dr++) {
        var cand = rows[dr];
        if (cand.Attendance_Status === 'Present' && cand.Is_Extra_Same_Day) continue;
        var prev = bestByPt[cand.Patient_ID];
        if (!prev || rowScore(cand) > rowScore(prev) || (rowScore(cand) === rowScore(prev) && String(cand.Arrival_Time || cand.Attendance_ID || '') < String(prev.Arrival_Time || prev.Attendance_ID || ''))) {
          bestByPt[cand.Patient_ID] = cand;
        }
      }
      var deduped = [];
      var emittedPt = {};
      for (var dq = 0; dq < rows.length; dq++) {
        var pidD = rows[dq].Patient_ID;
        if (rows[dq].Attendance_Status === 'Present' && rows[dq].Is_Extra_Same_Day) {
          deduped.push(rows[dq]);
        } else if (!emittedPt[pidD] && bestByPt[pidD] === rows[dq]) {
          emittedPt[pidD] = true;
          deduped.push(rows[dq]);
        }
      }
      rows = deduped;
    }

    // Sort clearly: Pending (action needed) first -> Present (latest arrival first) -> Absent
    rows.sort(function (a, b) {
      var rank = function (st) { return st === 'Pending' ? 0 : (st === 'Present' ? 1 : 2); };
      var ra = rank(a.Attendance_Status);
      var rb = rank(b.Attendance_Status);
      if (ra !== rb) return ra - rb;
      if (a.Attendance_Status === 'Present' && b.Attendance_Status === 'Present') {
        if ((a.Arrival_Time || '') !== (b.Arrival_Time || '')) {
          return (b.Arrival_Time || '') > (a.Arrival_Time || '') ? 1 : -1;
        }
      }
      return String(a.Patient_Name || '').localeCompare(String(b.Patient_Name || ''));
    });

    var presentRows = rows.filter(function (r) { return r.Attendance_Status === 'Present'; });
    var absentRows = rows.filter(function (r) { return r.Attendance_Status === 'Absent'; });
    var pendingRows = rows.filter(function (r) { return r.Attendance_Status === 'Pending'; });
    var walkInRows = rows.filter(function (r) { return r.Is_Walk_In; });

    var newVisitRows = 0;
    var existingVisitRows = 0;
    var uniquePresentMap = {};
    var extraSameDayCount = 0;
    for (var pr = 0; pr < presentRows.length; pr++) {
      var r = presentRows[pr];
      if (r.Is_Extra_Same_Day) extraSameDayCount++;
      if (!uniquePresentMap[r.Patient_ID]) {
        uniquePresentMap[r.Patient_ID] = true;
        if (r.Visit_Type === 'New') {
          newVisitRows++;
        } else {
          existingVisitRows++;
        }
      } else {
        existingVisitRows++;
      }
    }

    return {
      date: date,
      summary: {
        totalScheduled: rows.length,
        present: presentRows.length,
        absent: absentRows.length,
        pending: pendingRows.length,
        walkIns: walkInRows.length,
        newPatientsPresent: newVisitRows,
        existingPatientsPresent: existingVisitRows,
        uniquePatientsPresent: Object.keys(uniquePresentMap).length,
        extraSameDayCount: extraSameDayCount
      },
      duplicatePresentAlerts: duplicatePresentAlerts,
      rows: rows
    };
  }

  /**
   * Prepares payment & billing context BEFORE or AFTER marking Present so the UI can show:
   * Today's charge, existing due, available advance, package status, and monthly status.
   */
  function getAttendanceBillingPreview(patientId, visitDateStr) {
    Security.requirePermission('attendance.read');
    var date = Validation.assertOptionalDate(visitDateStr, 'Visit date') || Validation.todayIST();
    var pt = PatientsService.getPatientByIdOrThrow(patientId);
    var fin = PaymentsService.computePatientFinancialSummary(patientId);
    var activePkg = PackagesService.findActiveEligiblePackage(patientId, date);
    var period = Validation.monthKeyFromDate(date);
    var monthlyStatus = pt.Fee_Type === 'Monthly'
      ? PaymentsService.getMonthlyBillingStatus(patientId, period, pt.Agreed_Fee)
      : null;

    var defaultFee = Number(SettingsService.getCachedSetting('default_session_fee', CONFIG.DEFAULT_SESSION_FEE));
    var sessionFee = pt.Agreed_Fee !== '' && pt.Agreed_Fee !== undefined ? Validation.roundMoney(pt.Agreed_Fee) : defaultFee;

    var estimatedTodayCharge = 0;
    if (activePkg) {
      estimatedTodayCharge = 0; // covered by session package
    } else if (pt.Fee_Type === 'Monthly') {
      estimatedTodayCharge = monthlyStatus && monthlyStatus.hasCharge ? 0 : sessionFee;
    } else {
      estimatedTodayCharge = sessionFee;
    }

    var advanceCoverage = 0;
    var shortfall = 0;
    if (pt.Fee_Type !== 'Monthly' && !activePkg && estimatedTodayCharge > 0) {
      var availP = Validation.toPaise(fin.availableAdvance);
      var chgP = Validation.toPaise(estimatedTodayCharge);
      advanceCoverage = Validation.fromPaise(Math.min(availP, chgP));
      shortfall = Validation.fromPaise(Math.max(0, chgP - availP));
    }

    return {
      patient: {
        Patient_ID: pt.Patient_ID,
        Patient_Name: pt.Patient_Name,
        Phone_Number: pt.Phone_Number,
        Fee_Type: pt.Fee_Type,
        Agreed_Fee: sessionFee,
        Is_New_Patient: !pt.First_Visit_Date
      },
      visitDate: date,
      estimatedTodayCharge: estimatedTodayCharge,
      existingDues: fin.outstandingDues,
      availableAdvance: fin.availableAdvance,
      advanceWillCover: advanceCoverage,
      advanceShortfall: shortfall,
      activePackage: activePkg,
      monthlyStatus: monthlyStatus
    };
  }

  /**
   * Marks Present, Absent, or Pending (including Walk-ins, charges, advance deduction,
   * payment recording, treatment record creation, and follow-up scheduling) atomically.
   */
  function markAttendance(payload) {
    return Database.withLock(function () {
      var ctx = Security.requirePermission('attendance.mark');
      var patientId = Validation.cleanText(payload.patientId, 30);
      var pt = PatientsService.getPatientByIdOrThrow(patientId);
      var visitDate = Validation.assertValidDate(payload.visitDate || Validation.todayIST(), 'Visit date');
      var status = Validation.assertEnum(payload.status, CONFIG.ENUMS.ATTENDANCE_STATUS, 'Attendance Status');

      var allowMultiple = SettingsService.getCachedSetting('allow_multiple_sessions_per_day', 'false') === 'true';
      var forceNew = !!payload.forceNewSession;
      var extraReason = Validation.cleanText(payload.extraSessionReason || '', 120);
      if (forceNew && !allowMultiple) {
        if (status !== 'Present') {
          throw new Error('Extra same-day session override is only allowed when marking Present.');
        }
        var fallbackNote = Validation.cleanText(payload.sessionNotes || '', 120);
        if (!extraReason && !fallbackNote) {
          throw new Error('Reason is required when marking a critical 2nd visit on the same day.');
        }
        if (!extraReason) extraReason = fallbackNote;
      }
      var allAttendance = Database.readSheetObjects(CONFIG.SHEETS.ATTENDANCE);

      var appointmentId = (forceNew && !allowMultiple) ? '' : Validation.cleanText(payload.appointmentId || '', 40);
      var targetAttendanceId = (forceNew && !allowMultiple) ? '' : Validation.cleanText(payload.attendanceId || '', 40);
      var sameDayScheduledApps = [];
      if (!allowMultiple && !forceNew) {
        var allApps = Database.readSheetObjects(CONFIG.SHEETS.APPOINTMENTS);
        sameDayScheduledApps = allApps.filter(function (ap) {
          return ap.Patient_ID === patientId && ap.Appointment_Date === visitDate && ap.Appointment_Status === 'Scheduled';
        });
        if (!appointmentId && sameDayScheduledApps.length > 0) {
          appointmentId = sameDayScheduledApps[0].Appointment_ID;
        }
      }

      var existingAtt = null;

      if (!forceNew || allowMultiple) {
        for (var i = 0; i < allAttendance.length; i++) {
          var a = allAttendance[i];
          if (targetAttendanceId && a.Attendance_ID === targetAttendanceId) {
            existingAtt = a;
            break;
          }
          if (appointmentId && a.Appointment_ID === appointmentId) {
            existingAtt = a;
            break;
          }
        }
      }
      if (!existingAtt && !allowMultiple && !forceNew) {
        for (var j = 0; j < allAttendance.length; j++) {
          var b = allAttendance[j];
          if (b.Patient_ID === patientId && b.Visit_Date === visitDate) {
            existingAtt = b;
            break;
          }
        }
      }

      var wasRewrittenFromAbsent = !!(existingAtt && existingAtt.Attendance_Status === 'Absent' && status === 'Present');

      // Strictly prevent a second Present entry for the same patient on the same date when multi-session is disabled
      if (!allowMultiple && !forceNew && status === 'Present') {
        var existingPresentOnDate = null;
        for (var ep = 0; ep < allAttendance.length; ep++) {
          var candAtt = allAttendance[ep];
          if (candAtt.Patient_ID === patientId && candAtt.Visit_Date === visitDate && candAtt.Attendance_Status === 'Present') {
            existingPresentOnDate = candAtt;
            break;
          }
        }
        if (existingPresentOnDate && payload.attendanceId !== existingPresentOnDate.Attendance_ID) {
          if (appointmentId && appointmentId !== existingPresentOnDate.Appointment_ID) {
            var hasMatchingApp = allApps && allApps.some(function (ap) { return ap.Appointment_ID === appointmentId; });
            if (hasMatchingApp) {
              Database.updateRowById(CONFIG.SHEETS.APPOINTMENTS, 'Appointment_ID', appointmentId, {
                Appointment_Status: 'Cancelled',
                Notes: 'Duplicate pending merged with Present visit ' + existingPresentOnDate.Attendance_ID,
                Updated_At: Validation.nowTimestampIST()
              });
            }
          }
          if (existingAtt && existingAtt.Attendance_Status === 'Pending' && existingAtt.Attendance_ID !== existingPresentOnDate.Attendance_ID) {
            Database.deleteRowsByColumn(CONFIG.SHEETS.ATTENDANCE, 'Attendance_ID', existingAtt.Attendance_ID);
          }
          return {
            duplicatePrevented: true,
            attendance: existingPresentOnDate,
            message: pt.Patient_Name + ' is already marked Present on ' + visitDate + '.'
          };
        }
      }

      // Prevent accidental duplicate attendance on the same day when multi-session is disabled
      if (existingAtt && !targetAttendanceId && existingAtt.Attendance_Status === status) {
        return {
          duplicatePrevented: true,
          attendance: existingAtt,
          message: pt.Patient_Name + ' is already marked ' + status + ' on ' + visitDate + '.'
        };
      }
      if (!existingAtt && !allowMultiple && !payload.isUpdatingPending && !forceNew) {
        var sameDaySameStatus = allAttendance.filter(function (x) {
          return x.Patient_ID === patientId && x.Visit_Date === visitDate && x.Attendance_Status !== 'Pending';
        });
        if (sameDaySameStatus.length > 0 && (!appointmentId || sameDaySameStatus[0].Appointment_ID !== appointmentId)) {
          throw new Error(
            pt.Patient_Name + ' already has an attendance entry (' + sameDaySameStatus[0].Attendance_Status + ') on ' + visitDate +
            '. Use the "2nd Visit Today (Critical)" override or enable "Allow multiple sessions per day" in Settings if needed.'
          );
        }
      }

      // If walk-in (or intentional extra same-day visit) and no appointmentId, create a Walk-in appointment record first
      if (!appointmentId && (payload.isWalkIn || forceNew)) {
        var walkInNotePrefix = forceNew ? ('[2nd Visit Same Day: ' + (extraReason || 'Extra session') + '] ') : '';
        var walkInApp = AppointmentsService.createAppointmentInternal({
          patientId: patientId,
          appointmentDate: visitDate,
          appointmentType: 'Walk-in',
          appointmentStatus: status === 'Pending' ? 'Scheduled' : status,
          notes: Validation.cleanText(walkInNotePrefix + (payload.sessionNotes || 'Walk-in visit'), 200)
        });
        appointmentId = walkInApp.Appointment_ID;
      }

      var now = Validation.nowTimestampIST();
      var arrivalTime = status === 'Present' ? (payload.arrivalTime || Validation.currentTimeIST()) : '';
      var rawSessionNotes = Validation.cleanMultilineText(payload.sessionNotes || payload.absenceReason || '', 340);
      var sessionNotes = rawSessionNotes;
      if (forceNew && rawSessionNotes.indexOf('[2nd Visit Same Day') === -1) {
        var extraTag = '[2nd Visit Same Day' + (extraReason ? ': ' + extraReason : '') + ']';
        sessionNotes = Validation.cleanMultilineText(
          extraTag + (rawSessionNotes && rawSessionNotes !== extraReason ? (' ' + rawSessionNotes) : ''),
          400
        );
      }
      var nextFollowupDate = Validation.assertOptionalDate(payload.nextFollowupDate, 'Next follow-up date');

      var attRecord;
      if (existingAtt || targetAttendanceId) {
        var resolvedTargetAttId = targetAttendanceId || existingAtt.Attendance_ID;
        attRecord = Database.updateRowById(CONFIG.SHEETS.ATTENDANCE, 'Attendance_ID', resolvedTargetAttId, {
          Appointment_ID: appointmentId || (existingAtt ? existingAtt.Appointment_ID : ''),
          Arrival_Time: arrivalTime || (existingAtt ? existingAtt.Arrival_Time : ''),
          Attendance_Status: status,
          Session_Notes: sessionNotes,
          Followup_Date: nextFollowupDate,
          Updated_At: now
        });
      } else {
        var attId = Database.generateNextId('ATT', CONFIG.SHEETS.ATTENDANCE, 'Attendance_ID', 5);
        attRecord = {
          Attendance_ID: attId,
          Patient_ID: patientId,
          Appointment_ID: appointmentId,
          Visit_Date: visitDate,
          Arrival_Time: arrivalTime,
          Attendance_Status: status,
          Visit_Type: '',
          Session_Number: '',
          Session_Notes: sessionNotes,
          Followup_Date: nextFollowupDate,
          Created_At: now,
          Updated_At: now,
          Corrected_By: '',
          Correction_Reason: ''
        };
        Database.appendRowObject(CONFIG.SHEETS.ATTENDANCE, attRecord);
      }

      // Update linked appointment status and supersede any redundant same-day Scheduled appointments
      if (appointmentId) {
        var mappedAppStatus = status === 'Pending' ? 'Scheduled' : status;
        Database.updateRowById(CONFIG.SHEETS.APPOINTMENTS, 'Appointment_ID', appointmentId, {
          Appointment_Status: mappedAppStatus,
          Updated_At: now
        });
      }
      if (!allowMultiple && !forceNew && status !== 'Pending' && sameDayScheduledApps.length > 0) {
        for (var sd = 0; sd < sameDayScheduledApps.length; sd++) {
          var dupApp = sameDayScheduledApps[sd];
          if (dupApp.Appointment_ID !== appointmentId) {
            Database.updateRowById(CONFIG.SHEETS.APPOINTMENTS, 'Appointment_ID', dupApp.Appointment_ID, {
              Appointment_Status: 'Cancelled',
              Notes: Validation.cleanText((dupApp.Notes ? dupApp.Notes + ' | ' : '') + 'Merged with ' + status + ' visit on ' + visitDate, 200),
              Updated_At: now
            });
          }
        }
      }

      // Recalculate patient's First_Visit_Date, Visit_Type ('New' vs 'Existing'), and Session_Number
      var visitMetrics = PatientsService.recalculatePatientVisitMetrics(patientId);
      if (wasRewrittenFromAbsent) {
        Security.logAudit('Attendance', attRecord.Attendance_ID, 'REWRITE_ABSENT_TO_PRESENT',
          'Rewrote Absent to Present for ' + pt.Patient_Name + ' on ' + visitDate,
          { Attendance_Status: 'Absent' }, { Attendance_Status: 'Present' });
      }
      // Reload updated attendance row
      var updatedAttRows = Database.readSheetObjects(CONFIG.SHEETS.ATTENDANCE).filter(function (x) {
        return x.Attendance_ID === attRecord.Attendance_ID;
      });
      if (updatedAttRows.length > 0) attRecord = updatedAttRows[0];

      var chargeCreated = null;
      var advanceApplied = 0;
      var packageUsed = null;
      var paymentRecorded = null;
      var monthlyStatus = null;

      if (status === 'Present') {
        // 1. Treatment record if clinical details provided
        if (payload.treatmentProvided || payload.exerciseNotes || payload.progressNotes || payload.nextPlan) {
          var trId = Database.generateNextId('TRT', CONFIG.SHEETS.TREATMENT_RECORDS, 'Treatment_Record_ID', 5);
          Database.appendRowObject(CONFIG.SHEETS.TREATMENT_RECORDS, {
            Treatment_Record_ID: trId,
            Patient_ID: patientId,
            Attendance_ID: attRecord.Attendance_ID,
            Record_Date: visitDate,
            Reason_For_Visit: Validation.cleanText(payload.reasonForVisit || pt.Primary_Reason || '', 200),
            Treatment_Provided: Validation.cleanMultilineText(payload.treatmentProvided || '', 400),
            Exercise_Notes: Validation.cleanMultilineText(payload.exerciseNotes || '', 400),
            Progress_Notes: Validation.cleanMultilineText(payload.progressNotes || '', 400),
            Next_Plan: Validation.cleanMultilineText(payload.nextPlan || '', 300),
            Created_At: now,
            Updated_At: now
          });
        }

        // 2. Schedule next follow-up if requested
        if (nextFollowupDate) {
          AppointmentsService.createAppointmentInternal({
            patientId: patientId,
            appointmentDate: nextFollowupDate,
            appointmentType: 'Regular follow-up',
            appointmentStatus: 'Scheduled',
            notes: 'Follow-up scheduled after visit on ' + visitDate
          });
        }

        // 3. Fee / Package / Advance / Monthly charge handling
        var activePkg = PackagesService.findActiveEligiblePackage(patientId, visitDate);
        if (activePkg && payload.usePackage !== false) {
          packageUsed = PackagesService.consumePackageSession(activePkg.Package_ID);
          Security.logAudit('Package', activePkg.Package_ID, 'CONSUME_SESSION',
            'Session consumed for ' + attRecord.Attendance_ID + (forceNew ? ' (2nd visit same day)' : ''), null, packageUsed);
        } else if (pt.Fee_Type === 'Monthly' && !(forceNew && payload.usePackage === false)) {
          var period = Validation.monthKeyFromDate(visitDate);
          var autoMonthly = SettingsService.getCachedSetting('monthly_auto_charge_on_visit', 'true') === 'true';
          var mFee = payload.chargeAmount !== undefined && payload.chargeAmount !== ''
            ? Validation.assertNonNegativeMoney(payload.chargeAmount, 'Monthly fee')
            : Validation.assertNonNegativeMoney(pt.Agreed_Fee || 0, 'Monthly fee');
          if (autoMonthly && Validation.toPaise(mFee) > 0) {
            var mRes = ChargesService.ensureMonthlyCharge(patientId, period, mFee, visitDate);
            chargeCreated = mRes.charge;
          }
          monthlyStatus = PaymentsService.getMonthlyBillingStatus(patientId, period, mFee);
        } else if (!payload.skipCharge) {
          var defaultSessionFee = Number(SettingsService.getCachedSetting('default_session_fee', CONFIG.DEFAULT_SESSION_FEE));
          var fallbackPtFee = (pt.Fee_Type === 'Per-session' && pt.Agreed_Fee !== '' && pt.Agreed_Fee !== undefined)
            ? pt.Agreed_Fee
            : defaultSessionFee;
          var feeToCharge = payload.chargeAmount !== undefined && payload.chargeAmount !== ''
            ? Validation.assertNonNegativeMoney(payload.chargeAmount, 'Session fee')
            : Validation.assertNonNegativeMoney(fallbackPtFee, 'Session fee');

          if (Validation.toPaise(feeToCharge) > 0) {
            var chgRes = ChargesService.createCharge({
              patientId: patientId,
              chargeDate: visitDate,
              chargeType: 'Per-session',
              relatedAttendanceId: attRecord.Attendance_ID,
              description: 'Physiotherapy Session #' + (attRecord.Session_Number || 1) + ' (' + visitDate + ')' + (forceNew ? ' [2nd Visit Same Day]' : ''),
              grossAmount: feeToCharge,
              discount: payload.discount || 0
            });
            chargeCreated = chgRes.charge;

            // Apply advance automatically if available and permitted
            var autoAdvance = SettingsService.getCachedSetting('allow_advance_auto_deduct', 'true') === 'true';
            var shouldApplyAdvance = payload.applyAdvance !== undefined ? !!payload.applyAdvance : autoAdvance;
            if (shouldApplyAdvance && chargeCreated && Validation.toPaise(chargeCreated.Remaining_Due) > 0) {
              var advRes = PaymentsService.applyAdvanceToChargeInternal(patientId, chargeCreated.Charge_ID, undefined, false);
              advanceApplied = advRes.appliedAmount;
              chargeCreated = advRes.charge;
            }
          }
        }

        // 4. Record payment if paid now
        if (payload.paymentAction === 'paid' && Validation.toPaise(payload.paymentAmount || 0) > 0) {
          var payTargetChargeId = payload.relatedChargeId || (chargeCreated ? chargeCreated.Charge_ID : '');
          paymentRecorded = PaymentsService.recordPaymentInternal({
            patientId: patientId,
            transactionDate: visitDate,
            transactionType: payload.transactionType || 'Payment',
            amount: payload.paymentAmount,
            paymentMode: payload.paymentMode || 'Cash',
            relatedChargeId: payTargetChargeId,
            fromAttendanceCheckin: true,
            notes: payload.paymentNotes || ('Paid on visit ' + visitDate),
            excessAsAdvance: !!payload.excessAsAdvance,
            idempotencyKey: payload.idempotencyKey || ('ATT_' + attRecord.Attendance_ID + '_PAY')
          });
          if (chargeCreated) {
            var refreshedChgs = Database.readSheetObjects(CONFIG.SHEETS.CHARGES).filter(function (c) {
              return c.Charge_ID === chargeCreated.Charge_ID;
            });
            if (refreshedChgs.length > 0) chargeCreated = refreshedChgs[0];
          }
        } else if (payload.paymentAction === 'unpaid' && payload.unpaidReason) {
          var reasonNote = Validation.cleanText(payload.unpaidReason, 120);
          var combinedNotes = Validation.cleanText((attRecord.Session_Notes ? attRecord.Session_Notes + ' | ' : '') + 'Payment pending: ' + reasonNote, 400);
          attRecord = Database.updateRowById(CONFIG.SHEETS.ATTENDANCE, 'Attendance_ID', attRecord.Attendance_ID, {
            Session_Notes: combinedNotes
          });
        }
      } else if (status === 'Absent') {
        // Explicitly NEVER auto-charge an absent patient or deduct advance
        if (payload.rescheduleDate) {
          AppointmentsService.createAppointmentInternal({
            patientId: patientId,
            appointmentDate: Validation.assertValidDate(payload.rescheduleDate, 'Reschedule date'),
            appointmentType: 'Rescheduled',
            appointmentStatus: 'Scheduled',
            notes: 'Rescheduled after absence on ' + visitDate
          });
        }
      }

      Security.logAudit('Attendance', attRecord.Attendance_ID, forceNew ? 'MARK_EXTRA_SAME_DAY_PRESENT' : ('MARK_' + status.toUpperCase()),
        pt.Patient_Name + ' marked ' + status + ' on ' + visitDate + (forceNew ? ' (Critical 2nd Visit Same Day: ' + (extraReason || 'Approved') + ')' : ''), null, {
          Visit_Type: attRecord.Visit_Type,
          Session_Number: attRecord.Session_Number,
          Charge_ID: chargeCreated ? chargeCreated.Charge_ID : '',
          Advance_Applied: advanceApplied,
          Force_New_Same_Day_Session: forceNew
        });

      return {
        duplicatePrevented: false,
        attendance: Security.redactClinicalFieldsIfRestricted(ctx, attRecord),
        visitMetrics: visitMetrics,
        charge: chargeCreated,
        advanceApplied: advanceApplied,
        packageUsed: packageUsed,
        paymentRecorded: paymentRecorded,
        monthlyStatus: monthlyStatus,
        financialSummary: PaymentsService.computePatientFinancialSummary(patientId)
      };
    });
  }

  /**
   * Traceable correction of an existing attendance record.
   * Never silently overwrites: records Corrected_By, Correction_Reason, Audit_Logs,
   * reverses linked unpaid/advance charges when changing Present -> Absent/Pending,
   * and recalculates First_Visit_Date & Session_Number.
   */
  function correctAttendance(attendanceId, newStatus, correctionReason, extraFields) {
    return Database.withLock(function () {
      var extras = extraFields || {};
      var ctx = Security.requirePermission('attendance.correct');
      var status = Validation.assertEnum(newStatus, CONFIG.ENUMS.ATTENDANCE_STATUS, 'Attendance Status');
      var requestedPayMode = extras.paymentMode ? Validation.assertEnum(extras.paymentMode, CONFIG.ENUMS.PAYMENT_MODES, 'Payment Mode') : '';
      var reason = Validation.cleanText(correctionReason, 250);
      if (!reason && requestedPayMode) {
        reason = 'Updated payment method to ' + requestedPayMode;
      }
      if (!reason) {
        throw new Error('A correction reason is required when modifying historical attendance.');
      }

      var all = Database.readSheetObjects(CONFIG.SHEETS.ATTENDANCE);
      var target = null;
      for (var i = 0; i < all.length; i++) {
        if (all[i].Attendance_ID === attendanceId) {
          target = all[i];
          break;
        }
      }
      if (!target) throw new Error('Attendance record "' + attendanceId + '" not found.');

      var prevSnapshot = {
        Attendance_Status: target.Attendance_Status,
        Visit_Type: target.Visit_Type,
        Session_Number: target.Session_Number,
        Session_Notes: target.Session_Notes
      };

      var now = Validation.nowTimestampIST();
      var patch = {
        Attendance_Status: status,
        Arrival_Time: status === 'Present' ? (extras.arrivalTime || target.Arrival_Time || Validation.currentTimeIST()) : '',
        Corrected_By: ctx.email,
        Correction_Reason: reason,
        Updated_At: now
      };
      if (extras.sessionNotes !== undefined) {
        patch.Session_Notes = Validation.cleanMultilineText(extras.sessionNotes, 400);
      }
      if (extras.followupDate !== undefined) {
        patch.Followup_Date = Validation.assertOptionalDate(extras.followupDate, 'Follow-up date');
      }

      var updated = Database.updateRowById(CONFIG.SHEETS.ATTENDANCE, 'Attendance_ID', attendanceId, patch);

      if (target.Appointment_ID) {
        Database.updateRowById(CONFIG.SHEETS.APPOINTMENTS, 'Appointment_ID', target.Appointment_ID, {
          Appointment_Status: status === 'Pending' ? 'Scheduled' : status,
          Updated_At: now
        });
      }

      // If reverting from Present -> Absent/Pending, reverse auto-generated per-session charge/advance/package
      if (target.Attendance_Status === 'Present' && status !== 'Present') {
        var charges = Database.readSheetObjects(CONFIG.SHEETS.CHARGES).filter(function (c) {
          return c.Related_Attendance_ID === attendanceId && c.Charge_Status !== 'Cancelled';
        });
        for (var c = 0; c < charges.length; c++) {
          var ch = charges[c];
          var reversedAdv = PaymentsService.reverseAdvanceAllocationsForChargeInternal(ch.Charge_ID);
          var refreshed = ChargesService.recalculateChargeFromAllocations(ch.Charge_ID);
          if (Validation.toPaise(refreshed.Amount_Paid) === 0) {
            Database.updateRowById(CONFIG.SHEETS.CHARGES, 'Charge_ID', ch.Charge_ID, {
              Charge_Status: 'Cancelled',
              Remaining_Due: 0,
              Description: Validation.cleanText(ch.Description + ' [Cancelled: Attendance corrected to ' + status + ']', 200)
            });
          } else {
            // Direct cash payment was already allocated; leave charge flagged or note for manual refund
            Database.updateRowById(CONFIG.SHEETS.CHARGES, 'Charge_ID', ch.Charge_ID, {
              Description: Validation.cleanText(ch.Description + ' [Review: Attendance corrected to ' + status + '; ₹' + refreshed.Amount_Paid + ' paid]', 200)
            });
          }
          if (reversedAdv > 0) {
            Security.logAudit('Charge', ch.Charge_ID, 'REVERSE_ADVANCE', 'Reversed ₹' + reversedAdv + ' advance due to attendance correction', null, null);
          }
        }
      }

      // Allow changing Payment_Mode (e.g., Cash <-> UPI) for this attendance payment when Present
      if (requestedPayMode && status === 'Present') {
        var allChgsForMode = Database.readSheetObjects(CONFIG.SHEETS.CHARGES);
        var attChgIds = {};
        for (var mc = 0; mc < allChgsForMode.length; mc++) {
          if (allChgsForMode[mc].Related_Attendance_ID === attendanceId && allChgsForMode[mc].Charge_Status !== 'Cancelled') {
            attChgIds[allChgsForMode[mc].Charge_ID] = true;
          }
        }
        var allPays = Database.readSheetObjects(CONFIG.SHEETS.PAYMENTS);
        var matchingPays = [];
        if (extras.paymentId) {
          matchingPays = allPays.filter(function (py) {
            return py.Transaction_ID === extras.paymentId && py.Patient_ID === target.Patient_ID && py.Correction_Status !== 'Voided' && py.Transaction_Type === 'Payment';
          });
        }
        if (matchingPays.length === 0) {
          matchingPays = allPays.filter(function (py) {
            return py.Patient_ID === target.Patient_ID && py.Correction_Status !== 'Voided' && py.Transaction_Type === 'Payment' && py.Related_Charge_ID && attChgIds[py.Related_Charge_ID];
          });
        }
        if (matchingPays.length === 0 && target.Visit_Date) {
          var sameDayPays = allPays.filter(function (py) {
            return py.Patient_ID === target.Patient_ID && py.Correction_Status !== 'Voided' && py.Transaction_Type === 'Payment' && py.Transaction_Date === target.Visit_Date;
          });
          if (sameDayPays.length > 0) matchingPays = [sameDayPays[sameDayPays.length - 1]];
        }
        for (var mp = 0; mp < matchingPays.length; mp++) {
          var pyRow = matchingPays[mp];
          if (pyRow.Payment_Mode !== requestedPayMode) {
            var oldMode = pyRow.Payment_Mode;
            Database.updateRowById(CONFIG.SHEETS.PAYMENTS, 'Transaction_ID', pyRow.Transaction_ID, {
              Payment_Mode: requestedPayMode
            });
            Security.logAudit('Payment', pyRow.Transaction_ID, 'UPDATE_PAYMENT_MODE', 'Changed payment mode from ' + oldMode + ' to ' + requestedPayMode, { Payment_Mode: oldMode }, { Payment_Mode: requestedPayMode });
          }
        }
      }

      var metrics = PatientsService.recalculatePatientVisitMetrics(target.Patient_ID);
      Security.logAudit('Attendance', attendanceId, 'CORRECT_ATTENDANCE', reason, prevSnapshot, {
        Attendance_Status: status,
        Corrected_By: ctx.email,
        First_Visit_Date: metrics.firstVisitDate
      });

      var refreshedList = Database.readSheetObjects(CONFIG.SHEETS.ATTENDANCE).filter(function (x) {
        return x.Attendance_ID === attendanceId;
      });

      return {
        attendance: refreshedList.length ? refreshedList[0] : updated,
        visitMetrics: metrics,
        financialSummary: PaymentsService.computePatientFinancialSummary(target.Patient_ID)
      };
    });
  }

  /**
   * End-of-day close workflow: reviews remaining Pending appointments and marks selected/all Absent
   * only when explicitly triggered by an authorized user.
   */
  function closeDay(dateStr, action, appointmentIds, reason) {
    return Database.withLock(function () {
      Security.requirePermission('attendance.close_day');
      var date = Validation.assertValidDate(dateStr || Validation.todayIST(), 'Date');
      var board = getDailyAttendanceBoard(date);
      var pendingRows = board.rows.filter(function (r) { return r.Attendance_Status === 'Pending'; });

      if (action === 'preview') {
        return { date: date, pendingCount: pendingRows.length, pendingRows: pendingRows };
      }

      if (action === 'leave_pending') {
        return { date: date, updatedCount: 0, remainingPending: pendingRows.length };
      }

      if (action === 'mark_absent') {
        var idsSet = null;
        if (appointmentIds && appointmentIds.length > 0) {
          idsSet = {};
          for (var i = 0; i < appointmentIds.length; i++) idsSet[appointmentIds[i]] = true;
        }
        var absenceReason = Validation.cleanText(reason || 'End of day close - did not attend', 200);
        var updatedCount = 0;
        for (var j = 0; j < pendingRows.length; j++) {
          var row = pendingRows[j];
          if (idsSet && !idsSet[row.Appointment_ID] && !idsSet[row.Patient_ID]) continue;
          markAttendance({
            patientId: row.Patient_ID,
            appointmentId: row.Appointment_ID,
            attendanceId: row.Attendance_ID,
            visitDate: date,
            status: 'Absent',
            absenceReason: absenceReason,
            isUpdatingPending: true
          });
          updatedCount++;
        }
        return {
          date: date,
          updatedCount: updatedCount,
          board: getDailyAttendanceBoard(date)
        };
      }

      throw new Error('Invalid Close Day action.');
    });
  }

  /**
   * Builds complete End-of-Day Summary for a date, optionally auto-closing
   * remaining Pending appointments as Absent once the daily cutoff time (default 20:00 IST) passes.
   */
  function getEndOfDaySummary(dateStr, options) {
    Security.requirePermission('attendance.read');
    var date = Validation.assertValidDate(dateStr || Validation.todayIST(), 'Date');
    var today = Validation.todayIST();
    var nowTime = Validation.currentTimeIST().slice(0, 5);
    var cutoffTime = SettingsService.getCachedSetting('day_close_cutoff_time', '20:00');
    var autoCloseEnabled = SettingsService.getCachedSetting('auto_close_day_enabled', 'true') === 'true';
    var cutoffPassed = (date < today) || (date === today && nowTime >= cutoffTime);
    var autoClosedCount = 0;

    if (options && options.autoCloseIfPastCutoff && autoCloseEnabled && cutoffPassed) {
      var preBoard = getDailyAttendanceBoard(date);
      if (preBoard.summary.pending > 0) {
        var closedRes = closeDay(date, 'mark_absent', [], 'Auto-marked Absent after ' + cutoffTime + ' cutoff');
        autoClosedCount = closedRes.updatedCount || 0;
      }
    }

    var board = getDailyAttendanceBoard(date);
    var patients = Database.readSheetObjects(CONFIG.SHEETS.PATIENTS);
    var ptMap = {};
    var registeredPatients = [];
    for (var i = 0; i < patients.length; i++) {
      var pt = patients[i];
      ptMap[pt.Patient_ID] = pt;
      if (pt.Registration_Date === date) {
        registeredPatients.push({
          Patient_ID: pt.Patient_ID,
          Patient_Name: pt.Patient_Name,
          Phone_Number: pt.Phone_Number || '',
          Primary_Reason: pt.Primary_Reason || '',
          Patient_Status: pt.Patient_Status || 'Active',
          Fee_Type: pt.Fee_Type || '',
          Agreed_Fee: pt.Agreed_Fee || 0,
          Registration_Date: pt.Registration_Date
        });
      }
    }

    var allDayMap = {};
    var presentPatients = [];
    var absentPatients = [];
    var pendingPatients = [];
    for (var r = 0; r < board.rows.length; r++) {
      var row = board.rows[r];
      var fullPt = ptMap[row.Patient_ID] || {};
      var enriched = {
        Patient_ID: row.Patient_ID,
        Patient_Name: row.Patient_Name,
        Phone_Number: row.Phone_Number || fullPt.Phone_Number || '',
        Patient_Status: fullPt.Patient_Status || 'Active',
        Primary_Reason: fullPt.Primary_Reason || '',
        Attendance_ID: row.Attendance_ID || '',
        Appointment_ID: row.Appointment_ID || '',
        Attendance_Status: row.Attendance_Status,
        Visit_Type: row.Visit_Type,
        Session_Number: row.Session_Number || '',
        Arrival_Time: row.Arrival_Time || '',
        Session_Notes: row.Session_Notes || '',
        Payment_Badge: row.Payment_Badge || '',
        Outstanding_Dues: row.Outstanding_Dues || 0,
        Registered_Today: fullPt.Registration_Date === date
      };
      allDayMap[row.Patient_ID] = enriched;
      if (row.Attendance_Status === 'Present') presentPatients.push(enriched);
      else if (row.Attendance_Status === 'Absent') absentPatients.push(enriched);
      else pendingPatients.push(enriched);
    }

    for (var rp = 0; rp < registeredPatients.length; rp++) {
      var reg = registeredPatients[rp];
      if (!allDayMap[reg.Patient_ID]) {
        allDayMap[reg.Patient_ID] = {
          Patient_ID: reg.Patient_ID,
          Patient_Name: reg.Patient_Name,
          Phone_Number: reg.Phone_Number,
          Patient_Status: reg.Patient_Status,
          Primary_Reason: reg.Primary_Reason,
          Attendance_Status: 'Registered Only',
          Visit_Type: 'Registered',
          Session_Number: '',
          Arrival_Time: '',
          Session_Notes: 'Registered on ' + date + ' (no visit scheduled today)',
          Payment_Badge: '',
          Outstanding_Dues: 0,
          Registered_Today: true
        };
      }
    }

    var allDayPatients = Object.keys(allDayMap).map(function (id) { return allDayMap[id]; });
    var payments = Database.readSheetObjects(CONFIG.SHEETS.PAYMENTS);
    var totalCollectedP = 0, cashP = 0, upiP = 0, cardP = 0, otherP = 0;
    for (var p = 0; p < payments.length; p++) {
      var tx = payments[p];
      if (tx.Correction_Status === 'Voided' || tx.Transaction_Date !== date) continue;
      if (tx.Transaction_Type !== 'Payment' && tx.Transaction_Type !== 'Advance Deposit') continue;
      var amtP = Validation.toPaise(tx.Amount);
      totalCollectedP += amtP;
      if (tx.Payment_Mode === 'Cash') cashP += amtP;
      else if (tx.Payment_Mode === 'UPI') upiP += amtP;
      else if (tx.Payment_Mode === 'Card') cardP += amtP;
      else otherP += amtP;
    }

    return {
      date: date,
      cutoffTime: cutoffTime,
      autoCloseEnabled: autoCloseEnabled,
      cutoffPassed: cutoffPassed,
      autoClosedCount: autoClosedCount,
      counts: {
        registeredToday: registeredPatients.length,
        totalPatients: allDayPatients.length,
        totalScheduled: board.summary.totalScheduled,
        present: presentPatients.length,
        absent: absentPatients.length,
        pending: pendingPatients.length
      },
      financials: {
        totalCollected: Validation.fromPaise(totalCollectedP),
        cash: Validation.fromPaise(cashP),
        upi: Validation.fromPaise(upiP),
        card: Validation.fromPaise(cardP),
        other: Validation.fromPaise(otherP)
      },
      registeredPatients: registeredPatients,
      presentPatients: presentPatients,
      absentPatients: absentPatients,
      pendingPatients: pendingPatients,
      allDayPatients: allDayPatients
    };
  }

  /**
   * Daily automated trigger entry point (optional 8 PM / 9 PM Apps Script trigger)
   * so pending appointments auto-close even if no browser tab is open.
   */
  function runScheduledAutoCloseDay() {
    if (!Database.isConfigured()) return { skipped: true };
    var enabled = SettingsService.getCachedSetting('auto_close_day_enabled', 'true') === 'true';
    if (!enabled) return { skipped: true, reason: 'Disabled in Settings' };
    return getEndOfDaySummary(Validation.todayIST(), { autoCloseIfPastCutoff: true });
  }

  /**
   * Removes accidental duplicate same-day Present attendance entries (along with their
   * linked duplicate charge, allocation, payment & walk-in appointment) when
   * allow_multiple_sessions_per_day is disabled, keeping the earliest visit.
   */
  function cleanupDuplicateAttendance(dateStr) {
    return Database.withLock(function () {
      Security.requirePermission('attendance.correct');
      var allowMultiple = SettingsService.getCachedSetting('allow_multiple_sessions_per_day', 'false') === 'true';
      if (allowMultiple) {
        throw new Error('Cleanup skipped because "Allow multiple sessions per day" is enabled in Settings.');
      }
      var date = Validation.assertValidDate(dateStr || Validation.todayIST(), 'Date');
      var attendanceAll = Database.readSheetObjects(CONFIG.SHEETS.ATTENDANCE);
      var chargesAll = Database.readSheetObjects(CONFIG.SHEETS.CHARGES);
      var allocationsAll = Database.readSheetObjects(CONFIG.SHEETS.ALLOCATIONS);
      var paymentsAll = Database.readSheetObjects(CONFIG.SHEETS.PAYMENTS);

      var byPt = {};
      for (var i = 0; i < attendanceAll.length; i++) {
        var a = attendanceAll[i];
        if (a.Visit_Date === date && a.Attendance_Status === 'Present' && !isExtraSameDayRow_(a)) {
          if (!byPt[a.Patient_ID]) byPt[a.Patient_ID] = [];
          byPt[a.Patient_ID].push(a);
        }
      }

      var cleanedPatients = [];
      var removedAttendanceCount = 0;
      var removedPaymentPaise = 0;

      for (var pid in byPt) {
        if (!byPt.hasOwnProperty(pid) || byPt[pid].length <= 1) continue;
        var list = byPt[pid].slice().sort(function (x, y) {
          if ((x.Arrival_Time || '') !== (y.Arrival_Time || '')) {
            return (x.Arrival_Time || '') < (y.Arrival_Time || '') ? -1 : 1;
          }
          return String(x.Attendance_ID) < String(y.Attendance_ID) ? -1 : 1;
        });
        var keepAtt = list[0];
        var ptRec = PatientsService.getPatientByIdOrThrow(pid);
        var ptRemovedCount = 0;
        var ptRemovedPaise = 0;

        for (var k = 1; k < list.length; k++) {
          var dupAtt = list[k];
          Database.deleteRowsByColumn(CONFIG.SHEETS.TREATMENT_RECORDS, 'Attendance_ID', dupAtt.Attendance_ID);

          var dupCharges = chargesAll.filter(function (ch) {
            return ch.Related_Attendance_ID === dupAtt.Attendance_ID;
          });
          var txIdsToDelete = {};
          for (var ci = 0; ci < dupCharges.length; ci++) {
            var chg = dupCharges[ci];
            for (var ai = 0; ai < allocationsAll.length; ai++) {
              if (allocationsAll[ai].Charge_ID === chg.Charge_ID && allocationsAll[ai].Transaction_ID) {
                txIdsToDelete[allocationsAll[ai].Transaction_ID] = true;
              }
            }
            for (var pi = 0; pi < paymentsAll.length; pi++) {
              if (paymentsAll[pi].Related_Charge_ID === chg.Charge_ID && paymentsAll[pi].Transaction_ID) {
                txIdsToDelete[paymentsAll[pi].Transaction_ID] = true;
              }
            }
            Database.deleteRowsByColumn(CONFIG.SHEETS.ALLOCATIONS, 'Charge_ID', chg.Charge_ID);
            Database.deleteRowsByColumn(CONFIG.SHEETS.CHARGES, 'Charge_ID', chg.Charge_ID);
          }

          for (var txId in txIdsToDelete) {
            if (!txIdsToDelete.hasOwnProperty(txId)) continue;
            var matchedTx = paymentsAll.filter(function (py) { return py.Transaction_ID === txId; })[0];
            if (matchedTx && matchedTx.Correction_Status !== 'Voided' &&
                (matchedTx.Transaction_Type === 'Payment' || matchedTx.Transaction_Type === 'Advance Deposit')) {
              ptRemovedPaise += Validation.toPaise(matchedTx.Amount);
            }
            Database.deleteRowsByColumn(CONFIG.SHEETS.ALLOCATIONS, 'Transaction_ID', txId);
            Database.deleteRowsByColumn(CONFIG.SHEETS.PAYMENTS, 'Transaction_ID', txId);
          }

          if (dupAtt.Appointment_ID && dupAtt.Appointment_ID !== keepAtt.Appointment_ID) {
            Database.deleteRowsByColumn(CONFIG.SHEETS.APPOINTMENTS, 'Appointment_ID', dupAtt.Appointment_ID);
          }
          Database.deleteRowsByColumn(CONFIG.SHEETS.ATTENDANCE, 'Attendance_ID', dupAtt.Attendance_ID);
          ptRemovedCount++;
          removedAttendanceCount++;
          Security.logAudit('Attendance', dupAtt.Attendance_ID, 'CLEANUP_DUPLICATE_PRESENT',
            'Removed duplicate Present entry (' + (dupAtt.Arrival_Time || '') + ') for ' + ptRec.Patient_Name + ' on ' + date,
            dupAtt, { keptAttendanceId: keepAtt.Attendance_ID });
        }

        PatientsService.recalculatePatientVisitMetrics(pid);
        removedPaymentPaise += ptRemovedPaise;
        cleanedPatients.push({
          patientId: pid,
          patientName: ptRec.Patient_Name,
          removedCount: ptRemovedCount,
          removedAmount: Validation.fromPaise(ptRemovedPaise)
        });
      }

      return {
        date: date,
        cleanedPatients: cleanedPatients,
        removedAttendanceCount: removedAttendanceCount,
        removedPaymentTotal: Validation.fromPaise(removedPaymentPaise)
      };
    });
  }

  return {
    getDailyAttendanceBoard: getDailyAttendanceBoard,
    getAttendanceBillingPreview: getAttendanceBillingPreview,
    markAttendance: markAttendance,
    correctAttendance: correctAttendance,
    closeDay: closeDay,
    getEndOfDaySummary: getEndOfDaySummary,
    cleanupDuplicateAttendance: cleanupDuplicateAttendance,
    runScheduledAutoCloseDay: runScheduledAutoCloseDay
  };
})();

function runDailyAutoCloseDayTrigger() {
  return AttendanceService.runScheduledAutoCloseDay();
}
