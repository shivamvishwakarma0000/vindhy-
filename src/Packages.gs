/**
 * Packages.gs
 * Session package management (e.g., 10-session package) and package session consumption/restoration.
 */

var PackagesService = (function () {
  function getPatientPackages(patientId) {
    var rows = Database.readSheetObjects(CONFIG.SHEETS.PACKAGES);
    return rows.filter(function (p) {
      return p.Patient_ID === patientId;
    });
  }

  function findActiveEligiblePackage(patientId, visitDateStr) {
    var packages = getPatientPackages(patientId);
    var refDate = visitDateStr || Validation.todayIST();
    for (var i = packages.length - 1; i >= 0; i--) {
      var pkg = packages[i];
      var remaining = Number(pkg.Sessions_Remaining || 0);
      if (pkg.Package_Status === 'Active' && remaining > 0) {
        if (pkg.Expiry_Date && pkg.Expiry_Date < refDate) {
          continue;
        }
        return pkg;
      }
    }
    return null;
  }

  function formatPkgDateDDMMYYYY_(dStr) {
    var m = String(dStr || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? (m[3] + '/' + m[2] + '/' + m[1]) : String(dStr || '');
  }

  function formatPkgMoney_(amt) {
    var n = Number(amt || 0);
    if (!isFinite(n)) n = 0;
    return '₹' + Math.round(n).toLocaleString('en-IN');
  }

  function findLinkedPackageForChargeInternal_(ch, ptPackages) {
    if (!ch || !ptPackages || !ptPackages.length) return null;
    var desc = String(ch.Description || '');
    var chNetP = Validation.toPaise(ch.Net_Amount || 0);
    for (var i = 0; i < ptPackages.length; i++) {
      var pk = ptPackages[i];
      if (!pk || pk.Package_Status === 'Cancelled') continue;
      var pidStr = String(pk.Package_ID || '');
      if ((pidStr && desc.indexOf('[' + pidStr + ']') !== -1) ||
          (ch.Charge_Type === 'Package' && String(pk.Start_Date || '') === String(ch.Charge_Date || '') && Validation.toPaise(pk.Package_Amount || 0) === chNetP)) {
        return pk;
      }
    }
    return null;
  }

  function getChargeAccruedBreakdown(ch, ptPackages) {
    if (!ch || ch.Charge_Status === 'Cancelled') {
      return { effectiveDuePaise: 0, fullBalancePaise: 0, accruedGrossPaise: 0, perDayRatePaise: 0, usedSessions: 0, totalSessions: 0, isAccruedPackage: false, pkg: null };
    }
    var netP = Validation.toPaise(ch.Net_Amount || 0);
    var paidP = Validation.toPaise(ch.Amount_Paid || 0);
    var rawRemP = Math.max(0, netP - paidP);
    if (ch.Remaining_Due !== undefined && ch.Remaining_Due !== '') {
      rawRemP = Math.max(0, Math.min(rawRemP, Validation.toPaise(ch.Remaining_Due)));
      if (rawRemP === 0 && paidP < netP && netP > 0) rawRemP = Math.max(0, netP - paidP);
    }
    if (ch.Charge_Type !== 'Package') {
      return { effectiveDuePaise: rawRemP, fullBalancePaise: rawRemP, accruedGrossPaise: netP, perDayRatePaise: netP, usedSessions: 1, totalSessions: 1, isAccruedPackage: false, pkg: null };
    }
    var pkg = findLinkedPackageForChargeInternal_(ch, ptPackages);
    var tot = pkg ? Number(pkg.Total_Sessions || 0) : 0;
    if (!pkg || tot <= 0) {
      return { effectiveDuePaise: rawRemP, fullBalancePaise: rawRemP, accruedGrossPaise: netP, perDayRatePaise: netP, usedSessions: 1, totalSessions: 1, isAccruedPackage: false, pkg: pkg };
    }
    var used = Math.max(0, Number(pkg.Sessions_Used || 0));
    var isCompleted = pkg.Package_Status === 'Completed' || used >= tot;
    var accruedGrossPaise = isCompleted ? netP : Math.min(netP, Math.round((netP * used) / tot));
    var effDueP = Math.min(rawRemP, Math.max(0, accruedGrossPaise - paidP));
    return {
      effectiveDuePaise: effDueP,
      fullBalancePaise: rawRemP,
      accruedGrossPaise: accruedGrossPaise,
      perDayRatePaise: Math.round(netP / tot),
      usedSessions: Math.min(tot, used),
      totalSessions: tot,
      isAccruedPackage: !isCompleted,
      pkg: pkg
    };
  }

  function getPackageBillingInfo(pkg, ptCharges) {
    if (!pkg) return null;
    var amtP = Validation.toPaise(pkg.Package_Amount || 0);
    var paidP = Validation.toPaise(pkg.Amount_Paid || 0);
    var balP = Math.max(0, amtP - paidP);
    if (pkg.Balance_Amount !== undefined && pkg.Balance_Amount !== '') {
      balP = Math.max(0, Validation.toPaise(pkg.Balance_Amount));
    }

    if (ptCharges && ptCharges.length > 0) {
      var pkgIdStr = String(pkg.Package_ID || '');
      var linkedChg = null;
      var anyTaggedPkgCharge = false;
      for (var c0 = 0; c0 < ptCharges.length; c0++) {
        var ch0 = ptCharges[c0];
        if (!ch0 || ch0.Charge_Status === 'Cancelled') continue;
        var desc0 = String(ch0.Description || '');
        if (/\[PKG[^\]]+\]/i.test(desc0)) anyTaggedPkgCharge = true;
        if (pkgIdStr && desc0.indexOf('[' + pkgIdStr + ']') !== -1) {
          linkedChg = ch0;
          break;
        }
      }
      if (!linkedChg && !anyTaggedPkgCharge) {
        for (var c1 = 0; c1 < ptCharges.length; c1++) {
          var ch1 = ptCharges[c1];
          if (!ch1 || ch1.Charge_Status === 'Cancelled') continue;
          if (ch1.Charge_Type === 'Package' && String(ch1.Charge_Date || '') === String(pkg.Start_Date || '') && Validation.toPaise(ch1.Net_Amount || 0) === amtP) {
            linkedChg = ch1;
            break;
          }
        }
      }
      if (linkedChg) {
        paidP = Validation.toPaise(linkedChg.Amount_Paid || 0);
        balP = Math.max(0, Validation.toPaise(linkedChg.Remaining_Due || 0));
      }
    }

    var notesLower = String(pkg.Notes || '').toLowerCase();
    var isPostpaid = notesLower.indexOf('postpaid') !== -1 || (paidP === 0 && balP > 0);
    var billingMode = isPostpaid ? 'Postpaid' : 'Prepaid';
    var tot = Number(pkg.Total_Sessions || 0);
    var used = Math.max(0, Number(pkg.Sessions_Used || 0));
    var rem = (pkg.Sessions_Remaining !== undefined && pkg.Sessions_Remaining !== '')
      ? Math.max(0, Number(pkg.Sessions_Remaining || 0))
      : Math.max(0, tot - used);
    var isCompleted = pkg.Package_Status === 'Completed' || (tot > 0 && used >= tot);
    var perDayRateP = tot > 0 ? Math.round(amtP / tot) : amtP;
    var accruedGrossP = (tot > 0 && !isCompleted) ? Math.min(amtP, Math.round((amtP * used) / tot)) : amtP;
    var accruedDueP = balP <= 0 ? 0 : Math.min(balP, Math.max(0, accruedGrossP - paidP));
    var paymentStatus = balP <= 0 ? 'Paid' : (isPostpaid && !isCompleted ? ('Accrued Due: ' + formatPkgMoney_(Validation.fromPaise(accruedDueP))) : (paidP > 0 ? 'Partially Paid' : 'Unpaid'));
    var leftLabel = rem + (tot > 0 ? '/' + tot : '') + ' left';
    var startDisplay = formatPkgDateDDMMYYYY_(pkg.Start_Date);
    var expDisplay = pkg.Expiry_Date ? formatPkgDateDDMMYYYY_(pkg.Expiry_Date) : '';
    var pkgAmtNum = Validation.fromPaise(amtP);
    var cycleTitle = tot === 15 ? '15-Day Package' : (tot === 30 ? '30-Day Package' : (tot > 0 ? (tot + '-Session Package') : (pkg.Package_Name || 'Package')));
    var packageCycleLabel = cycleTitle + ' (' + billingMode + ')';
    var detailedBadge = 'Package ' + billingMode + ' • ' + formatPkgMoney_(pkgAmtNum) +
      (startDisplay ? ' • From ' + startDisplay : '') +
      ' • ' + (balP <= 0 ? 'Paid' : (isPostpaid && !isCompleted ? ('Accrued Due ' + formatPkgMoney_(Validation.fromPaise(accruedDueP))) : (paymentStatus + ' ' + formatPkgMoney_(Validation.fromPaise(balP))))) +
      ' (' + leftLabel + ')';
    return {
      billingMode: billingMode,
      packageCycleLabel: packageCycleLabel,
      paymentStatus: paymentStatus,
      isPaid: balP <= 0,
      isPostpaid: isPostpaid,
      packageAmount: pkgAmtNum,
      amountPaid: Validation.fromPaise(paidP),
      perDayRate: Validation.fromPaise(perDayRateP),
      accruedGross: Validation.fromPaise(accruedGrossP),
      accruedDue: Validation.fromPaise(accruedDueP),
      sessionsUsed: used,
      remainingSessions: rem,
      totalSessions: tot,
      startDate: pkg.Start_Date || '',
      expiryDate: pkg.Expiry_Date || '',
      startDisplay: startDisplay,
      expiryDisplay: expDisplay,
      balanceDue: Validation.fromPaise(balP),
      detailedBadge: detailedBadge
    };
  }

  function syncPatientPlanForActivePackageInternal_(patientId, pkgRecord, preloadedPatients) {
    if (!patientId || !pkgRecord || pkgRecord.Package_Status !== 'Active') return false;
    var pts = preloadedPatients || Database.readSheetObjects(CONFIG.SHEETS.PATIENTS);
    var pt = null;
    for (var i = 0; i < pts.length; i++) {
      if (pts[i].Patient_ID === patientId) { pt = pts[i]; break; }
    }
    if (!pt) return false;
    var pkgAmt = Validation.roundMoney(pkgRecord.Package_Amount || 0);
    var curFeeP = Validation.toPaise(pt.Agreed_Fee || 0);
    var pkgAmtP = Validation.toPaise(pkgAmt);
    if (pt.Fee_Type === 'Per-session' || (pt.Fee_Type === 'Advance/Package' && curFeeP !== pkgAmtP)) {
      Database.updateRowById(CONFIG.SHEETS.PATIENTS, 'Patient_ID', patientId, {
        Fee_Type: 'Advance/Package',
        Agreed_Fee: pkgAmt
      });
      pt.Fee_Type = 'Advance/Package';
      pt.Agreed_Fee = pkgAmt;
      return true;
    }
    return false;
  }

  function reconcilePackageCoverageInternal_(pkgRecord, preloadedCharges, preloadedAttendance, allowMultiple, preloadedPatients) {
    if (!pkgRecord || !pkgRecord.Package_ID || !pkgRecord.Patient_ID || !pkgRecord.Start_Date) return false;
    var pid = pkgRecord.Patient_ID;
    var startDate = String(pkgRecord.Start_Date);
    var expDate = String(pkgRecord.Expiry_Date || '');
    var pkgId = pkgRecord.Package_ID;
    var changed = false;

    if (syncPatientPlanForActivePackageInternal_(pid, pkgRecord, preloadedPatients)) {
      changed = true;
    }

    var charges = preloadedCharges || Database.readSheetObjects(CONFIG.SHEETS.CHARGES);
    var amtP = Validation.toPaise(pkgRecord.Package_Amount || 0);
    for (var i = 0; i < charges.length; i++) {
      var ch = charges[i];
      if (ch.Patient_ID !== pid || ch.Charge_Status === 'Cancelled') continue;
      // Sync linked Package charge balance/paid back to Package row if out of sync
      if ((String(ch.Description || '').indexOf('[' + pkgId + ']') !== -1 ||
          (ch.Charge_Type === 'Package' && ch.Charge_Date === startDate && Validation.toPaise(ch.Net_Amount || 0) === amtP))) {
        var chPaidP = Validation.toPaise(ch.Amount_Paid || 0);
        var chRemP = Validation.toPaise(ch.Remaining_Due || 0);
        if (chPaidP !== Validation.toPaise(pkgRecord.Amount_Paid || 0) || chRemP !== Validation.toPaise(pkgRecord.Balance_Amount || 0)) {
          var pkgPatch = {
            Amount_Paid: Validation.fromPaise(chPaidP),
            Balance_Amount: Validation.fromPaise(chRemP)
          };
          if (chPaidP === 0 && chRemP > 0 && String(pkgRecord.Notes || '').toLowerCase().indexOf('prepaid') !== -1) {
            pkgPatch.Notes = String(pkgRecord.Notes).replace(/\[?Prepaid\]?/ig, '[Postpaid]');
            pkgRecord.Notes = pkgPatch.Notes;
          }
          Database.updateRowById(CONFIG.SHEETS.PACKAGES, 'Package_ID', pkgId, pkgPatch);
          pkgRecord.Amount_Paid = pkgPatch.Amount_Paid;
          pkgRecord.Balance_Amount = pkgPatch.Balance_Amount;
          changed = true;
        }
        continue;
      }
      if (ch.Charge_Type !== 'Per-session') continue;
      if (!ch.Charge_Date || ch.Charge_Date < startDate || (expDate && ch.Charge_Date > expDate)) continue;
      var paidP = Validation.toPaise(ch.Amount_Paid || 0);
      var remP = Validation.toPaise(ch.Remaining_Due || 0);
      if (paidP === 0) {
        var newDescZero = Validation.cleanText((ch.Description || 'Session') + ' [Covered by Package ' + pkgId + ']', 200);
        Database.updateRowById(CONFIG.SHEETS.CHARGES, 'Charge_ID', ch.Charge_ID, {
          Net_Amount: 0,
          Remaining_Due: 0,
          Charge_Status: 'Cancelled',
          Description: newDescZero
        });
        ch.Net_Amount = 0;
        ch.Remaining_Due = 0;
        ch.Charge_Status = 'Cancelled';
        ch.Description = newDescZero;
        changed = true;
      } else if (remP > 0) {
        var paidMoney = Validation.fromPaise(paidP);
        var newDescPart = Validation.cleanText((ch.Description || 'Session') + ' [Due covered by Package ' + pkgId + ']', 200);
        Database.updateRowById(CONFIG.SHEETS.CHARGES, 'Charge_ID', ch.Charge_ID, {
          Net_Amount: paidMoney,
          Remaining_Due: 0,
          Charge_Status: 'Paid',
          Description: newDescPart
        });
        ch.Net_Amount = paidMoney;
        ch.Remaining_Due = 0;
        ch.Charge_Status = 'Paid';
        ch.Description = newDescPart;
        changed = true;
      }
    }

    // Also count Present attendance visits already inside [Start_Date .. Expiry_Date]
    var billedSeparatelyAttIds = {};
    for (var bc = 0; bc < charges.length; bc++) {
      var bCh = charges[bc];
      if (!bCh || bCh.Charge_Status === 'Cancelled' || !bCh.Related_Attendance_ID) continue;
      var bDesc = String(bCh.Description || '');
      if (bDesc.indexOf('[Covered by Package') === -1 && bDesc.indexOf('[Due covered by Package') === -1) {
        billedSeparatelyAttIds[bCh.Related_Attendance_ID] = true;
      }
    }
    var atts = preloadedAttendance || Database.readSheetObjects(CONFIG.SHEETS.ATTENDANCE);
    var presentDateSet = {};
    var presentCount = 0;
    for (var a = 0; a < atts.length; a++) {
      var att = atts[a];
      if (att.Patient_ID !== pid || att.Attendance_Status !== 'Present') continue;
      if (!att.Visit_Date || att.Visit_Date < startDate || (expDate && att.Visit_Date > expDate)) continue;
      var isExtraSameDay = String(att.Session_Notes || '').indexOf('[2nd Visit Same Day') !== -1;
      if (isExtraSameDay && billedSeparatelyAttIds[att.Attendance_ID]) {
        continue;
      }
      if (allowMultiple || isExtraSameDay) {
        presentCount++;
      } else if (!presentDateSet[att.Visit_Date]) {
        presentDateSet[att.Visit_Date] = true;
        presentCount++;
      }
    }
    var totalSess = Number(pkgRecord.Total_Sessions || 0);
    var curUsed = Number(pkgRecord.Sessions_Used || 0);
    var targetUsed = Math.min(totalSess, presentCount);
    if (totalSess > 0 && targetUsed > curUsed) {
      var targetRem = Math.max(0, totalSess - targetUsed);
      var targetStatus = targetRem === 0 ? 'Completed' : (pkgRecord.Package_Status || 'Active');
      Database.updateRowById(CONFIG.SHEETS.PACKAGES, 'Package_ID', pkgId, {
        Sessions_Used: targetUsed,
        Sessions_Remaining: targetRem,
        Package_Status: targetStatus
      });
      pkgRecord.Sessions_Used = targetUsed;
      pkgRecord.Sessions_Remaining = targetRem;
      pkgRecord.Package_Status = targetStatus;
      changed = true;
    }
    return changed;
  }

  function reconcileAllActivePackageOverlaps(preloadedPkgs, preloadedChgs, preloadedAtts, allowMultiple, preloadedPatients) {
    var pkgs = preloadedPkgs || Database.readSheetObjects(CONFIG.SHEETS.PACKAGES);
    if (!pkgs || pkgs.length === 0) return false;
    var chgs = preloadedChgs || Database.readSheetObjects(CONFIG.SHEETS.CHARGES);
    var atts = preloadedAtts || Database.readSheetObjects(CONFIG.SHEETS.ATTENDANCE);
    var pts = preloadedPatients || Database.readSheetObjects(CONFIG.SHEETS.PATIENTS);
    var anyChanged = false;
    for (var i = 0; i < pkgs.length; i++) {
      var pkg = pkgs[i];
      if (pkg.Package_Status !== 'Active') continue;
      if (reconcilePackageCoverageInternal_(pkg, chgs, atts, allowMultiple, pts)) {
        anyChanged = true;
      }
    }
    return anyChanged;
  }

  function createSessionPackageInternal(payload, ctxOverride) {
    var ctx = ctxOverride || Security.getCurrentContext();
    var patientId = Validation.cleanText(payload.patientId, 30);
    if (!patientId) throw new Error('Patient ID is required.');

    // Enforce single active package rule per patient (prevent duplicate/accidental multi-package assignment)
    var existingPtPkgs = getPatientPackages(patientId);
    var idempKey = Validation.cleanText(payload.idempotencyKey || '', 80);
    if (idempKey) {
      for (var ik = 0; ik < existingPtPkgs.length; ik++) {
        if (String(existingPtPkgs[ik].Notes || '').indexOf('[KEY:' + idempKey + ']') !== -1) {
          return { pkg: existingPtPkgs[ik], charge: null, billingInfo: getPackageBillingInfo(existingPtPkgs[ik]) };
        }
      }
    }
    var activeExisting = null;
    for (var ep = 0; ep < existingPtPkgs.length; ep++) {
      var ePkg = existingPtPkgs[ep];
      if (ePkg.Package_Status === 'Active' && Number(ePkg.Sessions_Remaining || 0) > 0) {
        activeExisting = ePkg;
        break;
      }
    }
    if (activeExisting) {
      throw new Error('Patient already has an active package (' + activeExisting.Package_ID + ': ' + activeExisting.Package_Name + ', ' + activeExisting.Sessions_Remaining + ' left). Edit or delete the existing active package first instead of adding another.');
    }

    var durationDays = parseInt(payload.durationDays || payload.packageDays || 0, 10);
    var defaultName = durationDays === 30
      ? '30-Day Monthly Physiotherapy Package'
      : (durationDays > 0 ? durationDays + '-Day Physiotherapy Package' : 'Physiotherapy Session Package');
    var packageName = Validation.cleanText(payload.packageName || defaultName, 100);
    var startDate = Validation.assertValidDate(payload.startDate || Validation.todayIST(), 'Start date');
    var expiryDate = Validation.assertOptionalDate(payload.expiryDate, 'Expiry date');
    if (!expiryDate && durationDays > 0) {
      expiryDate = Validation.addDaysIST(startDate, durationDays - 1);
    }
    if (expiryDate && expiryDate < startDate) {
      throw new Error('Package expiry date cannot be earlier than start date.');
    }

    var totalSessions = parseInt(payload.totalSessions || (durationDays > 0 ? durationDays : 0), 10);
    if (isNaN(totalSessions) || totalSessions <= 0) {
      throw new Error('Total sessions must be a positive whole number.');
    }

    var billingMode = String(payload.packageBillingMode || payload.paymentTiming || '').toLowerCase() === 'postpaid'
      ? 'Postpaid'
      : 'Prepaid';
    var packageAmount = Validation.assertNonNegativeMoney(payload.packageAmount, 'Package amount');
    var rawPaidNow = billingMode === 'Postpaid'
      ? (payload.amountPaidNow !== undefined && payload.amountPaidNow !== '' ? payload.amountPaidNow : 0)
      : (payload.amountPaidNow !== undefined && payload.amountPaidNow !== '' ? payload.amountPaidNow : packageAmount);
    var amountPaidNow = billingMode === 'Postpaid'
      ? 0
      : Validation.assertNonNegativeMoney(rawPaidNow, 'Amount paid');

    if (Validation.toPaise(amountPaidNow) > Validation.toPaise(packageAmount)) {
      throw new Error('Initial payment cannot exceed the package amount.');
    }

    var packageId = Database.generateNextId('PKG', CONFIG.SHEETS.PACKAGES, 'Package_ID', 5);
    var balancePaise = Validation.toPaise(packageAmount) - Validation.toPaise(amountPaidNow);
    var baseNote = Validation.cleanText(payload.notes || '', 200);
    var tag = '[' + billingMode + ']';
    var finalNotes = baseNote.toLowerCase().indexOf(tag.toLowerCase()) !== -1
      ? baseNote
      : Validation.cleanText(tag + (baseNote ? ' ' + baseNote : (billingMode === 'Postpaid' ? ' Pay after cycle (Postpaid)' : ' Paid upfront (Prepaid)')), 250);

    var pkgRecord = {
      Package_ID: packageId,
      Patient_ID: patientId,
      Package_Name: packageName,
      Start_Date: startDate,
      Expiry_Date: expiryDate,
      Total_Sessions: totalSessions,
      Sessions_Used: 0,
      Sessions_Remaining: totalSessions,
      Package_Amount: packageAmount,
      Amount_Paid: amountPaidNow,
      Balance_Amount: Validation.fromPaise(balancePaise),
      Package_Status: 'Active',
      Notes: finalNotes
    };

    Database.appendRowObject(CONFIG.SHEETS.PACKAGES, pkgRecord);

    // Create corresponding Package charge so dues & payments stay 100% reconciled
    var chargeRes = null;
    if (Validation.toPaise(packageAmount) > 0) {
      chargeRes = ChargesService.createCharge({
        patientId: patientId,
        chargeDate: startDate,
        chargeType: 'Package',
        description: packageName + ' (' + totalSessions + ' days/sessions, ' + billingMode + ') [' + packageId + ']',
        grossAmount: packageAmount,
        discount: 0
      });

      if (Validation.toPaise(amountPaidNow) > 0) {
        PaymentsService.recordPaymentInternal({
          patientId: patientId,
          transactionDate: startDate,
          transactionType: 'Payment',
          amount: amountPaidNow,
          paymentMode: payload.paymentMode || 'Cash',
          relatedChargeId: chargeRes.charge.Charge_ID,
          notes: 'Package payment (' + billingMode + ') for ' + packageId,
          idempotencyKey: payload.idempotencyKey || ('PKG_' + packageId + '_INIT')
        });
        var refreshedPkgChg = Database.readSheetObjects(CONFIG.SHEETS.CHARGES).filter(function (c) {
          return c.Charge_ID === chargeRes.charge.Charge_ID;
        });
        if (refreshedPkgChg.length > 0) chargeRes.charge = refreshedPkgChg[0];
        var refreshedPkg = Database.readSheetObjects(CONFIG.SHEETS.PACKAGES).filter(function (p) {
          return p.Package_ID === packageId;
        });
        if (refreshedPkg.length > 0) pkgRecord = refreshedPkg[0];
      }
    }

    var allowMult = SettingsService.getCachedSetting('allow_multiple_sessions_per_day', 'false') === 'true';
    reconcilePackageCoverageInternal_(pkgRecord, null, null, allowMult);

    Security.logAudit('Package', packageId, 'CREATE_PACKAGE', 'Created ' + billingMode + ' package for ' + patientId, null, pkgRecord);
    return { pkg: pkgRecord, charge: chargeRes ? chargeRes.charge : null, billingInfo: getPackageBillingInfo(pkgRecord, chargeRes && chargeRes.charge ? [chargeRes.charge] : null) };
  }

  function createSessionPackage(payload) {
    return Database.withLock(function () {
      var ctx = Security.requirePermission('package.write');
      return createSessionPackageInternal(payload, ctx);
    });
  }

  function consumePackageSession(packageId) {
    var pkgs = Database.readSheetObjects(CONFIG.SHEETS.PACKAGES);
    var target = null;
    for (var i = 0; i < pkgs.length; i++) {
      if (pkgs[i].Package_ID === packageId) {
        target = pkgs[i];
        break;
      }
    }
    if (!target) throw new Error('Package not found: ' + packageId);
    var remaining = Number(target.Sessions_Remaining || 0);
    if (remaining <= 0) throw new Error('Package "' + packageId + '" has no remaining sessions.');

    var newUsed = Number(target.Sessions_Used || 0) + 1;
    var newRemaining = Math.max(0, Number(target.Total_Sessions || 0) - newUsed);
    var newStatus = newRemaining === 0 ? 'Completed' : target.Package_Status;

    return Database.updateRowById(CONFIG.SHEETS.PACKAGES, 'Package_ID', packageId, {
      Sessions_Used: newUsed,
      Sessions_Remaining: newRemaining,
      Package_Status: newStatus
    });
  }

  function restorePackageSession(packageId) {
    var pkgs = Database.readSheetObjects(CONFIG.SHEETS.PACKAGES);
    var target = null;
    for (var i = 0; i < pkgs.length; i++) {
      if (pkgs[i].Package_ID === packageId) {
        target = pkgs[i];
        break;
      }
    }
    if (!target) return null;
    var newUsed = Math.max(0, Number(target.Sessions_Used || 0) - 1);
    var total = Number(target.Total_Sessions || 0);
    var newRemaining = Math.min(total, total - newUsed);
    var newStatus = newRemaining > 0 && target.Package_Status === 'Completed' ? 'Active' : target.Package_Status;

    return Database.updateRowById(CONFIG.SHEETS.PACKAGES, 'Package_ID', packageId, {
      Sessions_Used: newUsed,
      Sessions_Remaining: newRemaining,
      Package_Status: newStatus
    });
  }

  function updateSessionPackage(packageId, payload) {
    return Database.withLock(function () {
      Security.requirePermission('package.write');
      var pkgs = Database.readSheetObjects(CONFIG.SHEETS.PACKAGES);
      var target = null;
      for (var i = 0; i < pkgs.length; i++) {
        if (pkgs[i].Package_ID === packageId) {
          target = pkgs[i];
          break;
        }
      }
      if (!target) throw new Error('Package "' + packageId + '" was not found.');

      var patch = {};
      if (payload.packageName !== undefined) {
        var pn = Validation.cleanText(payload.packageName, 100);
        if (!pn) throw new Error('Package name cannot be empty.');
        patch.Package_Name = pn;
      }
      if (payload.expiryDate !== undefined) {
        patch.Expiry_Date = Validation.assertOptionalDate(payload.expiryDate, 'Expiry date');
      }
      if (payload.packageStatus !== undefined) {
        patch.Package_Status = Validation.assertEnum(payload.packageStatus, CONFIG.ENUMS.PACKAGE_STATUS, 'Package Status');
      }
      if (payload.sessionsUsed !== undefined && payload.sessionsUsed !== '') {
        var used = parseInt(payload.sessionsUsed, 10);
        var total = Number(target.Total_Sessions || 0);
        if (isNaN(used) || used < 0 || used > total) {
          throw new Error('Sessions used must be between 0 and ' + total + '.');
        }
        patch.Sessions_Used = used;
        patch.Sessions_Remaining = total - used;
        if (patch.Sessions_Remaining === 0 && patch.Package_Status === undefined) {
          patch.Package_Status = 'Completed';
        }
      }
      if (payload.notes !== undefined) {
        patch.Notes = Validation.cleanText(payload.notes, 250);
      }

      var updated = Database.updateRowById(CONFIG.SHEETS.PACKAGES, 'Package_ID', packageId, patch);
      if (updated && updated.Package_Status === 'Active') {
        reconcilePackageCoverageInternal_(updated, null, null, SettingsService.getCachedSetting('allow_multiple_sessions_per_day', 'false') === 'true');
      }
      Security.logAudit('Package', packageId, 'UPDATE_PACKAGE', 'Updated session package', target, updated);
      return updated;
    });
  }

  function deletePackageInternal_(packageId, reason) {
    var pkgs = Database.readSheetObjects(CONFIG.SHEETS.PACKAGES);
    var target = null;
    for (var i = 0; i < pkgs.length; i++) {
      if (pkgs[i].Package_ID === packageId) { target = pkgs[i]; break; }
    }
    if (!target) throw new Error('Package "' + packageId + '" was not found.');

    var pid = target.Patient_ID;
    var allChgs = Database.readSheetObjects(CONFIG.SHEETS.CHARGES).filter(function (c) { return c.Patient_ID === pid; });
    var linkedChgIds = {};
    for (var c = 0; c < allChgs.length; c++) {
      var ch = allChgs[c];
      if (String(ch.Description || '').indexOf('[' + packageId + ']') !== -1) {
        linkedChgIds[ch.Charge_ID] = true;
      }
    }

    var allocs = Database.readSheetObjects(CONFIG.SHEETS.ALLOCATIONS).filter(function (a) { return a.Patient_ID === pid; });
    var deletedAllocs = 0, deletedPays = 0, deletedCharges = 0;
    var txIdsToDelete = {};
    for (var al = 0; al < allocs.length; al++) {
      if (linkedChgIds[allocs[al].Charge_ID] && allocs[al].Transaction_ID) {
        txIdsToDelete[allocs[al].Transaction_ID] = true;
      }
    }
    var pays = Database.readSheetObjects(CONFIG.SHEETS.PAYMENTS).filter(function (py) { return py.Patient_ID === pid; });
    for (var py = 0; py < pays.length; py++) {
      var pObj = pays[py];
      if ((pObj.Related_Charge_ID && linkedChgIds[pObj.Related_Charge_ID]) || String(pObj.Notes || '').indexOf(packageId) !== -1) {
        txIdsToDelete[pObj.Transaction_ID] = true;
      }
    }

    for (var chId in linkedChgIds) {
      if (linkedChgIds.hasOwnProperty(chId)) {
        deletedAllocs += Database.deleteRowsByColumn(CONFIG.SHEETS.ALLOCATIONS, 'Charge_ID', chId);
        deletedCharges += Database.deleteRowsByColumn(CONFIG.SHEETS.CHARGES, 'Charge_ID', chId);
      }
    }
    for (var txId in txIdsToDelete) {
      if (txIdsToDelete.hasOwnProperty(txId)) {
        deletedAllocs += Database.deleteRowsByColumn(CONFIG.SHEETS.ALLOCATIONS, 'Transaction_ID', txId);
        deletedPays += Database.deleteRowsByColumn(CONFIG.SHEETS.PAYMENTS, 'Transaction_ID', txId);
      }
    }
    var deletedPkgRows = Database.deleteRowsByColumn(CONFIG.SHEETS.PACKAGES, 'Package_ID', packageId);

    // Re-sync remaining active package on patient if one exists; otherwise leave fee type untouched or revert only if Advance/Package with no active pkgs
    var remainingPkgs = getPatientPackages(pid).filter(function (pk) { return pk.Package_Status === 'Active'; });
    if (remainingPkgs.length > 0) {
      syncPatientPlanForActivePackageInternal_(pid, remainingPkgs[remainingPkgs.length - 1], null);
    }

    Security.logAudit('Package', packageId, 'DELETE_PACKAGE', Validation.cleanText(reason || ('Deleted duplicate/mistaken package ' + packageId + ' for ' + pid), 250), target, {
      deletedPkgRows: deletedPkgRows,
      deletedCharges: deletedCharges,
      deletedPays: deletedPays,
      deletedAllocs: deletedAllocs
    });
    return {
      deletedPackageId: packageId,
      patientId: pid,
      deletedPkgRows: deletedPkgRows,
      deletedCharges: deletedCharges,
      deletedPays: deletedPays
    };
  }

  function deletePackage(packageId, reason) {
    return Database.withLock(function () {
      Security.requirePermission('package.write');
      return deletePackageInternal_(packageId, reason);
    });
  }

  function cleanupDuplicatePackages(patientId, keepPackageId) {
    return Database.withLock(function () {
      Security.requirePermission('package.write');
      var pid = Validation.cleanText(patientId, 30);
      if (!pid) throw new Error('Patient ID is required.');
      var activePkgs = getPatientPackages(pid).filter(function (pk) { return pk.Package_Status === 'Active'; });
      if (activePkgs.length <= 1) {
        return { patientId: pid, keptPackageId: activePkgs[0] ? activePkgs[0].Package_ID : '', removedPackageIds: [] };
      }
      activePkgs.sort(function (a, b) {
        return String(b.Package_ID) > String(a.Package_ID) ? 1 : -1;
      });
      var keepId = keepPackageId && activePkgs.some(function (x) { return x.Package_ID === keepPackageId; })
        ? keepPackageId
        : activePkgs[0].Package_ID;
      var removed = [];
      for (var i = 0; i < activePkgs.length; i++) {
        if (activePkgs[i].Package_ID !== keepId) {
          deletePackageInternal_(activePkgs[i].Package_ID, 'Auto-removed duplicate active package; kept ' + keepId);
          removed.push(activePkgs[i].Package_ID);
        }
      }
      return { patientId: pid, keptPackageId: keepId, removedPackageIds: removed };
    });
  }

  function findDuplicateActivePackageAlerts(packagesList, chargesList, patientsList) {
    var pkgs = packagesList || Database.readSheetObjects(CONFIG.SHEETS.PACKAGES);
    var chgs = chargesList || Database.readSheetObjects(CONFIG.SHEETS.CHARGES);
    var pts = patientsList || Database.readSheetObjects(CONFIG.SHEETS.PATIENTS);
    var ptMap = {};
    for (var i = 0; i < pts.length; i++) ptMap[pts[i].Patient_ID] = pts[i];
    var byPt = {};
    for (var j = 0; j < pkgs.length; j++) {
      var pk = pkgs[j];
      if (!pk || pk.Package_Status !== 'Active') continue;
      if (!byPt[pk.Patient_ID]) byPt[pk.Patient_ID] = [];
      byPt[pk.Patient_ID].push(pk);
    }
    var alerts = [];
    for (var pid in byPt) {
      if (!byPt.hasOwnProperty(pid) || byPt[pid].length <= 1) continue;
      var group = byPt[pid].slice().sort(function (a, b) {
        return String(b.Package_ID) > String(a.Package_ID) ? 1 : -1;
      });
      var keepPkg = group[0];
      var ptChgs = chgs.filter(function (c) { return c.Patient_ID === pid; });
      var extraPaidP = 0;
      for (var k = 1; k < group.length; k++) {
        extraPaidP += Validation.toPaise(getPackageBillingInfo(group[k], ptChgs).amountPaid || 0);
      }
      var ptObj = ptMap[pid] || {};
      alerts.push({
        patientId: pid,
        patientName: ptObj.Patient_Name || pid,
        count: group.length,
        keepPackageId: keepPkg.Package_ID,
        packageIds: group.map(function (x) { return x.Package_ID; }),
        extraPaidAmount: Validation.fromPaise(extraPaidP)
      });
    }
    return alerts;
  }

  return {
    getPatientPackages: getPatientPackages,
    getPackageBillingInfo: getPackageBillingInfo,
    getChargeAccruedBreakdown: getChargeAccruedBreakdown,
    findActiveEligiblePackage: findActiveEligiblePackage,
    findDuplicateActivePackageAlerts: findDuplicateActivePackageAlerts,
    createSessionPackageInternal: createSessionPackageInternal,
    reconcileAllActivePackageOverlaps: reconcileAllActivePackageOverlaps,
    createSessionPackage: createSessionPackage,
    updateSessionPackage: updateSessionPackage,
    deletePackage: deletePackage,
    cleanupDuplicatePackages: cleanupDuplicatePackages,
    consumePackageSession: consumePackageSession,
    restorePackageSession: restorePackageSession
  };
})();
