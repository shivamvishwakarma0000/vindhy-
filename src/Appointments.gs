/**
 * Appointments.gs
 * Follow-up scheduling, rescheduling with history preservation, and follow-up dashboard lists.
 */

var AppointmentsService = (function () {
  function createAppointmentInternal(payload) {
    var patientId = Validation.cleanText(payload.patientId, 30);
    if (!patientId) throw new Error('Patient ID is required.');
    var pt = PatientsService.getPatientByIdOrThrow(patientId);

    var appDate = Validation.assertValidDate(payload.appointmentDate, 'Appointment date');
    var appType = Validation.assertEnum(
      payload.appointmentType || (pt.First_Visit_Date ? 'Regular follow-up' : 'New patient appointment'),
      CONFIG.ENUMS.APPOINTMENT_TYPES,
      'Appointment Type'
    );
    var appStatus = Validation.assertEnum(
      payload.appointmentStatus || 'Scheduled',
      CONFIG.ENUMS.APPOINTMENT_STATUS,
      'Appointment Status'
    );
    var notes = Validation.cleanText(payload.notes || '', 250);

    // Avoid accidental duplicate Scheduled appointment on exact same date for same patient
    if (appStatus === 'Scheduled' && appType !== 'Walk-in') {
      var existing = Database.readSheetObjects(CONFIG.SHEETS.APPOINTMENTS);
      for (var i = 0; i < existing.length; i++) {
        var e = existing[i];
        if (
          e.Patient_ID === patientId &&
          e.Appointment_Date === appDate &&
          e.Appointment_Status === 'Scheduled'
        ) {
          return e;
        }
      }
    }

    var now = Validation.nowTimestampIST();
    var appId = Database.generateNextId('APT', CONFIG.SHEETS.APPOINTMENTS, 'Appointment_ID', 5);
    var record = {
      Appointment_ID: appId,
      Patient_ID: patientId,
      Appointment_Date: appDate,
      Appointment_Type: appType,
      Appointment_Status: appStatus,
      Created_At: now,
      Updated_At: now,
      Notes: notes
    };

    Database.appendRowObject(CONFIG.SHEETS.APPOINTMENTS, record);

    if (appStatus === 'Scheduled') {
      Database.updateRowById(CONFIG.SHEETS.PATIENTS, 'Patient_ID', patientId, {
        Next_Followup_Date: appDate,
        Updated_At: now
      });
    }

    return record;
  }

  function createAppointment(payload) {
    return Database.withLock(function () {
      Security.requirePermission('appointment.write');
      var created = createAppointmentInternal(payload);
      Security.logAudit('Appointment', created.Appointment_ID, 'CREATE_APPOINTMENT',
        'Scheduled ' + created.Appointment_Type + ' for ' + created.Patient_ID + ' on ' + created.Appointment_Date,
        null, created
      );
      return created;
    });
  }

  /**
   * Preserves appointment history by marking the previous appointment 'Rescheduled'
   * and creating a fresh 'Scheduled' appointment on the new date.
   */
  function rescheduleAppointment(appointmentId, newDate, notes) {
    return Database.withLock(function () {
      Security.requirePermission('appointment.write');
      var validDate = Validation.assertValidDate(newDate, 'New follow-up date');
      var all = Database.readSheetObjects(CONFIG.SHEETS.APPOINTMENTS);
      var target = null;
      for (var i = 0; i < all.length; i++) {
        if (all[i].Appointment_ID === appointmentId) {
          target = all[i];
          break;
        }
      }
      if (!target) throw new Error('Appointment "' + appointmentId + '" was not found.');

      var now = Validation.nowTimestampIST();
      var cleanNotes = Validation.cleanText(notes || ('Rescheduled to ' + validDate), 250);

      // Preserve original historical appointment record
      Database.updateRowById(CONFIG.SHEETS.APPOINTMENTS, 'Appointment_ID', appointmentId, {
        Appointment_Status: 'Rescheduled',
        Updated_At: now,
        Notes: Validation.cleanText((target.Notes ? target.Notes + ' | ' : '') + 'Rescheduled to ' + validDate + (notes ? ': ' + notes : ''), 250)
      });

      var newApp = createAppointmentInternal({
        patientId: target.Patient_ID,
        appointmentDate: validDate,
        appointmentType: 'Rescheduled',
        appointmentStatus: 'Scheduled',
        notes: cleanNotes
      });

      Security.logAudit('Appointment', appointmentId, 'RESCHEDULE_APPOINTMENT',
        'Rescheduled from ' + target.Appointment_Date + ' to ' + validDate,
        { Appointment_Date: target.Appointment_Date, Appointment_Status: target.Appointment_Status },
        newApp
      );

      return { oldAppointmentId: appointmentId, newAppointment: newApp };
    });
  }

  /**
   * Schedule or update next follow-up directly for a patient without deleting past appointments.
   */
  function schedulePatientFollowup(patientId, newDate, notes) {
    return Database.withLock(function () {
      Security.requirePermission('appointment.write');
      var validDate = Validation.assertValidDate(newDate, 'Follow-up date');
      var all = Database.readSheetObjects(CONFIG.SHEETS.APPOINTMENTS);
      var today = Validation.todayIST();

      // Mark any existing future/today open Scheduled appointment as Rescheduled so history is preserved
      var openFuture = all.filter(function (a) {
        return a.Patient_ID === patientId && a.Appointment_Status === 'Scheduled' && a.Appointment_Date >= today;
      });
      var now = Validation.nowTimestampIST();
      for (var i = 0; i < openFuture.length; i++) {
        if (openFuture[i].Appointment_Date === validDate) {
          return { appointment: openFuture[i], updatedExisting: true };
        }
        Database.updateRowById(CONFIG.SHEETS.APPOINTMENTS, 'Appointment_ID', openFuture[i].Appointment_ID, {
          Appointment_Status: 'Rescheduled',
          Updated_At: now,
          Notes: Validation.cleanText((openFuture[i].Notes ? openFuture[i].Notes + ' | ' : '') + 'Changed follow-up to ' + validDate, 250)
        });
      }

      var created = createAppointmentInternal({
        patientId: patientId,
        appointmentDate: validDate,
        appointmentType: 'Regular follow-up',
        appointmentStatus: 'Scheduled',
        notes: notes || 'Follow-up scheduled'
      });

      Security.logAudit('Appointment', created.Appointment_ID, 'SCHEDULE_FOLLOWUP',
        'Scheduled follow-up for ' + patientId + ' on ' + validDate, null, created);
      return { appointment: created, updatedExisting: false };
    });
  }

  function cancelAppointment(appointmentId, reason) {
    return Database.withLock(function () {
      Security.requirePermission('appointment.write');
      var now = Validation.nowTimestampIST();
      var updated = Database.updateRowById(CONFIG.SHEETS.APPOINTMENTS, 'Appointment_ID', appointmentId, {
        Appointment_Status: 'Cancelled',
        Updated_At: now,
        Notes: Validation.cleanText(reason || 'Cancelled', 250)
      });
      Security.logAudit('Appointment', appointmentId, 'CANCEL_APPOINTMENT', reason || 'Cancelled', null, updated);
      return updated;
    });
  }

  function getFollowupsDashboard(referenceDateStr) {
    Security.requirePermission('appointment.read');
    var refDate = Validation.assertOptionalDate(referenceDateStr, 'Reference date') || Validation.todayIST();
    var tomorrow = Validation.addDaysIST(refDate, 1);
    var upcomingEnd = Validation.addDaysIST(refDate, 14);
    var inactiveDays = parseInt(SettingsService.getCachedSetting('inactive_days_threshold', '14'), 10) || 14;
    var inactiveCutoff = Validation.addDaysIST(refDate, -inactiveDays);

    var patients = Database.readSheetObjects(CONFIG.SHEETS.PATIENTS);
    var appointments = Database.readSheetObjects(CONFIG.SHEETS.APPOINTMENTS);
    var attendance = Database.readSheetObjects(CONFIG.SHEETS.ATTENDANCE);

    var ptMap = {};
    for (var i = 0; i < patients.length; i++) {
      ptMap[patients[i].Patient_ID] = patients[i];
    }

    var allowMultiple = SettingsService.getCachedSetting('allow_multiple_sessions_per_day', 'false') === 'true';
    var lastVisitByPt = {};
    var presentDateMap = {};
    for (var a = 0; a < attendance.length; a++) {
      if (attendance[a].Attendance_Status === 'Present') {
        var pid = attendance[a].Patient_ID;
        if (!presentDateMap[pid]) presentDateMap[pid] = {};
        presentDateMap[pid][attendance[a].Visit_Date] = true;
        if (!lastVisitByPt[pid] || attendance[a].Visit_Date > lastVisitByPt[pid]) {
          lastVisitByPt[pid] = attendance[a].Visit_Date;
        }
      }
    }

    var futureScheduledByPt = {};
    for (var f = 0; f < appointments.length; f++) {
      var ap = appointments[f];
      if (ap.Appointment_Status === 'Scheduled' && ap.Appointment_Date >= refDate) {
        if (!allowMultiple && presentDateMap[ap.Patient_ID] && presentDateMap[ap.Patient_ID][ap.Appointment_Date]) continue;
        futureScheduledByPt[ap.Patient_ID] = true;
      }
    }

    var todayList = [];
    var tomorrowList = [];
    var upcomingList = [];
    var overdueList = [];
    var missedList = [];

    function enrichApp(ap) {
      var pt = ptMap[ap.Patient_ID] || {};
      return {
        Appointment_ID: ap.Appointment_ID,
        Patient_ID: ap.Patient_ID,
        Patient_Name: pt.Patient_Name || ap.Patient_ID,
        Phone_Number: pt.Phone_Number || '',
        Patient_Status: pt.Patient_Status || '',
        Fee_Type: pt.Fee_Type || '',
        Appointment_Date: ap.Appointment_Date,
        Appointment_Type: ap.Appointment_Type,
        Appointment_Status: ap.Appointment_Status,
        Notes: ap.Notes || '',
        Is_New_Patient: !pt.First_Visit_Date,
        Last_Visit_Date: lastVisitByPt[ap.Patient_ID] || ''
      };
    }

    for (var j = 0; j < appointments.length; j++) {
      var app = appointments[j];
      var pt = ptMap[app.Patient_ID];
      if (pt && (pt.Patient_Status === 'Inactive' || pt.Patient_Status === 'Completed')) {
        // Still show if scheduled specifically for today/tomorrow/upcoming
        if (app.Appointment_Status !== 'Scheduled' || app.Appointment_Date < refDate) {
          continue;
        }
      }

      if (app.Appointment_Status === 'Scheduled') {
        if (!allowMultiple && presentDateMap[app.Patient_ID] && presentDateMap[app.Patient_ID][app.Appointment_Date]) {
          continue;
        }
        if (app.Appointment_Date === refDate) {
          todayList.push(enrichApp(app));
        } else if (app.Appointment_Date === tomorrow) {
          tomorrowList.push(enrichApp(app));
        } else if (app.Appointment_Date > tomorrow && app.Appointment_Date <= upcomingEnd) {
          upcomingList.push(enrichApp(app));
        } else if (app.Appointment_Date < refDate) {
          overdueList.push(enrichApp(app));
        }
      } else if (app.Appointment_Status === 'Absent') {
        // Missed appointment: patient was absent and has no newer visit or scheduled future follow-up
        var lastVis = lastVisitByPt[app.Patient_ID] || '';
        if (!futureScheduledByPt[app.Patient_ID] && (!lastVis || lastVis < app.Appointment_Date)) {
          missedList.push(enrichApp(app));
        }
      }
    }

    // Patients with no recent visits (Active patients with no future schedule and no visit since inactiveCutoff)
    var noRecentVisits = [];
    for (var k = 0; k < patients.length; k++) {
      var p = patients[k];
      if (p.Patient_Status !== 'Active') continue;
      if (futureScheduledByPt[p.Patient_ID]) continue;
      var lastV = lastVisitByPt[p.Patient_ID] || p.Registration_Date;
      if (lastV && lastV <= inactiveCutoff) {
        noRecentVisits.push({
          Patient_ID: p.Patient_ID,
          Patient_Name: p.Patient_Name,
          Phone_Number: p.Phone_Number,
          Last_Visit_Date: lastVisitByPt[p.Patient_ID] || 'Never visited',
          Registration_Date: p.Registration_Date,
          Primary_Reason: p.Primary_Reason,
          Fee_Type: p.Fee_Type
        });
      }
    }

    upcomingList.sort(function (a, b) { return a.Appointment_Date < b.Appointment_Date ? -1 : 1; });
    overdueList.sort(function (a, b) { return a.Appointment_Date > b.Appointment_Date ? -1 : 1; });
    missedList.sort(function (a, b) { return a.Appointment_Date > b.Appointment_Date ? -1 : 1; });

    return {
      referenceDate: refDate,
      tomorrowDate: tomorrow,
      inactiveDaysThreshold: inactiveDays,
      today: todayList,
      tomorrow: tomorrowList,
      upcoming: upcomingList,
      overdue: overdueList,
      missed: missedList,
      noRecentVisits: noRecentVisits
    };
  }

  return {
    createAppointmentInternal: createAppointmentInternal,
    createAppointment: createAppointment,
    rescheduleAppointment: rescheduleAppointment,
    schedulePatientFollowup: schedulePatientFollowup,
    cancelAppointment: cancelAppointment,
    getFollowupsDashboard: getFollowupsDashboard
  };
})();
