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

  function createSessionPackage(payload) {
    return Database.withLock(function () {
      Security.requirePermission('package.write');
      var patientId = Validation.cleanText(payload.patientId, 30);
      if (!patientId) throw new Error('Patient ID is required.');

      var packageName = Validation.cleanText(payload.packageName || 'Physiotherapy Session Package', 100);
      var startDate = Validation.assertValidDate(payload.startDate || Validation.todayIST(), 'Start date');
      var expiryDate = Validation.assertOptionalDate(payload.expiryDate, 'Expiry date');
      if (expiryDate && expiryDate < startDate) {
        throw new Error('Package expiry date cannot be earlier than start date.');
      }

      var totalSessions = parseInt(payload.totalSessions, 10);
      if (isNaN(totalSessions) || totalSessions <= 0) {
        throw new Error('Total sessions must be a positive whole number.');
      }

      var packageAmount = Validation.assertNonNegativeMoney(payload.packageAmount, 'Package amount');
      var amountPaidNow = Validation.assertNonNegativeMoney(payload.amountPaidNow || 0, 'Amount paid');

      if (Validation.toPaise(amountPaidNow) > Validation.toPaise(packageAmount)) {
        throw new Error('Initial payment cannot exceed the package amount.');
      }

      var packageId = Database.generateNextId('PKG', CONFIG.SHEETS.PACKAGES, 'Package_ID', 5);
      var balancePaise = Validation.toPaise(packageAmount) - Validation.toPaise(amountPaidNow);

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
        Notes: Validation.cleanText(payload.notes || '', 250)
      };

      Database.appendRowObject(CONFIG.SHEETS.PACKAGES, pkgRecord);

      // Create corresponding Package charge so dues & payments stay 100% reconciled
      var chargeRes = null;
      if (Validation.toPaise(packageAmount) > 0) {
        chargeRes = ChargesService.createCharge({
          patientId: patientId,
          chargeDate: startDate,
          chargeType: 'Package',
          description: packageName + ' (' + totalSessions + ' sessions) [' + packageId + ']',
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
            notes: 'Package payment for ' + packageId,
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

      Security.logAudit('Package', packageId, 'CREATE_PACKAGE', 'Created session package for ' + patientId, null, pkgRecord);
      return { pkg: pkgRecord, charge: chargeRes ? chargeRes.charge : null };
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

  return {
    getPatientPackages: getPatientPackages,
    findActiveEligiblePackage: findActiveEligiblePackage,
    createSessionPackage: createSessionPackage,
    consumePackageSession: consumePackageSession,
    restorePackageSession: restorePackageSession
  };
})();
