/**
 * Payments.gs
 * Decimal-safe ledger, advance deposits, charge allocations, monthly status,
 * refunds, idempotency protection, and patient financial summaries.
 */

var PaymentsService = (function () {
  /**
   * Computes a patient's authoritative financial ledger summary directly from Charges,
   * Payments, and Payment_Allocations (never from a manually edited balance field).
   */
  function computePatientFinancialSummary(patientId, preloaded) {
    var charges = preloaded && preloaded.charges
      ? preloaded.charges
      : Database.readSheetObjects(CONFIG.SHEETS.CHARGES).filter(function (c) { return c.Patient_ID === patientId; });
    var payments = preloaded && preloaded.payments
      ? preloaded.payments
      : Database.readSheetObjects(CONFIG.SHEETS.PAYMENTS).filter(function (p) { return p.Patient_ID === patientId; });
    var allocations = preloaded && preloaded.allocations
      ? preloaded.allocations
      : Database.readSheetObjects(CONFIG.SHEETS.ALLOCATIONS).filter(function (a) { return a.Patient_ID === patientId; });
    var ptPackages = preloaded && preloaded.packages
      ? preloaded.packages
      : null;

    var hasPackageCharge = charges.some(function (c) { return c.Charge_Status !== 'Cancelled' && c.Charge_Type === 'Package'; });
    if (!ptPackages && hasPackageCharge) {
      ptPackages = Database.readSheetObjects(CONFIG.SHEETS.PACKAGES).filter(function (pk) { return pk.Patient_ID === patientId; });
    }
    ptPackages = ptPackages || [];

    var totalChargesPaise = 0;
    var totalPaidTowardsChargesPaise = 0;
    var outstandingDuesPaise = 0;
    var fullContractDuesPaise = 0;
    var unpaidCharges = [];

    for (var i = 0; i < charges.length; i++) {
      var c = charges[i];
      if (c.Charge_Status === 'Cancelled') continue;
      var netP = Validation.toPaise(c.Net_Amount);
      var paidP = Validation.toPaise(c.Amount_Paid);
      var remP = Math.max(0, netP - paidP);
      var eff = PackagesService.getChargeAccruedBreakdown(c, ptPackages);
      totalChargesPaise += netP;
      totalPaidTowardsChargesPaise += paidP;
      outstandingDuesPaise += eff.effectiveDuePaise;
      fullContractDuesPaise += remP;
      if (remP > 0) {
        var copyC = {};
        for (var kC in c) if (c.hasOwnProperty(kC)) copyC[kC] = c[kC];
        copyC.Accrued_Due = Validation.fromPaise(eff.effectiveDuePaise);
        copyC.Full_Remaining_Due = Validation.fromPaise(remP);
        copyC.Is_Accrued_Package = eff.isAccruedPackage;
        copyC.Per_Day_Rate = Validation.fromPaise(eff.perDayRatePaise);
        copyC.Accrued_Sessions_Used = eff.usedSessions;
        copyC.Accrued_Total_Sessions = eff.totalSessions;
        unpaidCharges.push(copyC);
      }
    }

    var directPaymentsPaise = 0;
    var advanceDepositsPaise = 0;
    var advanceRefundsPaise = 0;
    var paymentRefundsPaise = 0;
    var adjustmentsPaise = 0;

    for (var j = 0; j < payments.length; j++) {
      var tx = payments[j];
      if (tx.Correction_Status === 'Voided') continue;
      var amtP = Validation.toPaise(tx.Amount);
      if (tx.Transaction_Type === 'Payment') {
        directPaymentsPaise += amtP;
      } else if (tx.Transaction_Type === 'Advance Deposit') {
        advanceDepositsPaise += amtP;
      } else if (tx.Transaction_Type === 'Refund') {
        if (tx.Related_Charge_ID === 'ADVANCE' || String(tx.Notes || '').indexOf('[Advance Refund]') !== -1) {
          advanceRefundsPaise += amtP;
        } else {
          paymentRefundsPaise += amtP;
        }
      } else if (tx.Transaction_Type === 'Adjustment') {
        adjustmentsPaise += amtP;
      }
    }

    var advanceAllocatedPaise = 0;
    for (var k = 0; k < allocations.length; k++) {
      if (allocations[k].Source_Type === 'Advance Credit') {
        advanceAllocatedPaise += Validation.toPaise(allocations[k].Amount);
      }
    }

    var availableAdvancePaise = Math.max(0, advanceDepositsPaise - advanceAllocatedPaise - advanceRefundsPaise);

    // Sort unpaid charges FIFO by Charge_Date then Charge_ID
    unpaidCharges.sort(function (a, b) {
      if (a.Charge_Date !== b.Charge_Date) return a.Charge_Date < b.Charge_Date ? -1 : 1;
      return String(a.Charge_ID) < String(b.Charge_ID) ? -1 : 1;
    });

    return {
      patientId: patientId,
      totalCharges: Validation.fromPaise(totalChargesPaise),
      totalPaidTowardsCharges: Validation.fromPaise(totalPaidTowardsChargesPaise),
      outstandingDues: Validation.fromPaise(outstandingDuesPaise),
      fullContractOutstandingDues: Validation.fromPaise(fullContractDuesPaise),
      totalDirectPayments: Validation.fromPaise(directPaymentsPaise),
      totalAdvanceDeposits: Validation.fromPaise(advanceDepositsPaise),
      totalAdvanceUsed: Validation.fromPaise(advanceAllocatedPaise),
      totalAdvanceRefunded: Validation.fromPaise(advanceRefundsPaise),
      availableAdvance: Validation.fromPaise(availableAdvancePaise),
      totalRefunds: Validation.fromPaise(advanceRefundsPaise + paymentRefundsPaise),
      totalAdjustments: Validation.fromPaise(adjustmentsPaise),
      unpaidCharges: unpaidCharges
    };
  }

  function getMonthlyBillingStatus(patientId, billingPeriod, agreedMonthlyFee) {
    var period = billingPeriod || Validation.monthKeyFromDate(Validation.todayIST());
    var monthlyCharge = ChargesService.findActiveMonthlyCharge(patientId, period);
    var payments = Database.readSheetObjects(CONFIG.SHEETS.PAYMENTS).filter(function (p) {
      return p.Patient_ID === patientId && p.Correction_Status !== 'Voided';
    });

    if (!monthlyCharge) {
      return {
        billingPeriod: period,
        hasCharge: false,
        chargeId: '',
        monthlyFee: Validation.roundMoney(agreedMonthlyFee || 0),
        amountPaid: 0,
        remainingDue: 0,
        status: 'Not Billed Yet',
        lastPaymentDate: ''
      };
    }

    var allocations = Database.readSheetObjects(CONFIG.SHEETS.ALLOCATIONS).filter(function (a) {
      return a.Charge_ID === monthlyCharge.Charge_ID;
    });
    var txIds = {};
    for (var i = 0; i < allocations.length; i++) {
      txIds[allocations[i].Transaction_ID] = true;
    }

    var lastPayDate = '';
    for (var j = 0; j < payments.length; j++) {
      var p = payments[j];
      if ((p.Related_Charge_ID === monthlyCharge.Charge_ID || txIds[p.Transaction_ID]) && p.Transaction_Type === 'Payment') {
        if (!lastPayDate || p.Transaction_Date > lastPayDate) {
          lastPayDate = p.Transaction_Date;
        }
      }
    }

    return {
      billingPeriod: period,
      hasCharge: true,
      chargeId: monthlyCharge.Charge_ID,
      monthlyFee: Validation.roundMoney(monthlyCharge.Net_Amount),
      amountPaid: Validation.roundMoney(monthlyCharge.Amount_Paid),
      remainingDue: Validation.roundMoney(monthlyCharge.Remaining_Due),
      status: monthlyCharge.Charge_Status,
      lastPaymentDate: lastPayDate
    };
  }

  /**
   * Applies available advance balance to a specific charge (without double-deducting).
   */
  function applyAdvanceToChargeInternal(patientId, chargeId, maxAmountOptional, allowMonthly) {
    var charges = Database.readSheetObjects(CONFIG.SHEETS.CHARGES);
    var target = null;
    for (var i = 0; i < charges.length; i++) {
      if (charges[i].Charge_ID === chargeId && charges[i].Patient_ID === patientId) {
        target = charges[i];
        break;
      }
    }
    if (!target) throw new Error('Charge not found for advance allocation.');
    if (target.Charge_Status === 'Cancelled') throw new Error('Cannot apply advance to a cancelled charge.');

    if (target.Charge_Type === 'Monthly' && !allowMonthly) {
      var allowMonthlySetting = SettingsService.getCachedSetting('allow_advance_for_monthly', 'false') === 'true';
      if (!allowMonthlySetting) {
        throw new Error('Advance balance cannot be automatically deducted from a Monthly fee unless explicitly permitted.');
      }
    }

    var summary = computePatientFinancialSummary(patientId);
    var availPaise = Validation.toPaise(summary.availableAdvance);
    var duePaise = Validation.toPaise(target.Remaining_Due);
    if (availPaise <= 0 || duePaise <= 0) {
      return { appliedAmount: 0, charge: target, remainingAdvance: summary.availableAdvance };
    }

    var capPaise = maxAmountOptional !== undefined && maxAmountOptional !== null
      ? Math.min(availPaise, duePaise, Validation.toPaise(maxAmountOptional))
      : Math.min(availPaise, duePaise);

    if (capPaise <= 0) {
      return { appliedAmount: 0, charge: target, remainingAdvance: summary.availableAdvance };
    }

    var allocId = Database.generateNextId('ALC', CONFIG.SHEETS.ALLOCATIONS, 'Allocation_ID', 5);
    var appliedAmount = Validation.fromPaise(capPaise);

    Database.appendRowObject(CONFIG.SHEETS.ALLOCATIONS, {
      Allocation_ID: allocId,
      Patient_ID: patientId,
      Transaction_ID: 'ADVANCE_WALLET',
      Charge_ID: chargeId,
      Source_Type: 'Advance Credit',
      Amount: appliedAmount,
      Created_At: Validation.nowTimestampIST(),
      Notes: 'Auto/confirmed advance deduction for ' + chargeId
    });

    var updatedCharge = ChargesService.recalculateChargeFromAllocations(chargeId);
    var updatedSummary = computePatientFinancialSummary(patientId);

    Security.logAudit('PaymentAllocation', allocId, 'APPLY_ADVANCE', 'Applied ₹' + appliedAmount + ' advance to ' + chargeId, null, {
      chargeId: chargeId,
      appliedAmount: appliedAmount,
      remainingAdvance: updatedSummary.availableAdvance
    });

    return {
      appliedAmount: appliedAmount,
      charge: updatedCharge,
      remainingAdvance: updatedSummary.availableAdvance
    };
  }

  /**
   * Reverses Advance Credit allocations linked to a charge (e.g. when Present is corrected to Absent).
   */
  function reverseAdvanceAllocationsForChargeInternal(chargeId) {
    var allocations = Database.readSheetObjects(CONFIG.SHEETS.ALLOCATIONS);
    var reversedPaise = 0;
    for (var i = 0; i < allocations.length; i++) {
      var a = allocations[i];
      if (a.Charge_ID === chargeId && a.Source_Type === 'Advance Credit' && Validation.toPaise(a.Amount) > 0) {
        reversedPaise += Validation.toPaise(a.Amount);
        Database.updateRowById(CONFIG.SHEETS.ALLOCATIONS, 'Allocation_ID', a.Allocation_ID, {
          Amount: 0,
          Notes: Validation.cleanText((a.Notes || '') + ' [Reversed due to attendance correction]', 200)
        });
      }
    }
    return Validation.fromPaise(reversedPaise);
  }

  /**
   * Internal payment recorder (expects caller to hold Database.withLock()).
   */
  function recordPaymentInternal(payload) {
    var idempotencyKey = Validation.cleanText(payload.idempotencyKey || '', 100);
    if (idempotencyKey) {
      var existingTx = Security.checkPaymentIdempotency(idempotencyKey);
      if (existingTx) {
        return {
          duplicatePrevented: true,
          transaction: existingTx,
          financialSummary: computePatientFinancialSummary(existingTx.Patient_ID)
        };
      }
    }

    var patientId = Validation.cleanText(payload.patientId, 30);
    if (!patientId) throw new Error('Patient ID is required.');

    var txType = Validation.assertEnum(
      payload.transactionType || 'Payment',
      CONFIG.ENUMS.TRANSACTION_TYPES,
      'Transaction Type'
    );
    var paymentMode = Validation.assertEnum(
      payload.paymentMode || 'Cash',
      CONFIG.ENUMS.PAYMENT_MODES,
      'Payment Mode'
    );
    var txDate = Validation.assertValidDate(payload.transactionDate || Validation.todayIST(), 'Transaction Date');
    var amount = Validation.assertPositiveMoney(payload.amount, 'Amount');
    var amountPaise = Validation.toPaise(amount);
    var notes = Validation.cleanText(payload.notes || '', 250);
    var relatedChargeId = Validation.cleanText(payload.relatedChargeId || '', 40);

    var ctx = Security.getUserContext();
    var summaryBefore = computePatientFinancialSummary(patientId);

    // Refund validation
    if (txType === 'Refund') {
      Security.requirePermission('payment.refund');
      var refundTarget = payload.refundTarget || (relatedChargeId === 'ADVANCE' ? 'Advance' : 'Payment');
      if (refundTarget === 'Advance') {
        if (amountPaise > Validation.toPaise(summaryBefore.availableAdvance)) {
          throw new Error('Refund amount (₹' + amount + ') exceeds available advance balance (₹' + summaryBefore.availableAdvance + ').');
        }
        relatedChargeId = 'ADVANCE';
        if (notes.indexOf('[Advance Refund]') === -1) {
          notes = Validation.cleanText('[Advance Refund] ' + notes, 250);
        }
      } else {
        var maxRefundable = Validation.toPaise(summaryBefore.totalDirectPayments) -
          Validation.toPaise(summaryBefore.totalRefunds - summaryBefore.totalAdvanceRefunded);
        if (amountPaise > maxRefundable) {
          throw new Error('Refund amount (₹' + amount + ') exceeds refundable direct payments (₹' + Validation.fromPaise(Math.max(0, maxRefundable)) + ').');
        }
      }
    }

    var txId = Database.generateNextId('TXN', CONFIG.SHEETS.PAYMENTS, 'Transaction_ID', 6);
    var txRecord = {
      Transaction_ID: txId,
      Patient_ID: patientId,
      Transaction_Date: txDate,
      Transaction_Type: txType,
      Amount: amount,
      Payment_Mode: paymentMode,
      Related_Charge_ID: relatedChargeId,
      Notes: notes,
      Created_At: Validation.nowTimestampIST(),
      Recorded_By: ctx.email,
      Correction_Status: 'Active',
      Idempotency_Key: idempotencyKey
    };

    Database.appendRowObject(CONFIG.SHEETS.PAYMENTS, txRecord);

    var allocatedList = [];
    var remainingToAllocatePaise = amountPaise;

    if (txType === 'Payment' || txType === 'Adjustment') {
      // 1. Allocate to specific charge first if provided
      if (relatedChargeId) {
        var allCharges = Database.readSheetObjects(CONFIG.SHEETS.CHARGES);
        var specCharge = null;
        for (var i = 0; i < allCharges.length; i++) {
          if (allCharges[i].Charge_ID === relatedChargeId && allCharges[i].Patient_ID === patientId) {
            specCharge = allCharges[i];
            break;
          }
        }
        if (!specCharge) throw new Error('Selected charge "' + relatedChargeId + '" was not found for this patient.');
        if (specCharge.Charge_Status === 'Cancelled') throw new Error('Cannot allocate payment to a cancelled charge.');

        var specDuePaise = Validation.toPaise(specCharge.Remaining_Due);
        var allocPaise = Math.min(remainingToAllocatePaise, specDuePaise);
        if (allocPaise > 0) {
          var allocId = Database.generateNextId('ALC', CONFIG.SHEETS.ALLOCATIONS, 'Allocation_ID', 5);
          Database.appendRowObject(CONFIG.SHEETS.ALLOCATIONS, {
            Allocation_ID: allocId,
            Patient_ID: patientId,
            Transaction_ID: txId,
            Charge_ID: relatedChargeId,
            Source_Type: txType === 'Adjustment' ? 'Adjustment' : 'Direct Payment',
            Amount: Validation.fromPaise(allocPaise),
            Created_At: Validation.nowTimestampIST(),
            Notes: notes || (txType + ' allocation')
          });
          ChargesService.recalculateChargeFromAllocations(relatedChargeId);
          allocatedList.push({ chargeId: relatedChargeId, amount: Validation.fromPaise(allocPaise) });
          remainingToAllocatePaise -= allocPaise;
        }
      }

      // 2. Allocate remaining across unpaid charges FIFO if no single charge blocked or multiple dues exist
      if (remainingToAllocatePaise > 0 && (!relatedChargeId || payload.allocateExcessToOtherDues !== false)) {
        var refreshedSummary = computePatientFinancialSummary(patientId);
        var unpaid = refreshedSummary.unpaidCharges;
        for (var u = 0; u < unpaid.length && remainingToAllocatePaise > 0; u++) {
          var uc = unpaid[u];
          var dueP = Validation.toPaise(uc.Remaining_Due);
          var applyP = Math.min(remainingToAllocatePaise, dueP);
          if (applyP > 0) {
            var aId = Database.generateNextId('ALC', CONFIG.SHEETS.ALLOCATIONS, 'Allocation_ID', 5);
            Database.appendRowObject(CONFIG.SHEETS.ALLOCATIONS, {
              Allocation_ID: aId,
              Patient_ID: patientId,
              Transaction_ID: txId,
              Charge_ID: uc.Charge_ID,
              Source_Type: txType === 'Adjustment' ? 'Adjustment' : 'Direct Payment',
              Amount: Validation.fromPaise(applyP),
              Created_At: Validation.nowTimestampIST(),
              Notes: notes || 'FIFO due settlement'
            });
            ChargesService.recalculateChargeFromAllocations(uc.Charge_ID);
            allocatedList.push({ chargeId: uc.Charge_ID, amount: Validation.fromPaise(applyP) });
            remainingToAllocatePaise -= applyP;
          }
        }
      }

      // 3. If payment exceeds all outstanding dues, convert excess to Advance Deposit if requested, or reject
      if (remainingToAllocatePaise > 0 && txType === 'Payment') {
        if (payload.excessAsAdvance) {
          // Adjust original Payment amount to the allocated portion, and log excess as Advance Deposit
          var allocatedTotal = Validation.fromPaise(amountPaise - remainingToAllocatePaise);
          var excessAmount = Validation.fromPaise(remainingToAllocatePaise);
          if (Validation.toPaise(allocatedTotal) > 0) {
            Database.updateRowById(CONFIG.SHEETS.PAYMENTS, 'Transaction_ID', txId, {
              Amount: allocatedTotal,
              Notes: Validation.cleanText((notes ? notes + ' | ' : '') + '₹' + excessAmount + ' excess moved to Advance Deposit', 250)
            });
          } else {
            Database.updateRowById(CONFIG.SHEETS.PAYMENTS, 'Transaction_ID', txId, {
              Transaction_Type: 'Advance Deposit',
              Notes: Validation.cleanText((notes ? notes + ' | ' : '') + 'Recorded as Advance Deposit', 250)
            });
            excessAmount = 0; // already converted the row itself
          }
          if (excessAmount > 0) {
            var advTxId = Database.generateNextId('TXN', CONFIG.SHEETS.PAYMENTS, 'Transaction_ID', 6);
            Database.appendRowObject(CONFIG.SHEETS.PAYMENTS, {
              Transaction_ID: advTxId,
              Patient_ID: patientId,
              Transaction_Date: txDate,
              Transaction_Type: 'Advance Deposit',
              Amount: excessAmount,
              Payment_Mode: paymentMode,
              Related_Charge_ID: '',
              Notes: 'Excess payment converted to Advance Deposit (from ' + txId + ')',
              Created_At: Validation.nowTimestampIST(),
              Recorded_By: ctx.email,
              Correction_Status: 'Active',
              Idempotency_Key: idempotencyKey ? (idempotencyKey + '_EXCESS') : ''
            });
          }
        } else {
          throw new Error(
            'Payment amount (₹' + amount + ') exceeds total outstanding dues (₹' + summaryBefore.outstandingDues + '). ' +
            'Use "Advance Deposit" for advance payments or enable excess-to-advance.'
          );
        }
      }

      // Update package Amount_Paid if allocated to a Package charge
      if (allocatedList.length > 0) {
        syncPackagePaymentTotals_(patientId);
      }
    }

    var summaryAfter = computePatientFinancialSummary(patientId);
    var result = {
      duplicatePrevented: false,
      transaction: txRecord,
      allocations: allocatedList,
      financialSummary: summaryAfter
    };

    if (idempotencyKey) {
      Security.cacheIdempotencyResult(idempotencyKey, txRecord);
    }

    Security.logAudit('Payment', txId, 'RECORD_' + txType.toUpperCase().replace(/\s+/g, '_'),
      txType + ' of ₹' + amount + ' (' + paymentMode + ') for ' + patientId,
      { outstandingDues: summaryBefore.outstandingDues, availableAdvance: summaryBefore.availableAdvance },
      { outstandingDues: summaryAfter.outstandingDues, availableAdvance: summaryAfter.availableAdvance }
    );

    return result;
  }

  function syncPackagePaymentTotals_(patientId) {
    var packages = PackagesService.getPatientPackages(patientId);
    if (packages.length === 0) return;
    var charges = Database.readSheetObjects(CONFIG.SHEETS.CHARGES).filter(function (c) {
      return c.Patient_ID === patientId && c.Charge_Type === 'Package' && c.Charge_Status !== 'Cancelled';
    });
    for (var i = 0; i < packages.length; i++) {
      var pkg = packages[i];
      for (var j = 0; j < charges.length; j++) {
        if (String(charges[j].Description || '').indexOf('[' + pkg.Package_ID + ']') !== -1) {
          Database.updateRowById(CONFIG.SHEETS.PACKAGES, 'Package_ID', pkg.Package_ID, {
            Amount_Paid: Validation.roundMoney(charges[j].Amount_Paid),
            Balance_Amount: Validation.roundMoney(charges[j].Remaining_Due)
          });
        }
      }
    }
  }

  function recordPayment(payload) {
    return Database.withLock(function () {
      Security.requirePermission('payment.record');
      return recordPaymentInternal(payload);
    });
  }

  function createMonthlyChargeAction(payload) {
    return Database.withLock(function () {
      Security.requirePermission('payment.record');
      var patientId = Validation.cleanText(payload.patientId, 30);
      var patient = PatientsService.getPatientByIdOrThrow(patientId);
      var period = Validation.cleanText(payload.billingPeriod || Validation.monthKeyFromDate(Validation.todayIST()), 7);
      var fee = payload.amount !== undefined && payload.amount !== ''
        ? Validation.assertPositiveMoney(payload.amount, 'Monthly fee')
        : Validation.assertPositiveMoney(patient.Agreed_Fee || 0, 'Agreed monthly fee');

      var res = ChargesService.ensureMonthlyCharge(patientId, period, fee, payload.chargeDate || Validation.todayIST());
      return {
        created: res.created,
        charge: res.charge,
        monthlyStatus: getMonthlyBillingStatus(patientId, period, fee)
      };
    });
  }

  function getPaymentsAndDuesOverview(filters) {
    Security.requirePermission('payment.read');
    var patients = Database.readSheetObjects(CONFIG.SHEETS.PATIENTS);
    var charges = Database.readSheetObjects(CONFIG.SHEETS.CHARGES);
    var payments = Database.readSheetObjects(CONFIG.SHEETS.PAYMENTS);
    var allocations = Database.readSheetObjects(CONFIG.SHEETS.ALLOCATIONS);
    var packages = Database.readSheetObjects(CONFIG.SHEETS.PACKAGES);

    var chargesByPt = {}, paymentsByPt = {}, allocsByPt = {}, packagesByPt = {};
    for (var i = 0; i < charges.length; i++) {
      var cid = charges[i].Patient_ID;
      if (!chargesByPt[cid]) chargesByPt[cid] = [];
      chargesByPt[cid].push(charges[i]);
    }
    for (var j = 0; j < payments.length; j++) {
      var pid = payments[j].Patient_ID;
      if (!paymentsByPt[pid]) paymentsByPt[pid] = [];
      paymentsByPt[pid].push(payments[j]);
    }
    for (var k = 0; k < allocations.length; k++) {
      var aid = allocations[k].Patient_ID;
      if (!allocsByPt[aid]) allocsByPt[aid] = [];
      allocsByPt[aid].push(allocations[k]);
    }
    for (var pkIdx = 0; pkIdx < packages.length; pkIdx++) {
      var pkPid = packages[pkIdx].Patient_ID;
      if (!packagesByPt[pkPid]) packagesByPt[pkPid] = [];
      packagesByPt[pkPid].push(packages[pkIdx]);
    }

    var patientMap = {};
    var duesList = [];
    var advancesList = [];
    var totalClinicDuesPaise = 0;
    var totalClinicAdvancePaise = 0;

    for (var p = 0; p < patients.length; p++) {
      var pt = patients[p];
      patientMap[pt.Patient_ID] = pt;
      var sum = computePatientFinancialSummary(pt.Patient_ID, {
        charges: chargesByPt[pt.Patient_ID] || [],
        payments: paymentsByPt[pt.Patient_ID] || [],
        allocations: allocsByPt[pt.Patient_ID] || [],
        packages: packagesByPt[pt.Patient_ID] || []
      });
      if (Validation.toPaise(sum.outstandingDues) > 0) {
        totalClinicDuesPaise += Validation.toPaise(sum.outstandingDues);
        duesList.push({
          patientId: pt.Patient_ID,
          patientName: pt.Patient_Name,
          phoneNumber: pt.Phone_Number,
          feeType: pt.Fee_Type,
          agreedFee: pt.Agreed_Fee,
          outstandingDues: sum.outstandingDues,
          availableAdvance: sum.availableAdvance,
          unpaidCount: sum.unpaidCharges.length,
          oldestDueDate: sum.unpaidCharges.length ? sum.unpaidCharges[0].Charge_Date : ''
        });
      }
      if (Validation.toPaise(sum.availableAdvance) > 0) {
        totalClinicAdvancePaise += Validation.toPaise(sum.availableAdvance);
        advancesList.push({
          patientId: pt.Patient_ID,
          patientName: pt.Patient_Name,
          phoneNumber: pt.Phone_Number,
          feeType: pt.Fee_Type,
          availableAdvance: sum.availableAdvance,
          totalDeposited: sum.totalAdvanceDeposits,
          totalUsed: sum.totalAdvanceUsed
        });
      }
    }

    duesList.sort(function (a, b) { return b.outstandingDues - a.outstandingDues; });
    advancesList.sort(function (a, b) { return b.availableAdvance - a.availableAdvance; });

    // Recent transactions (newest first)
    var txQuery = filters && filters.date ? String(filters.date) : '';
    var recentTransactions = payments.slice().reverse().filter(function (tx) {
      if (txQuery && tx.Transaction_Date !== txQuery) return false;
      return true;
    }).slice(0, 100).map(function (tx) {
      var pt = patientMap[tx.Patient_ID] || {};
      return {
        Transaction_ID: tx.Transaction_ID,
        Patient_ID: tx.Patient_ID,
        Patient_Name: pt.Patient_Name || tx.Patient_ID,
        Phone_Number: pt.Phone_Number || '',
        Transaction_Date: tx.Transaction_Date,
        Transaction_Type: tx.Transaction_Type,
        Amount: Validation.roundMoney(tx.Amount),
        Payment_Mode: tx.Payment_Mode,
        Related_Charge_ID: tx.Related_Charge_ID,
        Notes: tx.Notes,
        Recorded_By: tx.Recorded_By,
        Created_At: tx.Created_At
      };
    });

    var today = Validation.todayIST();
    var chMapAll = {};
    for (var cm = 0; cm < charges.length; cm++) {
      chMapAll[charges[cm].Charge_ID] = charges[cm];
    }
    function isCountableTx_(tx) {
      if (!tx || tx.Correction_Status === 'Voided') return false;
      if (!patientMap[tx.Patient_ID]) return false;
      if (tx.Related_Charge_ID && chMapAll[tx.Related_Charge_ID]) {
        var relC = chMapAll[tx.Related_Charge_ID];
        if (relC.Charge_Status === 'Cancelled' && Validation.toPaise(relC.Amount_Paid) === 0) return false;
      }
      return true;
    }

    var todayCollectedPaise = 0, todayRefundsPaise = 0;
    for (var t = 0; t < payments.length; t++) {
      var ptTx = payments[t];
      if (ptTx.Transaction_Date === today && isCountableTx_(ptTx)) {
        if (ptTx.Transaction_Type === 'Payment' || ptTx.Transaction_Type === 'Advance Deposit') {
          todayCollectedPaise += Validation.toPaise(ptTx.Amount);
        } else if (ptTx.Transaction_Type === 'Refund') {
          todayRefundsPaise += Validation.toPaise(ptTx.Amount);
        }
      }
    }

    var modesList = CONFIG.ENUMS.PAYMENT_MODES || ['Cash', 'UPI', 'Card', 'Bank Transfer', 'Other'];
    function summarizeRange(matchFn) {
      var directP = 0, advP = 0, refP = 0, adjP = 0, txCount = 0;
      var modeP = {}, modeCnt = {};
      for (var m = 0; m < modesList.length; m++) {
        modeP[modesList[m]] = 0;
        modeCnt[modesList[m]] = 0;
      }
      for (var pi = 0; pi < payments.length; pi++) {
        var tx = payments[pi];
        if (!matchFn(tx.Transaction_Date) || !isCountableTx_(tx)) continue;
        var amtP = Validation.toPaise(tx.Amount);
        var mode = modesList.indexOf(tx.Payment_Mode) !== -1 ? tx.Payment_Mode : 'Other';
        if (tx.Transaction_Type === 'Payment') {
          directP += amtP; txCount++;
          modeP[mode] += amtP; modeCnt[mode] += 1;
        } else if (tx.Transaction_Type === 'Advance Deposit') {
          advP += amtP; txCount++;
          modeP[mode] += amtP; modeCnt[mode] += 1;
        } else if (tx.Transaction_Type === 'Refund') {
          refP += amtP; txCount++;
        } else if (tx.Transaction_Type === 'Adjustment') {
          adjP += amtP;
        }
      }
      var billedP = 0, pendingP = 0;
      for (var ci = 0; ci < charges.length; ci++) {
        var ch = charges[ci];
        if (ch.Charge_Status === 'Cancelled' || !matchFn(ch.Charge_Date)) continue;
        billedP += Validation.toPaise(ch.Net_Amount);
        pendingP += PackagesService.getChargeAccruedBreakdown(ch, packagesByPt[ch.Patient_ID] || []).effectiveDuePaise;
      }
      var modeBreakdown = {};
      for (var mk = 0; mk < modesList.length; mk++) {
        modeBreakdown[modesList[mk]] = Validation.fromPaise(modeP[modesList[mk]] || 0);
      }
      var totalP = directP + advP;
      return {
        totalEarning: Validation.fromPaise(totalP - refP),
        grossEarning: Validation.fromPaise(totalP),
        directPayments: Validation.fromPaise(directP),
        advanceDeposits: Validation.fromPaise(advP),
        refunds: Validation.fromPaise(refP),
        adjustments: Validation.fromPaise(adjP),
        netEarning: Validation.fromPaise(totalP - refP),
        totalBilled: Validation.fromPaise(billedP),
        pendingInRange: Validation.fromPaise(pendingP),
        txCount: txCount,
        modeBreakdown: modeBreakdown,
        modeCounts: modeCnt
      };
    }

    var targetMonth = (filters && filters.month && /^\d{4}-\d{2}$/.test(filters.month)) ? filters.month : Validation.monthKeyFromDate(today);
    var monthSummary = summarizeRange(function (d) { return String(d || '').slice(0, 7) === targetMonth; });
    monthSummary.month = targetMonth;

    var endDate = (filters && filters.endDate) ? String(filters.endDate) : today;
    var daysNum = Math.max(1, parseInt((filters && filters.days) || 10, 10) || 10);
    var startDate = (filters && filters.startDate) ? String(filters.startDate) : Validation.addDaysIST(endDate, -(daysNum - 1));
    if (startDate > endDate) { var tmpD = startDate; startDate = endDate; endDate = tmpD; }
    var periodSummary = summarizeRange(function (d) { return d && d >= startDate && d <= endDate; });
    periodSummary.startDate = startDate;
    periodSummary.endDate = endDate;
    periodSummary.days = daysNum;

    var filteredTransactions = payments.slice().reverse().filter(function (tx) {
      return tx.Transaction_Date >= startDate && tx.Transaction_Date <= endDate;
    }).slice(0, 200).map(function (tx) {
      var pt = patientMap[tx.Patient_ID] || {};
      return {
        Transaction_ID: tx.Transaction_ID,
        Patient_ID: tx.Patient_ID,
        Patient_Name: pt.Patient_Name || tx.Patient_ID,
        Phone_Number: pt.Phone_Number || '',
        Transaction_Date: tx.Transaction_Date,
        Transaction_Type: tx.Transaction_Type,
        Amount: Validation.roundMoney(tx.Amount),
        Payment_Mode: tx.Payment_Mode,
        Related_Charge_ID: tx.Related_Charge_ID,
        Notes: tx.Notes,
        Correction_Status: tx.Correction_Status,
        Recorded_By: tx.Recorded_By,
        Created_At: tx.Created_At
      };
    });

    return {
      totals: {
        totalOutstandingDues: Validation.fromPaise(totalClinicDuesPaise),
        totalAvailableAdvances: Validation.fromPaise(totalClinicAdvancePaise),
        todayCollected: Validation.fromPaise(Math.max(0, todayCollectedPaise - todayRefundsPaise)),
        patientsWithDuesCount: duesList.length,
        monthCollected: monthSummary.totalEarning,
        monthNet: monthSummary.netEarning,
        monthTxCount: monthSummary.txCount
      },
      monthSummary: monthSummary,
      periodSummary: periodSummary,
      duesList: duesList,
      advancesList: advancesList,
      recentTransactions: recentTransactions,
      filteredTransactions: filteredTransactions
    };
  }

  /**
   * Traceably voids an erroneous payment/deposit transaction without deleting history.
   * Reverses its allocations and recalculates affected charge balances.
   */
  function voidPaymentTransaction(transactionId, reason) {
    return Database.withLock(function () {
      var ctx = Security.requirePermission('charge.adjust');
      var cleanReason = Validation.cleanText(reason, 200);
      if (!cleanReason) throw new Error('Please provide a reason for voiding this transaction.');

      var payments = Database.readSheetObjects(CONFIG.SHEETS.PAYMENTS);
      var target = null;
      for (var i = 0; i < payments.length; i++) {
        if (payments[i].Transaction_ID === transactionId) {
          target = payments[i];
          break;
        }
      }
      if (!target) throw new Error('Transaction "' + transactionId + '" was not found.');
      if (target.Correction_Status === 'Voided') {
        throw new Error('This transaction is already marked Voided.');
      }

      // Guard against voiding an Advance Deposit if its advance credit has already been spent
      if (target.Transaction_Type === 'Advance Deposit') {
        var sumBefore = computePatientFinancialSummary(target.Patient_ID);
        if (Validation.toPaise(target.Amount) > Validation.toPaise(sumBefore.availableAdvance)) {
          throw new Error(
            'Cannot void this Advance Deposit of ₹' + target.Amount +
            ' because only ₹' + sumBefore.availableAdvance + ' advance remains unused.'
          );
        }
      }

      var allocations = Database.readSheetObjects(CONFIG.SHEETS.ALLOCATIONS).filter(function (a) {
        return a.Transaction_ID === transactionId && Validation.toPaise(a.Amount) > 0;
      });

      var affectedCharges = {};
      for (var j = 0; j < allocations.length; j++) {
        var al = allocations[j];
        affectedCharges[al.Charge_ID] = true;
        Database.updateRowById(CONFIG.SHEETS.ALLOCATIONS, 'Allocation_ID', al.Allocation_ID, {
          Amount: 0,
          Notes: Validation.cleanText((al.Notes ? al.Notes + ' | ' : '') + 'Voided by ' + ctx.email + ': ' + cleanReason, 200)
        });
      }

      var updatedTx = Database.updateRowById(CONFIG.SHEETS.PAYMENTS, 'Transaction_ID', transactionId, {
        Correction_Status: 'Voided',
        Notes: Validation.cleanText((target.Notes ? target.Notes + ' | ' : '') + '[VOIDED by ' + ctx.email + ': ' + cleanReason + ']', 250)
      });

      for (var chargeId in affectedCharges) {
        if (affectedCharges.hasOwnProperty(chargeId)) {
          ChargesService.recalculateChargeFromAllocations(chargeId);
        }
      }
      syncPackagePaymentTotals_(target.Patient_ID);

      var summaryAfter = computePatientFinancialSummary(target.Patient_ID);
      Security.logAudit('Payment', transactionId, 'VOID_PAYMENT', cleanReason, target, {
        Correction_Status: 'Voided',
        outstandingDues: summaryAfter.outstandingDues
      });

      return { transaction: updatedTx, financialSummary: summaryAfter };
    });
  }

  return {
    computePatientFinancialSummary: computePatientFinancialSummary,
    getMonthlyBillingStatus: getMonthlyBillingStatus,
    applyAdvanceToChargeInternal: applyAdvanceToChargeInternal,
    reverseAdvanceAllocationsForChargeInternal: reverseAdvanceAllocationsForChargeInternal,
    recordPaymentInternal: recordPaymentInternal,
    recordPayment: recordPayment,
    voidPaymentTransaction: voidPaymentTransaction,
    createMonthlyChargeAction: createMonthlyChargeAction,
    getPaymentsAndDuesOverview: getPaymentsAndDuesOverview
  };
})();
