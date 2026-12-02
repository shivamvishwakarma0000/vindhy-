/**
 * Charges.gs
 * Charge creation, monthly uniqueness enforcement, adjustments, and charge status recalculation.
 */

var ChargesService = (function () {
  function computeChargeStatus(netPaise, paidPaise, currentStatus) {
    if (currentStatus === 'Cancelled') return 'Cancelled';
    if (netPaise <= 0 || paidPaise >= netPaise) return 'Paid';
    if (paidPaise > 0) return 'Partially Paid';
    return 'Due';
  }

  function createCharge(params) {
    var patientId = Validation.cleanText(params.patientId, 30);
    if (!patientId) throw new Error('Patient ID is required to create a charge.');

    var chargeType = Validation.assertEnum(
      params.chargeType || 'Per-session',
      CONFIG.ENUMS.CHARGE_TYPES,
      'Charge Type'
    );
    var chargeDate = Validation.assertValidDate(params.chargeDate || Validation.todayIST(), 'Charge Date');
    var billingPeriod = params.billingPeriod
      ? Validation.cleanText(params.billingPeriod, 20)
      : Validation.monthKeyFromDate(chargeDate);

    var gross = Validation.assertNonNegativeMoney(params.grossAmount, 'Gross amount');
    var discount = Validation.assertNonNegativeMoney(params.discount || 0, 'Discount');
    var grossPaise = Validation.toPaise(gross);
    var discountPaise = Validation.toPaise(discount);

    if (discountPaise > grossPaise) {
      throw new Error('Discount cannot exceed the gross fee amount.');
    }

    var netPaise = grossPaise - discountPaise;
    var net = Validation.fromPaise(netPaise);

    // Enforce unique active Monthly charge per (Patient_ID, Billing_Period)
    if (chargeType === 'Monthly') {
      var existing = findActiveMonthlyCharge(patientId, billingPeriod);
      if (existing) {
        return { created: false, duplicateMonthlyPrevented: true, charge: existing };
      }
    }

    // Prevent duplicate charge for same attendance record
    if (params.relatedAttendanceId) {
      var allCharges = Database.readSheetObjects(CONFIG.SHEETS.CHARGES);
      for (var i = 0; i < allCharges.length; i++) {
        if (
          allCharges[i].Related_Attendance_ID === params.relatedAttendanceId &&
          allCharges[i].Charge_Status !== 'Cancelled'
        ) {
          return { created: false, duplicateAttendanceChargePrevented: true, charge: allCharges[i] };
        }
      }
    }

    var chargeId = Database.generateNextId('CHG', CONFIG.SHEETS.CHARGES, 'Charge_ID', 5);
    var status = computeChargeStatus(netPaise, 0, 'Due');
    var record = {
      Charge_ID: chargeId,
      Patient_ID: patientId,
      Charge_Date: chargeDate,
      Charge_Type: chargeType,
      Related_Attendance_ID: Validation.cleanText(params.relatedAttendanceId || '', 40),
      Billing_Period: billingPeriod,
      Description: Validation.cleanText(params.description || (chargeType + ' fee'), 200),
      Gross_Amount: gross,
      Discount: discount,
      Net_Amount: net,
      Amount_Paid: 0,
      Remaining_Due: net,
      Charge_Status: status,
      Created_At: Validation.nowTimestampIST()
    };

    Database.appendRowObject(CONFIG.SHEETS.CHARGES, record);
    return { created: true, charge: record };
  }

  function findActiveMonthlyCharge(patientId, billingPeriod) {
    var charges = Database.readSheetObjects(CONFIG.SHEETS.CHARGES);
    for (var i = 0; i < charges.length; i++) {
      var c = charges[i];
      if (
        c.Patient_ID === patientId &&
        c.Charge_Type === 'Monthly' &&
        String(c.Billing_Period) === String(billingPeriod) &&
        c.Charge_Status !== 'Cancelled'
      ) {
        return c;
      }
    }
    return null;
  }

  function ensureMonthlyCharge(patientId, billingPeriod, agreedMonthlyFee, chargeDate) {
    var period = Validation.cleanText(billingPeriod, 7);
    if (!/^\d{4}-\d{2}$/.test(period)) {
      throw new Error('Billing period must be in YYYY-MM format.');
    }
    var existing = findActiveMonthlyCharge(patientId, period);
    if (existing) {
      return { created: false, charge: existing };
    }
    return createCharge({
      patientId: patientId,
      chargeDate: chargeDate || (period + '-01'),
      chargeType: 'Monthly',
      billingPeriod: period,
      description: 'Monthly physiotherapy fee (' + period + ')',
      grossAmount: agreedMonthlyFee,
      discount: 0
    });
  }

  /**
   * Recomputes Amount_Paid, Remaining_Due, and Charge_Status directly from Payment_Allocations.
   */
  function recalculateChargeFromAllocations(chargeId) {
    var charges = Database.readSheetObjects(CONFIG.SHEETS.CHARGES);
    var target = null;
    for (var i = 0; i < charges.length; i++) {
      if (charges[i].Charge_ID === chargeId) {
        target = charges[i];
        break;
      }
    }
    if (!target) throw new Error('Charge not found: ' + chargeId);
    if (target.Charge_Status === 'Cancelled') return target;

    var allocations = Database.readSheetObjects(CONFIG.SHEETS.ALLOCATIONS);
    var paidPaise = 0;
    for (var j = 0; j < allocations.length; j++) {
      if (allocations[j].Charge_ID === chargeId) {
        paidPaise += Validation.toPaise(allocations[j].Amount);
      }
    }

    var netPaise = Validation.toPaise(target.Net_Amount);
    if (paidPaise > netPaise) paidPaise = netPaise;
    var remainingPaise = Math.max(0, netPaise - paidPaise);
    var newStatus = computeChargeStatus(netPaise, paidPaise, target.Charge_Status);

    return Database.updateRowById(CONFIG.SHEETS.CHARGES, 'Charge_ID', chargeId, {
      Amount_Paid: Validation.fromPaise(paidPaise),
      Remaining_Due: Validation.fromPaise(remainingPaise),
      Charge_Status: newStatus
    });
  }

  /**
   * Traceable manual fee adjustment or cancellation (Admin only).
   */
  function adjustCharge(chargeId, params) {
    return Database.withLock(function () {
      Security.requirePermission('charge.adjust');
      var charges = Database.readSheetObjects(CONFIG.SHEETS.CHARGES);
      var target = null;
      for (var i = 0; i < charges.length; i++) {
        if (charges[i].Charge_ID === chargeId) {
          target = charges[i];
          break;
        }
      }
      if (!target) throw new Error('Charge "' + chargeId + '" was not found.');

      var reason = Validation.cleanText(params.reason, 200);
      if (!reason) throw new Error('Please provide a reason for this charge adjustment.');

      var actionType = params.actionType || 'discount'; // 'discount' | 'update_gross' | 'cancel'
      var prevSnapshot = {
        Gross_Amount: target.Gross_Amount,
        Discount: target.Discount,
        Net_Amount: target.Net_Amount,
        Charge_Status: target.Charge_Status
      };

      if (actionType === 'cancel') {
        if (Validation.toPaise(target.Amount_Paid) > 0) {
          throw new Error('Cannot cancel a charge that already has payments allocated. Issue a refund or adjustment first.');
        }
        var cancelled = Database.updateRowById(CONFIG.SHEETS.CHARGES, 'Charge_ID', chargeId, {
          Charge_Status: 'Cancelled',
          Remaining_Due: 0,
          Description: Validation.cleanText(target.Description + ' [Cancelled: ' + reason + ']', 200)
        });
        Security.logAudit('Charge', chargeId, 'CANCEL_CHARGE', reason, prevSnapshot, cancelled);
        return cancelled;
      }

      var newGross = params.grossAmount !== undefined
        ? Validation.assertNonNegativeMoney(params.grossAmount, 'Gross amount')
        : Validation.assertNonNegativeMoney(target.Gross_Amount, 'Gross amount');
      var newDiscount = params.discount !== undefined
        ? Validation.assertNonNegativeMoney(params.discount, 'Discount')
        : Validation.assertNonNegativeMoney(target.Discount, 'Discount');

      var grossPaise = Validation.toPaise(newGross);
      var discountPaise = Validation.toPaise(newDiscount);
      if (discountPaise > grossPaise) {
        throw new Error('Discount cannot exceed gross amount.');
      }
      var netPaise = grossPaise - discountPaise;
      var paidPaise = Validation.toPaise(target.Amount_Paid);
      if (netPaise < paidPaise) {
        throw new Error('Adjusted net fee cannot be less than the amount already paid (₹' + Validation.fromPaise(paidPaise) + ').');
      }

      var remainingPaise = netPaise - paidPaise;
      var status = computeChargeStatus(netPaise, paidPaise, 'Due');
      var updated = Database.updateRowById(CONFIG.SHEETS.CHARGES, 'Charge_ID', chargeId, {
        Gross_Amount: newGross,
        Discount: newDiscount,
        Net_Amount: Validation.fromPaise(netPaise),
        Remaining_Due: Validation.fromPaise(remainingPaise),
        Charge_Status: status,
        Description: Validation.cleanText(target.Description + ' [Adj: ' + reason + ']', 200)
      });

      Security.logAudit('Charge', chargeId, 'ADJUST_CHARGE', reason, prevSnapshot, updated);
      return updated;
    });
  }

  function createCustomCharge(payload) {
    return Database.withLock(function () {
      Security.requirePermission('payment.record');
      var patientId = Validation.cleanText(payload.patientId, 30);
      PatientsService.getPatientByIdOrThrow(patientId);
      var chargeType = Validation.assertEnum(
        payload.chargeType || 'Other agreed fee',
        CONFIG.ENUMS.CHARGE_TYPES,
        'Charge Type'
      );
      var res = createCharge({
        patientId: patientId,
        chargeDate: payload.chargeDate || Validation.todayIST(),
        chargeType: chargeType,
        billingPeriod: payload.billingPeriod || '',
        description: Validation.cleanText(payload.description || (chargeType + ' charge'), 200),
        grossAmount: Validation.assertPositiveMoney(payload.grossAmount, 'Charge amount'),
        discount: payload.discount || 0
      });
      Security.logAudit('Charge', res.charge.Charge_ID, 'CREATE_CUSTOM_CHARGE',
        'Created ' + chargeType + ' charge of ₹' + res.charge.Net_Amount + ' for ' + patientId, null, res.charge);
      return res.charge;
    });
  }

  return {
    computeChargeStatus: computeChargeStatus,
    createCharge: createCharge,
    createCustomCharge: createCustomCharge,
    findActiveMonthlyCharge: findActiveMonthlyCharge,
    ensureMonthlyCharge: ensureMonthlyCharge,
    recalculateChargeFromAllocations: recalculateChargeFromAllocations,
    adjustCharge: adjustCharge
  };
})();
