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
    for (var i = 0; i < packages.length; i++) {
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

  function getPackageBillingInfo(pkg) {
    if (!pkg) return null;
    var amtP = Validation.toPaise(pkg.Package_Amount || 0);
    var paidP = Validation.toPaise(pkg.Amount_Paid || 0);
    var balP = Math.max(0, amtP - paidP);
    if (pkg.Balance_Amount !== undefined && pkg.Balance_Amount !== '') {
      balP = Math.max(0, Validation.toPaise(pkg.Balance_Amount));
    }
    var notesLower = String(pkg.Notes || '').toLowerCase();
    var isPostpaid = notesLower.indexOf('postpaid') !== -1 || (paidP === 0 && balP > 0 && notesLower.indexOf('prepaid') === -1);
    var billingMode = isPostpaid ? 'Postpaid' : 'Prepaid';
    var paymentStatus = balP <= 0 ? 'Paid' : (paidP > 0 ? 'Partially Paid' : 'Unpaid');
    var rem = Number(pkg.Sessions_Remaining || 0);
    var tot = Number(pkg.Total_Sessions || 0);
    var leftLabel = rem + (tot > 0 ? '/' + tot : '') + ' left';
    var detailedBadge = 'Package ' + billingMode + ' • ' + paymentStatus +
      (balP > 0 ? ' ₹' + Validation.fromPaise(balP) : '') + ' (' + leftLabel + ')';
    return {
      billingMode: billingMode,
      paymentStatus: paymentStatus,
      isPaid: balP <= 0,
      isPostpaid: isPostpaid,
      balanceDue: Validation.fromPaise(balP),
      detailedBadge: detailedBadge
    };
  }

  function reconcilePackageCoverageInternal_(pkgRecord, preloadedCharges, preloadedAttendance, allowMultiple) {
    if (!pkgRecord || !pkgRecord.Package_ID || !pkgRecord.Patient_ID || !pkgRecord.Start_Date) return false;
    var pid = pkgRecord.Patient_ID;
    var startDate = String(pkgRecord.Start_Date);
    var expDate = String(pkgRecord.Expiry_Date || '');
    var pkgId = pkgRecord.Package_ID;
    var changed = false;

    var charges = preloadedCharges || Database.readSheetObjects(CONFIG.SHEETS.CHARGES);
    for (var i = 0; i < charges.length; i++) {
      var ch = charges[i];
      if (ch.Patient_ID !== pid || ch.Charge_Status === 'Cancelled' || ch.Charge_Type !== 'Per-session') continue;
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
    var atts = preloadedAttendance || Database.readSheetObjects(CONFIG.SHEETS.ATTENDANCE);
    var presentDateSet = {};
    var presentCount = 0;
    for (var a = 0; a < atts.length; a++) {
      var att = atts[a];
      if (att.Patient_ID !== pid || att.Attendance_Status !== 'Present') continue;
      if (!att.Visit_Date || att.Visit_Date < startDate || (expDate && att.Visit_Date > expDate)) continue;
      if (allowMultiple) {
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

  function reconcileAllActivePackageOverlaps(preloadedPkgs, preloadedChgs, preloadedAtts, allowMultiple) {
    var pkgs = preloadedPkgs || Database.readSheetObjects(CONFIG.SHEETS.PACKAGES);
    if (!pkgs || pkgs.length === 0) return false;
    var chgs = preloadedChgs || Database.readSheetObjects(CONFIG.SHEETS.CHARGES);
    var atts = preloadedAtts || Database.readSheetObjects(CONFIG.SHEETS.ATTENDANCE);
    var anyChanged = false;
    for (var i = 0; i < pkgs.length; i++) {
      var pkg = pkgs[i];
      if (pkg.Package_Status !== 'Active') continue;
      if (reconcilePackageCoverageInternal_(pkg, chgs, atts, allowMultiple)) {
        anyChanged = true;
      }
    }
    return anyChanged;
  }

  function createSessionPackageInternal(payload, ctxOverride) {
    var ctx = ctxOverride || Security.getCurrentContext();
    var patientId = Validation.cleanText(payload.patientId, 30);
    if (!patientId) throw new Error('Patient ID is required.');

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
    return { pkg: pkgRecord, charge: chargeRes ? chargeRes.charge : null, billingInfo: getPackageBillingInfo(pkgRecord) };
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

  return {
    getPatientPackages: getPatientPackages,
    getPackageBillingInfo: getPackageBillingInfo,
    findActiveEligiblePackage: findActiveEligiblePackage,
    createSessionPackageInternal: createSessionPackageInternal,
    reconcileAllActivePackageOverlaps: reconcileAllActivePackageOverlaps,
    createSessionPackage: createSessionPackage,
    updateSessionPackage: updateSessionPackage,
    consumePackageSession: consumePackageSession,
    restorePackageSession: restorePackageSession
  };
})();
