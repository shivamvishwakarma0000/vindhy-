/**
 * Code.gs
 * Web App entry point (doGet) and secure server RPC endpoints called via google.script.run.
 */

function decodeWebRpcPayload_(params) {
  if (!params) return {};
  if (params.p) {
    var b64 = String(params.p).replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    var decoded = Utilities.newBlob(Utilities.base64Decode(b64)).getDataAsString('UTF-8');
    return JSON.parse(decoded || '{}');
  }
  if (params.payload) {
    return JSON.parse(String(params.payload));
  }
  return {
    fn: params.fn ? String(params.fn) : '',
    args: params.args ? JSON.parse(String(params.args)) : []
  };
}

function dispatchWebRpc_(payload) {
  try {
    var fn = payload && payload.fn ? String(payload.fn) : '';
    var args = Array.isArray(payload && payload.args) ? payload.args : [];
    if (fn === 'apiPing') {
      return { ok: true, data: { pong: true, time: Date.now() } };
    } else if (fn === 'apiCheckLockStatus') {
      return apiCheckLockStatus(args[0], args[1], args[2]);
    } else if (fn === 'apiUnlockClinic') {
      return apiUnlockClinic(args[0], args[1], args[2]);
    } else if (fn === 'apiRpc') {
      return apiRpc(args[0], args[1], args[2]);
    }
    return { ok: false, error: 'Unsupported API endpoint: ' + fn };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : 'Invalid request payload.' };
  }
}

function doGet(e) {
  var params = (e && e.parameter) ? e.parameter : null;
  if (params && (params.rpc || params.callback)) {
    var result;
    try {
      result = dispatchWebRpc_(decodeWebRpcPayload_(params));
    } catch (err) {
      result = { ok: false, error: err && err.message ? err.message : 'Invalid RPC request.' };
    }
    var cb = params.callback ? String(params.callback).trim() : '';
    if (cb) {
      if (!/^[A-Za-z_$][A-Za-z0-9_$]{0,64}$/.test(cb)) {
        return ContentService
          .createTextOutput(JSON.stringify({ ok: false, error: 'Invalid callback identifier.' }))
          .setMimeType(ContentService.MimeType.JSON);
      }
      return ContentService
        .createTextOutput(cb + '(' + JSON.stringify(result) + ');')
        .setMimeType(ContentService.MimeType.JAVASCRIPT);
    }
    return ContentService
      .createTextOutput(JSON.stringify(result))
      .setMimeType(ContentService.MimeType.JSON);
  }
  var template = HtmlService.createTemplateFromFile('Index');
  template.appName = CONFIG.APP_NAME;
  template.clinicName = CONFIG.CLINIC_NAME;
  template.clinicTagline = CONFIG.CLINIC_TAGLINE;
  return template
    .evaluate()
    .setTitle('Vindhy — ' + CONFIG.CLINIC_NAME)
    .setFaviconUrl('https://shivamvishwakarma0000.github.io/vindhy-/favicon-32.png')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no');
}

function include(filename) {
  return HtmlService.createHtmlOutputFromFile(filename).getContent();
}

/**
 * Cookie-free JSON API endpoint for standalone PWA / Incognito / multi-account browsers.
 * Enforces the exact same session token and clinic password rules as google.script.run.
 */
function doPost(e) {
  var result;
  try {
    var raw = e && e.postData && e.postData.contents ? String(e.postData.contents) : '{}';
    result = dispatchWebRpc_(JSON.parse(raw));
  } catch (err) {
    result = { ok: false, error: err && err.message ? err.message : 'Invalid request payload.' };
  }
  return ContentService
    .createTextOutput(JSON.stringify(result))
    .setMimeType(ContentService.MimeType.JSON);
}

function authorizeGeminiPermission() {
  var res = apiAskGeminiAi('Reply with OK if connected.', { status: 'permission_check' }, []);
  Logger.log(JSON.stringify(res));
  return res;
}

/**
 * Central API wrapper enforcing session lock, permission validation, and safe error formatting.
 */
function executeApi_(permissionAction, fn) {
  try {
    Security.assertSessionUnlockedForWeb();
    if (permissionAction) {
      Security.requirePermission(permissionAction);
    }
    var result = fn();
    return { ok: true, data: result };
  } catch (err) {
    Logger.log('API Error [' + (permissionAction || 'public') + ']: ' + err.message + '\n' + (err.stack || ''));
    return {
      ok: false,
      error: err && err.message ? err.message : 'An unexpected error occurred. Please try again.'
    };
  }
}

function stripRowMeta_(rows, ctx, redact) {
  var needRedact = !!redact && !(ctx && ctx.canViewClinicalNotes);
  var out = new Array(rows.length);
  for (var i = 0; i < rows.length; i++) {
    var src = needRedact ? Security.redactClinicalFieldsIfRestricted(ctx, rows[i]) : rows[i];
    var clean = {};
    for (var k in src) {
      if (src.hasOwnProperty(k) && k !== '_rowNumber') {
        clean[k] = src[k];
      }
    }
    out[i] = clean;
  }
  return out;
}

function getSnapCacheVer_() {
  try {
    var v = CacheService.getScriptCache().get('CLINIC_SNAP_VER');
    if (v) return v;
    var initVer = String(Date.now());
    CacheService.getScriptCache().put('CLINIC_SNAP_VER', initVer, 21600);
    return initVer;
  } catch (e) {
    return '1';
  }
}

function bumpSnapCacheVer_() {
  var nextVer = String(Date.now()) + '_' + Math.floor(Math.random() * 1000);
  try {
    CacheService.getScriptCache().put('CLINIC_SNAP_VER', nextVer, 21600);
  } catch (e) {
    // ignore cache errors
  }
  return nextVer;
}

function hashSnapshotCore_(snap) {
  var core = JSON.stringify([
    snap.settings,
    snap.patients,
    snap.appointments,
    snap.attendance,
    snap.charges,
    snap.payments,
    snap.allocations,
    snap.packages,
    snap.treatmentRecords,
    snap.homeVisit
  ]);
  var h = 2166136261;
  for (var i = 0; i < core.length; i++) {
    h ^= core.charCodeAt(i);
    h = (h + (h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24)) >>> 0;
  }
  return h.toString(36) + ':' + core.length;
}

function getCachedClinicSnapshotOnly_(role) {
  try {
    var cacheKey = 'CLINIC_SNAP_' + getSnapCacheVer_() + '_' + (role || 'Admin');
    var cached = CacheService.getScriptCache().get(cacheKey);
    return cached ? JSON.parse(cached) : null;
  } catch (e) {
    return null;
  }
}

function buildClinicSnapshot_(forceFresh) {
  if (!Database.isConfigured()) return null;
  if (forceFresh && Database.invalidateSheetCache) {
    Database.invalidateSheetCache(null, true);
  }
  var ctx = Security.getUserContext();
  var ver = getSnapCacheVer_();
  var cacheKey = 'CLINIC_SNAP_' + ver + '_' + ctx.role;
  var cache = CacheService.getScriptCache();
  if (!forceFresh) {
    try {
      var cached = cache.get(cacheKey);
      if (cached) return JSON.parse(cached);
    } catch (e) {
      // ignore cache read issues
    }
  }

  var id = Database.getSpreadsheetId();
  var dbStatus = null;
  try {
    var cachedValid = cache.get('DB_VALID_' + id);
    if (cachedValid) {
      var parsedV = JSON.parse(cachedValid);
      if (parsedV && parsedV.valid) dbStatus = parsedV;
    }
  } catch (e) {}

  var batchSheets = [
    CONFIG.SHEETS.SETTINGS,
    CONFIG.SHEETS.PATIENTS,
    CONFIG.SHEETS.APPOINTMENTS,
    CONFIG.SHEETS.ATTENDANCE,
    CONFIG.SHEETS.CHARGES,
    CONFIG.SHEETS.PAYMENTS,
    CONFIG.SHEETS.ALLOCATIONS,
    CONFIG.SHEETS.PACKAGES,
    CONFIG.SHEETS.TREATMENT_RECORDS
  ];
  var batchData;
  try {
    batchData = Database.readSheetsBatch(batchSheets);
  } catch (batchErr) {
    dbStatus = Database.validateDatabase();
    if (!dbStatus.valid) return null;
    throw batchErr;
  }

  if (!dbStatus) {
    dbStatus = Database.validateDatabase();
    if (!dbStatus.valid) return null;
  }

  var settingsMap = SettingsService.getAllSettingsMapSafe();
  try {
    if (!cache.get('NIGHTLY_BACKUP_TRIG_OK')) {
      if (BackupService.ensureNightlyEssentialBackupTrigger()) {
        cache.put('NIGHTLY_BACKUP_TRIG_OK', '1', 21600);
      }
    }
  } catch (e) {}
  PackagesService.reconcileAllActivePackageOverlaps(
    batchData[CONFIG.SHEETS.PACKAGES] || [],
    batchData[CONFIG.SHEETS.CHARGES] || [],
    batchData[CONFIG.SHEETS.ATTENDANCE] || [],
    settingsMap && settingsMap.allow_multiple_sessions_per_day === 'true',
    batchData[CONFIG.SHEETS.PATIENTS] || []
  );
  var todayStr = Validation.todayIST();
  var snap = {
    syncVer: ver,
    syncedAt: Validation.nowTimestampIST(),
    today: todayStr,
    currentMonth: Validation.monthKeyFromDate(todayStr),
    dbStatus: dbStatus,
    settings: Security.sanitizePublicSettings(settingsMap),
    settingsList: [],
    patients: stripRowMeta_(batchData[CONFIG.SHEETS.PATIENTS] || [], ctx, true),
    appointments: stripRowMeta_(batchData[CONFIG.SHEETS.APPOINTMENTS] || [], ctx, false),
    attendance: stripRowMeta_(batchData[CONFIG.SHEETS.ATTENDANCE] || [], ctx, true),
    charges: stripRowMeta_(batchData[CONFIG.SHEETS.CHARGES] || [], ctx, false),
    payments: stripRowMeta_(batchData[CONFIG.SHEETS.PAYMENTS] || [], ctx, false),
    allocations: stripRowMeta_(batchData[CONFIG.SHEETS.ALLOCATIONS] || [], ctx, false),
    packages: stripRowMeta_(batchData[CONFIG.SHEETS.PACKAGES] || [], ctx, false),
    treatmentRecords: stripRowMeta_(batchData[CONFIG.SHEETS.TREATMENT_RECORDS] || [], ctx, true),
    homeVisit: {
      patients: stripRowMeta_(Database.readSheetObjectsOptional(CONFIG.SHEETS.HV_PATIENTS), ctx, true),
      logs: stripRowMeta_(Database.readSheetObjectsOptional(CONFIG.SHEETS.HV_LOGS), ctx, true),
      payments: stripRowMeta_(Database.readSheetObjectsOptional(CONFIG.SHEETS.HV_PAYMENTS), ctx, false)
    }
  };

  try {
    var newHash = hashSnapshotCore_(snap);
    var hashKey = 'CLINIC_SNAP_HASH_' + ctx.role;
    var prevHash = cache.get(hashKey);
    var hashUnchanged = !!(prevHash && prevHash === newHash);
    if (forceFresh && prevHash && !hashUnchanged) {
      ver = bumpSnapCacheVer_();
      snap.syncVer = ver;
      cacheKey = 'CLINIC_SNAP_' + ver + '_' + ctx.role;
    }
    cache.put(hashKey, newHash, 1800);
    var jsonStr = JSON.stringify(snap);
    if (jsonStr.length < 95000) {
      cache.put(cacheKey, jsonStr, 1800);
    }
    snap._liveHashUnchanged = hashUnchanged;
  } catch (e) {
    // ignore CacheService 100KB limit
  }
  return snap;
}

function buildPartialSnapshot_(sheetKeys) {
  if (!Database.isConfigured()) return null;
  var ctx = Security.getUserContext();
  var out = { syncedAt: Validation.nowTimestampIST() };
  var keys = Array.isArray(sheetKeys) ? sheetKeys : [];
  for (var i = 0; i < keys.length; i++) {
    var k = keys[i];
    if (k === 'patients') out.patients = stripRowMeta_(Database.readSheetObjects(CONFIG.SHEETS.PATIENTS), ctx, true);
    else if (k === 'appointments') out.appointments = stripRowMeta_(Database.readSheetObjects(CONFIG.SHEETS.APPOINTMENTS), ctx, false);
    else if (k === 'attendance') out.attendance = stripRowMeta_(Database.readSheetObjects(CONFIG.SHEETS.ATTENDANCE), ctx, true);
    else if (k === 'charges') out.charges = stripRowMeta_(Database.readSheetObjects(CONFIG.SHEETS.CHARGES), ctx, false);
    else if (k === 'payments') out.payments = stripRowMeta_(Database.readSheetObjects(CONFIG.SHEETS.PAYMENTS), ctx, false);
    else if (k === 'allocations') out.allocations = stripRowMeta_(Database.readSheetObjects(CONFIG.SHEETS.ALLOCATIONS), ctx, false);
    else if (k === 'packages') out.packages = stripRowMeta_(Database.readSheetObjects(CONFIG.SHEETS.PACKAGES), ctx, false);
    else if (k === 'treatmentRecords') out.treatmentRecords = stripRowMeta_(Database.readSheetObjects(CONFIG.SHEETS.TREATMENT_RECORDS), ctx, true);
    else if (k === 'homeVisit') {
      out.homeVisit = {
        patients: stripRowMeta_(Database.readSheetObjectsOptional(CONFIG.SHEETS.HV_PATIENTS), ctx, true),
        logs: stripRowMeta_(Database.readSheetObjectsOptional(CONFIG.SHEETS.HV_LOGS), ctx, true),
        payments: stripRowMeta_(Database.readSheetObjectsOptional(CONFIG.SHEETS.HV_PAYMENTS), ctx, false)
      };
    }
  }
  return out;
}

function buildBootstrapPayload_(selectedDate, fastMode) {
  var ctx = Security.getUserContext();
  var configured = Database.isConfigured();
  var dbStatus = { valid: configured, deferred: true, issues: configured ? [] : ['Spreadsheet ID not configured yet.'] };
  if (configured && !fastMode) {
    dbStatus = Database.validateDatabase();
  } else if (configured && fastMode) {
    try {
      var cachedValid = CacheService.getScriptCache().get('DB_VALID_' + Database.getSpreadsheetId());
      if (cachedValid) {
        var parsedV = JSON.parse(cachedValid);
        if (parsedV && parsedV.valid) dbStatus = parsedV;
      }
    } catch (e) {}
  }
  var settings = Security.sanitizePublicSettings(SettingsService.getAllSettingsMapSafe());
  var warmSnap = (fastMode && configured && dbStatus.valid) ? getCachedClinicSnapshotOnly_(ctx.role) : null;
  var snapshot = warmSnap || ((!fastMode && configured && dbStatus.valid) ? buildClinicSnapshot_(false) : null);
  var dashboard = (!fastMode && configured && dbStatus.valid && !snapshot) ? ReportsService.getDashboardSummary(selectedDate) : null;

  var currentVer = (snapshot && snapshot.syncVer) ? snapshot.syncVer : getSnapCacheVer_();
  return {
    user: ctx,
    configured: configured,
    dbStatus: dbStatus,
    today: Validation.todayIST(),
    currentMonth: Validation.monthKeyFromDate(Validation.todayIST()),
    settings: settings,
    enums: CONFIG.ENUMS,
    dashboard: dashboard,
    snapshot: snapshot,
    syncVer: currentVer,
    fastDeferred: !!fastMode && !snapshot
  };
}

/**
 * Fast initial lock check: if already unlocked via valid token or password disabled,
 * returns bootstrapData in the same single round-trip (eliminating extra loading).
 */
function apiCheckLockStatus(token, selectedDate, fastMode) {
  try {
    var required = Security.isPasswordRequired();
    var valid = Security.validateSessionToken(token);
    if (!required || valid) {
      return {
        ok: true,
        data: {
          locked: false,
          passwordRequired: required,
          bootstrapData: buildBootstrapPayload_(selectedDate, !!fastMode)
        }
      };
    }
    return {
      ok: true,
      data: {
        locked: true,
        passwordRequired: true,
        clinicName: CONFIG.CLINIC_NAME,
        clinicTagline: CONFIG.CLINIC_TAGLINE
      }
    };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : 'Unable to initialize clinic session.' };
  } finally {
    Security.clearRequestSession();
  }
}

/**
 * Verifies clinic passcode server-side, issues a persistent 30-day device token,
 * and returns bootstrapData (or fast metadata when fastMode=true) in 1 round-trip.
 */
function apiUnlockClinic(password, selectedDate, fastMode) {
  try {
    var auth = Security.verifyClinicPassword(password);
    return {
      ok: true,
      data: {
        token: auth.token,
        bootstrapData: buildBootstrapPayload_(selectedDate, !!fastMode)
      }
    };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : 'Incorrect clinic password.' };
  } finally {
    Security.clearRequestSession();
  }
}

/**
 * Authenticated Web App RPC dispatcher. Validates session token on every request.
 */
function apiRpc(token, fnName, args) {
  var allowed = {
    apiGetBootstrapData: apiGetBootstrapData,
    apiGetClinicSnapshot: apiGetClinicSnapshot,
    apiSyncIfChanged: apiSyncIfChanged,
    apiSetSpreadsheetId: apiSetSpreadsheetId,
    apiRunSetupDatabase: apiRunSetupDatabase,
    apiValidateDatabase: apiValidateDatabase,
    apiGetDashboard: apiGetDashboard,
    apiSearchPatients: apiSearchPatients,
    apiCheckDuplicatePatient: apiCheckDuplicatePatient,
    apiRegisterPatient: apiRegisterPatient,
    apiUpdatePatient: apiUpdatePatient,
    apiDeleteDroppedPatient: apiDeleteDroppedPatient,
    apiSaveTreatmentRecord: apiSaveTreatmentRecord,
    apiGetPatientProfile: apiGetPatientProfile,
    apiGetDailyAttendance: apiGetDailyAttendance,
    apiGetAttendanceBillingPreview: apiGetAttendanceBillingPreview,
    apiMarkAttendance: apiMarkAttendance,
    apiCorrectAttendance: apiCorrectAttendance,
    apiCloseDay: apiCloseDay,
    apiCleanupDuplicateAttendance: apiCleanupDuplicateAttendance,
    apiGetEndOfDaySummary: apiGetEndOfDaySummary,
    apiGetFollowups: apiGetFollowups,
    apiCreateAppointment: apiCreateAppointment,
    apiRescheduleAppointment: apiRescheduleAppointment,
    apiSchedulePatientFollowup: apiSchedulePatientFollowup,
    apiCancelAppointment: apiCancelAppointment,
    apiGetPaymentsOverview: apiGetPaymentsOverview,
    apiRecordPayment: apiRecordPayment,
    apiVoidPayment: apiVoidPayment,
    apiCreateMonthlyCharge: apiCreateMonthlyCharge,
    apiCreateCustomCharge: apiCreateCustomCharge,
    apiAdjustCharge: apiAdjustCharge,
    apiCreateSessionPackage: apiCreateSessionPackage,
    apiUpdateSessionPackage: apiUpdateSessionPackage,
    apiDeletePackage: apiDeletePackage,
    apiCleanupDuplicatePackages: apiCleanupDuplicatePackages,
    apiGetDailyReport: apiGetDailyReport,
    apiGetMonthlyReport: apiGetMonthlyReport,
    apiExportReportCsv: apiExportReportCsv,
    apiGetSettings: apiGetSettings,
    apiSaveSettings: apiSaveSettings,
    apiRunManualBackup: apiRunManualBackup,
    apiConfigureScheduledBackup: apiConfigureScheduledBackup,
    apiExportAllCsv: apiExportAllCsv,
    apiGetAuditLogs: apiGetAuditLogs,
    apiAskGeminiAi: apiAskGeminiAi,
    apiGetHomeVisitData: apiGetHomeVisitData,
    apiRegisterHvPatient: apiRegisterHvPatient,
    apiUpdateHvPatient: apiUpdateHvPatient,
    apiDeleteHvPatient: apiDeleteHvPatient,
    apiMarkHvVisit: apiMarkHvVisit,
    apiUpdateHvVisitLog: apiUpdateHvVisitLog,
    apiDeleteHvVisitLog: apiDeleteHvVisitLog,
    apiRecordHvPayment: apiRecordHvPayment
  };

  var WRITE_SHEET_MAP = {
    apiSetSpreadsheetId: 'ALL',
    apiRunSetupDatabase: 'ALL',
    apiRegisterPatient: ['patients', 'appointments', 'packages', 'charges', 'payments', 'allocations'],
    apiUpdatePatient: ['patients'],
    apiDeleteDroppedPatient: 'ALL',
    apiSaveTreatmentRecord: ['treatmentRecords'],
    apiMarkAttendance: ['patients', 'appointments', 'attendance', 'charges', 'payments', 'allocations', 'packages'],
    apiCorrectAttendance: ['patients', 'appointments', 'attendance', 'charges', 'payments', 'allocations', 'packages'],
    apiCloseDay: ['appointments', 'attendance'],
    apiCleanupDuplicateAttendance: 'ALL',
    apiCreateAppointment: ['appointments', 'patients'],
    apiRescheduleAppointment: ['appointments', 'patients'],
    apiSchedulePatientFollowup: ['appointments', 'patients'],
    apiCancelAppointment: ['appointments'],
    apiRecordPayment: ['charges', 'payments', 'allocations', 'packages'],
    apiVoidPayment: ['charges', 'payments', 'allocations', 'packages'],
    apiCreateMonthlyCharge: ['charges'],
    apiCreateCustomCharge: ['charges'],
    apiAdjustCharge: ['charges', 'packages'],
    apiCreateSessionPackage: ['patients', 'packages', 'charges', 'payments', 'allocations'],
    apiUpdateSessionPackage: ['patients', 'packages'],
    apiDeletePackage: ['patients', 'packages', 'charges', 'payments', 'allocations'],
    apiCleanupDuplicatePackages: ['patients', 'packages', 'charges', 'payments', 'allocations'],
    apiSaveSettings: 'SETTINGS',
    apiRunManualBackup: [],
    apiConfigureScheduledBackup: [],
    apiRegisterHvPatient: ['homeVisit'],
    apiUpdateHvPatient: ['homeVisit'],
    apiDeleteHvPatient: ['homeVisit'],
    apiMarkHvVisit: ['homeVisit'],
    apiUpdateHvVisitLog: ['homeVisit'],
    apiDeleteHvVisitLog: ['homeVisit'],
    apiRecordHvPayment: ['homeVisit']
  };

  if (Security.isPasswordRequired() && !Security.validateSessionToken(token)) {
    return { ok: false, error: 'AUTH_REQUIRED: Session expired. Please enter the clinic password.' };
  }
  var handler = allowed[fnName];
  if (!handler) {
    Security.clearRequestSession();
    return { ok: false, error: 'Unknown action: ' + fnName };
  }
  try {
    var res = handler.apply(null, args || []);
    var didAutoClose = fnName === 'apiGetEndOfDaySummary' && res && res.ok && res.data && res.data.autoClosedCount > 0;
    if (res && res.ok && (WRITE_SHEET_MAP.hasOwnProperty(fnName) || didAutoClose) && Database.isConfigured()) {
      var newVer = bumpSnapCacheVer_();
      try {
        var scope = didAutoClose ? ['appointments', 'attendance'] : WRITE_SHEET_MAP[fnName];
        if (scope === 'ALL') {
          res.snapshot = buildClinicSnapshot_(true);
          if (res.snapshot) res.snapshot.syncVer = getSnapCacheVer_();
        } else if (scope === 'SETTINGS') {
          res.partialSnapshot = {
            syncedAt: Validation.nowTimestampIST(),
            syncVer: newVer,
            settings: Security.sanitizePublicSettings(SettingsService.getAllSettingsMapSafe())
          };
        } else if (Array.isArray(scope) && scope.length > 0) {
          res.partialSnapshot = buildPartialSnapshot_(scope);
          if (res.partialSnapshot) res.partialSnapshot.syncVer = newVer;
        }
      } catch (snapErr) {
        Logger.log('Snapshot refresh error: ' + snapErr.message);
      }
    }
    return res;
  } finally {
    Security.clearRequestSession();
  }
}

function apiGetClinicSnapshot(forceFresh) {
  return executeApi_('app.bootstrap', function () {
    return buildClinicSnapshot_(!!forceFresh);
  });
}

function apiSyncIfChanged(clientSyncVer, forceFresh) {
  return executeApi_('app.bootstrap', function () {
    if (!Database.isConfigured()) {
      return { changed: false, syncVer: getSnapCacheVer_(), configured: false };
    }
    var serverVer = getSnapCacheVer_();
    if (!forceFresh && clientSyncVer && String(clientSyncVer) === String(serverVer)) {
      return {
        changed: false,
        syncVer: serverVer,
        serverTime: Validation.nowTimestampIST()
      };
    }
    var snap = buildClinicSnapshot_(!!forceFresh);
    if (!snap) {
      return { changed: false, syncVer: getSnapCacheVer_(), dbInvalid: true };
    }
    var liveHashUnchanged = !!snap._liveHashUnchanged;
    delete snap._liveHashUnchanged;
    var effectiveVer = snap.syncVer || getSnapCacheVer_();
    if (clientSyncVer && String(clientSyncVer) === String(effectiveVer) && liveHashUnchanged) {
      return {
        changed: false,
        verifiedLive: true,
        syncVer: effectiveVer,
        serverTime: Validation.nowTimestampIST()
      };
    }
    return {
      changed: true,
      syncVer: effectiveVer,
      snapshot: snap,
      serverTime: Validation.nowTimestampIST()
    };
  });
}

function apiGetBootstrapData(selectedDate) {
  return executeApi_('app.bootstrap', function () {
    return buildBootstrapPayload_(selectedDate);
  });
}

function apiSetSpreadsheetId(spreadsheetId) {
  return executeApi_('database.setup', function () {
    var conn = Database.setSpreadsheetId(spreadsheetId);
    var setup = Database.setupDatabase();
    return { connection: conn, setup: setup };
  });
}

function apiRunSetupDatabase() {
  return executeApi_('database.setup', function () {
    return Database.setupDatabase();
  });
}

function apiValidateDatabase() {
  return executeApi_('database.setup', function () {
    return Database.validateDatabase(true);
  });
}

function apiGetDashboard(dateStr) {
  return executeApi_('dashboard.read', function () {
    return ReportsService.getDashboardSummary(dateStr);
  });
}

function apiSearchPatients(query, options) {
  return executeApi_('patient.read', function () {
    return PatientsService.searchPatients(query, options);
  });
}

function apiCheckDuplicatePatient(phone, alternatePhone, name, excludeId) {
  return executeApi_('patient.read', function () {
    return PatientsService.checkDuplicatePatient(phone, alternatePhone, name, excludeId);
  });
}

function apiRegisterPatient(payload) {
  return executeApi_('patient.write', function () {
    return PatientsService.registerPatient(payload);
  });
}

function apiUpdatePatient(patientId, payload) {
  return executeApi_('patient.write', function () {
    return PatientsService.updatePatient(patientId, payload);
  });
}

function apiDeleteDroppedPatient(patientId) {
  return executeApi_('patient.delete', function () {
    return PatientsService.deleteDroppedPatient(patientId);
  });
}

function apiSaveTreatmentRecord(payload) {
  return executeApi_('patient.write', function () {
    return PatientsService.saveTreatmentRecord(payload);
  });
}

function apiGetPatientProfile(patientId) {
  return executeApi_('patient.read', function () {
    return PatientsService.getPatientProfile(patientId);
  });
}

function apiGetDailyAttendance(dateStr) {
  return executeApi_('attendance.read', function () {
    return AttendanceService.getDailyAttendanceBoard(dateStr);
  });
}

function apiGetAttendanceBillingPreview(patientId, dateStr) {
  return executeApi_('attendance.read', function () {
    return AttendanceService.getAttendanceBillingPreview(patientId, dateStr);
  });
}

function apiMarkAttendance(payload) {
  return executeApi_('attendance.mark', function () {
    return AttendanceService.markAttendance(payload);
  });
}

function apiCorrectAttendance(attendanceId, newStatus, reason, extraFields) {
  return executeApi_('attendance.correct', function () {
    return AttendanceService.correctAttendance(attendanceId, newStatus, reason, extraFields);
  });
}

function apiCloseDay(dateStr, action, appointmentIds, reason) {
  return executeApi_('attendance.close_day', function () {
    return AttendanceService.closeDay(dateStr, action, appointmentIds, reason);
  });
}

function apiCleanupDuplicateAttendance(dateStr) {
  return executeApi_('attendance.correct', function () {
    return AttendanceService.cleanupDuplicateAttendance(dateStr);
  });
}

function apiGetEndOfDaySummary(dateStr, autoCloseIfPastCutoff) {
  return executeApi_('attendance.read', function () {
    return AttendanceService.getEndOfDaySummary(dateStr, {
      autoCloseIfPastCutoff: !!autoCloseIfPastCutoff
    });
  });
}

function apiGetFollowups(referenceDate) {
  return executeApi_('appointment.read', function () {
    return AppointmentsService.getFollowupsDashboard(referenceDate);
  });
}

function apiCreateAppointment(payload) {
  return executeApi_('appointment.write', function () {
    return AppointmentsService.createAppointment(payload);
  });
}

function apiRescheduleAppointment(appointmentId, newDate, notes) {
  return executeApi_('appointment.write', function () {
    return AppointmentsService.rescheduleAppointment(appointmentId, newDate, notes);
  });
}

function apiSchedulePatientFollowup(patientId, newDate, notes) {
  return executeApi_('appointment.write', function () {
    return AppointmentsService.schedulePatientFollowup(patientId, newDate, notes);
  });
}

function apiCancelAppointment(appointmentId, reason) {
  return executeApi_('appointment.write', function () {
    return AppointmentsService.cancelAppointment(appointmentId, reason);
  });
}

function apiGetPaymentsOverview(filters) {
  return executeApi_('payment.read', function () {
    return PaymentsService.getPaymentsAndDuesOverview(filters);
  });
}

function apiRecordPayment(payload) {
  return executeApi_('payment.record', function () {
    return PaymentsService.recordPayment(payload);
  });
}

function apiVoidPayment(transactionId, reason) {
  return executeApi_('charge.adjust', function () {
    return PaymentsService.voidPaymentTransaction(transactionId, reason);
  });
}

function apiCreateMonthlyCharge(payload) {
  return executeApi_('payment.record', function () {
    return PaymentsService.createMonthlyChargeAction(payload);
  });
}

function apiCreateCustomCharge(payload) {
  return executeApi_('payment.record', function () {
    return ChargesService.createCustomCharge(payload);
  });
}

function apiAdjustCharge(chargeId, params) {
  return executeApi_('charge.adjust', function () {
    return ChargesService.adjustCharge(chargeId, params);
  });
}

function apiCreateSessionPackage(payload) {
  return executeApi_('package.write', function () {
    return PackagesService.createSessionPackage(payload);
  });
}

function apiUpdateSessionPackage(packageId, payload) {
  return executeApi_('package.write', function () {
    return PackagesService.updateSessionPackage(packageId, payload);
  });
}

function apiDeletePackage(packageId, reason) {
  return executeApi_('package.write', function () {
    return PackagesService.deletePackage(packageId, reason);
  });
}

function apiCleanupDuplicatePackages(patientId, keepPackageId) {
  return executeApi_('package.write', function () {
    return PackagesService.cleanupDuplicatePackages(patientId, keepPackageId);
  });
}

function apiGetDailyReport(dateStr) {
  return executeApi_('reports.read', function () {
    return ReportsService.getDailyReport(dateStr);
  });
}

function apiGetHomeVisitData(dateStr) {
  return executeApi_('patient.read', function () {
    return HomeVisitService.getHomeVisitDashboard(dateStr);
  });
}

function apiRegisterHvPatient(payload) {
  return executeApi_('patient.write', function () {
    return HomeVisitService.registerPatient(payload);
  });
}

function apiUpdateHvPatient(hvPatientId, payload) {
  return executeApi_('patient.write', function () {
    return HomeVisitService.updatePatient(hvPatientId, payload);
  });
}

function apiDeleteHvPatient(hvPatientId) {
  return executeApi_('patient.delete', function () {
    return HomeVisitService.deletePatient(hvPatientId);
  });
}

function apiMarkHvVisit(payload) {
  return executeApi_('attendance.mark', function () {
    return HomeVisitService.markVisit(payload);
  });
}

function apiUpdateHvVisitLog(hvVisitId, payload) {
  return executeApi_('attendance.correct', function () {
    return HomeVisitService.updateVisitLog(hvVisitId, payload);
  });
}

function apiDeleteHvVisitLog(hvVisitId, reason) {
  return executeApi_('attendance.correct', function () {
    return HomeVisitService.deleteVisitLog(hvVisitId, reason);
  });
}

function apiRecordHvPayment(payload) {
  return executeApi_('payment.record', function () {
    return HomeVisitService.recordPayment(payload);
  });
}

function apiGetMonthlyReport(params) {
  return executeApi_('reports.read', function () {
    return ReportsService.getMonthlyReport(params);
  });
}

function apiExportReportCsv(reportType, params) {
  return executeApi_('reports.export', function () {
    return ReportsService.exportReportCsv(reportType, params);
  });
}

function apiGetSettings() {
  return executeApi_('settings.read', function () {
    return {
      spreadsheetId: Database.getSpreadsheetId(),
      validation: Database.isConfigured() ? Database.validateDatabase() : { valid: false, issues: ['Spreadsheet ID not configured.'] },
      settingsList: SettingsService.getSettingsList().filter(function (s) { return s.key !== 'clinic_access_password' && s.key !== 'gemini_api_key'; }),
      settingsMap: Security.sanitizePublicSettings(SettingsService.getAllSettingsMapSafe())
    };
  });
}

function apiSaveSettings(updatesMap) {
  return executeApi_('settings.write', function () {
    var res = SettingsService.saveSettings(updatesMap);
    res.settings = Security.sanitizePublicSettings(res.settings);
    return res;
  });
}

function apiRunManualBackup() {
  return executeApi_('backup.run', function () {
    return BackupService.createManualBackup(false);
  });
}

function apiConfigureScheduledBackup(enabled, frequencyDays) {
  return executeApi_('settings.write', function () {
    return BackupService.configureScheduledBackup(enabled, frequencyDays);
  });
}

function apiExportAllCsv() {
  return executeApi_('reports.export', function () {
    return BackupService.exportAllSheetsCsv();
  });
}

function apiGetAuditLogs(limit) {
  return executeApi_('audit.read', function () {
    var logs = Database.readSheetObjects(CONFIG.SHEETS.AUDIT_LOGS);
    return logs.slice().reverse().slice(0, limit || 100);
  });
}

/**
 * Optional Gemini AI endpoint powered by owner's free Google AI Studio key stored server-side.
 * Grounded strictly on live clinic facts passed in clinicContext + server stats.
 */
function apiAskGeminiAi(query, clinicContext, chatHistory) {
  return executeApi_('app.bootstrap', function () {
    var cleanQuery = String(query || '').trim();
    if (!cleanQuery) throw new Error('Please enter or speak a question for Vindhy AI.');

    var apiKey = '';
    try {
      apiKey = String(PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY') || '').trim();
    } catch (e) {}
    if (!apiKey) {
      apiKey = String(SettingsService.getCachedSetting('gemini_api_key', '') || '').trim();
    }
    if (!apiKey) {
      return {
        configured: false,
        answer: ''
      };
    }

    var systemPrompt = [
      'You are Vindhy AI Assistant for ' + CONFIG.CLINIC_NAME + '.',
      'You can answer ANY minute operational, patient, attendance, appointment, payment mode, package, discount, clinical note, or comparative question.',
      'Be accurate, concise, well-structured (use short bullets/bold where helpful), and reply in the user\'s language/style (English, Hindi, or Hinglish).',
      'Rules: Use ONLY facts present in Clinic Live Data JSON below. Cite exact Patient ID, Name, Dates in DD/MM/YYYY, Amounts in INR (₹), and Payment Modes when relevant. If a record does not exist, clearly say so without guessing.',
      'Clinic Live Data JSON:',
      JSON.stringify(clinicContext || {})
    ].join('\n');

    var contents = [];
    if (Array.isArray(chatHistory)) {
      for (var i = 0; i < chatHistory.length; i++) {
        var turn = chatHistory[i];
        if (!turn || !turn.text) continue;
        contents.push({
          role: turn.role === 'model' ? 'model' : 'user',
          parts: [{ text: String(turn.text).slice(0, 1500) }]
        });
      }
    }
    contents.push({
      role: 'user',
      parts: [{ text: systemPrompt + '\n\nCurrent User Question: ' + cleanQuery }]
    });

    var url = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=' + encodeURIComponent(apiKey);
    var reqBody = {
      contents: contents,
      generationConfig: {
        temperature: 0.15,
        maxOutputTokens: 1200
      }
    };
    var resp;
    try {
      resp = UrlFetchApp.fetch(url, {
        method: 'post',
        contentType: 'application/json',
        muteHttpExceptions: true,
        payload: JSON.stringify(reqBody)
      });
    } catch (fetchErr) {
      var fMsg = String((fetchErr && fetchErr.message) || fetchErr || '');
      if (fMsg.indexOf('script.external_request') !== -1 || fMsg.indexOf('UrlFetchApp') !== -1 || fMsg.indexOf('permission') !== -1) {
        return {
          configured: true,
          clientRelay: true,
          modelUrl: url,
          requestBody: reqBody,
          answer: ''
        };
      }
      throw fetchErr;
    }

    var code = resp.getResponseCode();
    var bodyText = resp.getContentText() || '{}';
    var parsed = JSON.parse(bodyText);
    if (code < 200 || code >= 300) {
      var errMsg = (parsed && parsed.error && parsed.error.message) ? parsed.error.message : ('Gemini HTTP ' + code);
      throw new Error('Gemini API error: ' + errMsg);
    }

    var answerText = '';
    try {
      var parts = parsed.candidates[0].content.parts;
      answerText = parts.map(function (p) { return p.text || ''; }).join('').trim();
    } catch (parseErr) {
      answerText = '';
    }
    if (!answerText) {
      throw new Error('Gemini returned an empty reply. Please rephrase your question.');
    }
    return {
      configured: true,
      answer: answerText
    };
  });
}
