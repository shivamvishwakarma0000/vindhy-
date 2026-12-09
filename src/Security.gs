/**
 * Security.gs
 * Server-side authentication, role-based access control, audit logging,
 * idempotency protection, and clinical note redaction for Staff when configured.
 */

var Security = (function () {
  var _requestSessionUnlocked = false;
  var DEFAULT_CLINIC_PASSCODE = 'vindhy';

  var PERMISSIONS = {
    'app.bootstrap': ['Admin', 'Staff'],
    'dashboard.read': ['Admin', 'Staff'],
    'patient.read': ['Admin', 'Staff'],
    'patient.write': ['Admin', 'Staff'],
    'patient.delete': ['Admin'],
    'appointment.read': ['Admin', 'Staff'],
    'appointment.write': ['Admin', 'Staff'],
    'attendance.read': ['Admin', 'Staff'],
    'attendance.mark': ['Admin', 'Staff'],
    'attendance.correct': ['Admin', 'Staff'], // Further checked against staff_can_correct_attendance
    'attendance.close_day': ['Admin', 'Staff'],
    'payment.read': ['Admin', 'Staff'],
    'payment.record': ['Admin', 'Staff'],
    'payment.refund': ['Admin', 'Staff'], // Further checked against staff_can_refund
    'charge.adjust': ['Admin'],
    'package.write': ['Admin', 'Staff'],
    'reports.read': ['Admin', 'Staff'],
    'reports.export': ['Admin', 'Staff'], // Further checked against staff_can_export_data
    'settings.read': ['Admin', 'Staff'],
    'settings.write': ['Admin'],
    'database.setup': ['Admin'],
    'backup.run': ['Admin'],
    'audit.read': ['Admin']
  };

  function parseEmailList(raw) {
    if (!raw) return [];
    return String(raw)
      .split(/[,;\n\r]+/)
      .map(function (s) { return s.trim().toLowerCase(); })
      .filter(Boolean);
  }

  function getActiveUserEmail() {
    try {
      var active = Session.getActiveUser().getEmail();
      return active ? String(active).trim().toLowerCase() : '';
    } catch (e) {
      return '';
    }
  }

  function getEffectiveUserEmail() {
    try {
      var eff = Session.getEffectiveUser().getEmail();
      return eff ? String(eff).trim().toLowerCase() : '';
    } catch (e) {
      return '';
    }
  }

  function getSecuritySettingsSafe() {
    var defaults = {
      admin_emails: '',
      staff_emails: '',
      staff_can_view_clinical_notes: 'true',
      staff_can_export_data: 'true',
      staff_can_correct_attendance: 'false',
      staff_can_refund: 'false'
    };
    try {
      if (typeof SettingsService !== 'undefined' && SettingsService.getAllSettingsMapSafe) {
        var loaded = SettingsService.getAllSettingsMapSafe();
        for (var k in defaults) {
          if (loaded.hasOwnProperty(k) && loaded[k] !== undefined && loaded[k] !== '') {
            defaults[k] = String(loaded[k]);
          }
        }
      }
    } catch (e) {
      // Spreadsheet may not be configured yet during first-time setup
    }
    return defaults;
  }

  /**
   * Resolves current authenticated user context.
   * Never trusts client-provided role or email.
   */
  function getUserContext() {
    var activeEmail = getActiveUserEmail();
    var ownerEmail = getEffectiveUserEmail();
    var sec = getSecuritySettingsSafe();
    var adminList = parseEmailList(sec.admin_emails);
    var staffList = parseEmailList(sec.staff_emails);

    if (ownerEmail && adminList.indexOf(ownerEmail) === -1) {
      adminList.push(ownerEmail);
    }

    var role = 'Unauthorized';
    var resolvedEmail = activeEmail || ownerEmail || 'clinic-owner';

    if (!activeEmail) {
      // When deployed with ANYONE_ANONYMOUS + clinic password gate, or owner session without activeEmail:
      if (_requestSessionUnlocked || (staffList.length === 0 && parseEmailList(sec.admin_emails).length === 0)) {
        role = 'Admin';
      } else if (ownerEmail && adminList.indexOf(ownerEmail) !== -1) {
        role = 'Admin';
      }
    } else if (adminList.indexOf(activeEmail) !== -1) {
      role = 'Admin';
    } else if (staffList.indexOf(activeEmail) !== -1) {
      role = 'Staff';
    } else if (_requestSessionUnlocked && staffList.length === 0 && parseEmailList(sec.admin_emails).length === 0) {
      // Password-authenticated public session when no email allowlist is configured
      role = 'Admin';
    } else {
      role = 'Unauthorized';
    }

    return {
      email: resolvedEmail,
      activeEmail: activeEmail,
      ownerEmail: ownerEmail,
      role: role,
      isAdmin: role === 'Admin',
      isStaff: role === 'Staff',
      permissions: {
        canViewClinicalNotes: role === 'Admin' || sec.staff_can_view_clinical_notes === 'true',
        canExportData: role === 'Admin' || sec.staff_can_export_data === 'true',
        canCorrectAttendance: role === 'Admin' || sec.staff_can_correct_attendance === 'true',
        canRefund: role === 'Admin' || sec.staff_can_refund === 'true',
        canManageSettings: role === 'Admin',
        canRunBackup: role === 'Admin',
        canSetupDatabase: role === 'Admin',
        canAdjustCharges: role === 'Admin',
        canViewAuditLogs: role === 'Admin'
      }
    };
  }

  /**
   * Enforces server-side RBAC for an action. Throws Access Denied error if unauthorized.
   */
  function requirePermission(action) {
    var ctx = getUserContext();
    if (ctx.role === 'Unauthorized') {
      throw new Error('Access denied: Your Google account (' + (ctx.activeEmail || 'unknown') + ') is not authorized to use Vindhy Clinic Management.');
    }

    var allowedRoles = PERMISSIONS[action];
    if (!allowedRoles) {
      if (!ctx.isAdmin) {
        throw new Error('Access denied: Action "' + action + '" requires Admin permission.');
      }
      return ctx;
    }

    if (allowedRoles.indexOf(ctx.role) === -1) {
      throw new Error('Access denied: Your role (' + ctx.role + ') cannot perform this action.');
    }

    if (action === 'attendance.correct' && !ctx.permissions.canCorrectAttendance) {
      throw new Error('Access denied: Only Admin (or authorized staff) can correct historical attendance.');
    }
    if (action === 'payment.refund' && !ctx.permissions.canRefund) {
      throw new Error('Access denied: Only Admin (or authorized staff) can issue refunds.');
    }
    if (action === 'reports.export' && !ctx.permissions.canExportData) {
      throw new Error('Access denied: Data export is restricted to Admin users.');
    }

    return ctx;
  }

  /**
   * Redacts clinical fields when Staff does not have permission to view clinical notes.
   */
  function redactClinicalFieldsIfRestricted(ctx, obj) {
    if (!obj || ctx.permissions.canViewClinicalNotes) return obj;
    var copy = {};
    for (var k in obj) {
      if (obj.hasOwnProperty(k)) copy[k] = obj[k];
    }
    if (copy.hasOwnProperty('Diagnosis')) copy.Diagnosis = '[Restricted]';
    if (copy.hasOwnProperty('Treatment_Plan')) copy.Treatment_Plan = '[Restricted]';
    if (copy.hasOwnProperty('General_Notes')) copy.General_Notes = '[Restricted]';
    if (copy.hasOwnProperty('Session_Notes')) copy.Session_Notes = '[Restricted]';
    if (copy.hasOwnProperty('Treatment_Provided')) copy.Treatment_Provided = '[Restricted]';
    if (copy.hasOwnProperty('Exercise_Notes')) copy.Exercise_Notes = '[Restricted]';
    if (copy.hasOwnProperty('Progress_Notes')) copy.Progress_Notes = '[Restricted]';
    if (copy.hasOwnProperty('Next_Plan')) copy.Next_Plan = '[Restricted]';
    return copy;
  }

  /**
   * Records an immutable audit entry into Audit_Logs sheet.
   */
  function logAudit(entityType, entityId, action, details, previousValue, newValue) {
    try {
      if (typeof Database === 'undefined' || !Database.isConfigured()) return;
      var ctx = getUserContext();
      var id = Database.generateNextId('AUD', CONFIG.SHEETS.AUDIT_LOGS, 'Audit_ID', 6);
      Database.appendRowObject(CONFIG.SHEETS.AUDIT_LOGS, {
        Audit_ID: id,
        Timestamp: Validation.nowTimestampIST(),
        User_Email: ctx.email,
        User_Role: ctx.role,
        Entity_Type: entityType,
        Entity_ID: entityId,
        Action: action,
        Details: details || '',
        Previous_Value: previousValue ? JSON.stringify(previousValue) : '',
        New_Value: newValue ? JSON.stringify(newValue) : ''
      });
    } catch (e) {
      Logger.log('Audit log error: ' + e.message);
    }
  }

  /**
   * Checks whether an idempotency key has already been processed in CacheService or Payments sheet.
   */
  function checkPaymentIdempotency(idempotencyKey) {
    if (!idempotencyKey) return null;
    var key = String(idempotencyKey).trim();
    if (!key) return null;

    try {
      var cache = CacheService.getScriptCache();
      var cached = cache.get('IDEMP_' + key);
      if (cached) {
        return JSON.parse(cached);
      }
    } catch (e) {
      // ignore cache read failure
    }

    try {
      var payments = Database.readSheetObjects(CONFIG.SHEETS.PAYMENTS);
      for (var i = 0; i < payments.length; i++) {
        if (String(payments[i].Idempotency_Key || '').trim() === key) {
          return payments[i];
        }
      }
    } catch (e) {
      // ignore
    }
    return null;
  }

  function cacheIdempotencyResult(idempotencyKey, payload) {
    if (!idempotencyKey) return;
    try {
      var cache = CacheService.getScriptCache();
      cache.put('IDEMP_' + String(idempotencyKey).trim(), JSON.stringify(payload), 21600); // 6 hours
    } catch (e) {
      // ignore cache failure
    }
  }

  function getConfiguredClinicPassword_() {
    try {
      var cachedPass = CacheService.getScriptCache().get('CLINIC_PASS_CACHE');
      if (cachedPass) return String(cachedPass);
    } catch (e) {}
    try {
      var propPass = PropertiesService.getScriptProperties().getProperty('CLINIC_ACCESS_PASSWORD');
      if (propPass) {
        try { CacheService.getScriptCache().put('CLINIC_PASS_CACHE', String(propPass), 600); } catch (e2) {}
        return String(propPass);
      }
    } catch (e) {}
    try {
      if (typeof Database !== 'undefined' && Database.isConfigured() && typeof SettingsService !== 'undefined') {
        var sheetVal = SettingsService.getCachedSetting('clinic_access_password', '');
        if (sheetVal) {
          try { CacheService.getScriptCache().put('CLINIC_PASS_CACHE', String(sheetVal), 600); } catch (e3) {}
          return String(sheetVal);
        }
      }
    } catch (e) {}
    return DEFAULT_CLINIC_PASSCODE;
  }

  function isPasswordRequired() {
    try {
      var cachedReq = CacheService.getScriptCache().get('PASS_REQ_CACHE');
      if (cachedReq === 'true' || cachedReq === 'false') return cachedReq === 'true';
    } catch (e) {}
    try {
      var propReq = PropertiesService.getScriptProperties().getProperty('REQUIRE_CLINIC_PASSWORD');
      if (propReq === 'true' || propReq === 'false') {
        try { CacheService.getScriptCache().put('PASS_REQ_CACHE', propReq, 600); } catch (e2) {}
        return propReq === 'true';
      }
    } catch (e) {}
    try {
      if (typeof Database !== 'undefined' && Database.isConfigured() && typeof SettingsService !== 'undefined') {
        var val = SettingsService.getCachedSetting('require_clinic_password', 'true');
        try { CacheService.getScriptCache().put('PASS_REQ_CACHE', String(val), 600); } catch (e3) {}
        return val === 'true';
      }
    } catch (e) {}
    return true;
  }

  var DEVICE_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

  function getAuthTokenVersion_() {
    try {
      var c = CacheService.getScriptCache();
      var cached = c.get('AUTH_TOKEN_VER_CACHE');
      if (cached) return cached;
      var ver = PropertiesService.getScriptProperties().getProperty('AUTH_TOKEN_VERSION') || '1';
      c.put('AUTH_TOKEN_VER_CACHE', ver, 1800);
      return ver;
    } catch (e) {
      return '1';
    }
  }

  function storePersistentDeviceToken_(token, version) {
    try {
      var props = PropertiesService.getScriptProperties();
      var raw = props.getProperty('AUTH_DEVICE_TOKENS');
      var list = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(list)) list = [];
      var now = Date.now();
      list = list.filter(function (item) {
        return item && item.t && item.exp > now && item.v === version;
      });
      list.push({ t: token, exp: now + DEVICE_TOKEN_TTL_MS, v: version });
      if (list.length > 25) list = list.slice(list.length - 25);
      props.setProperty('AUTH_DEVICE_TOKENS', JSON.stringify(list));
    } catch (e) {
      // ignore property write issues
    }
  }

  function hasPersistentDeviceToken_(token, version) {
    try {
      var raw = PropertiesService.getScriptProperties().getProperty('AUTH_DEVICE_TOKENS');
      if (!raw) return false;
      var list = JSON.parse(raw);
      if (!Array.isArray(list)) return false;
      var now = Date.now();
      for (var i = 0; i < list.length; i++) {
        if (list[i] && list[i].t === token && list[i].v === version && list[i].exp > now) {
          return true;
        }
      }
    } catch (e) {
      // ignore
    }
    return false;
  }

  function revokeAllDeviceTokens() {
    try {
      var props = PropertiesService.getScriptProperties();
      var cur = parseInt(props.getProperty('AUTH_TOKEN_VERSION') || '1', 10) || 1;
      var nextVer = String(cur + 1);
      props.setProperty('AUTH_TOKEN_VERSION', nextVer);
      props.setProperty('AUTH_DEVICE_TOKENS', '[]');
      try { CacheService.getScriptCache().put('AUTH_TOKEN_VER_CACHE', nextVer, 1800); } catch (e2) {}
    } catch (e) {
      // ignore
    }
  }

  function verifyClinicPassword(inputPassword) {
    var candidate = String(inputPassword || '');
    var expected = getConfiguredClinicPassword_();
    if (!candidate || candidate !== expected) {
      throw new Error('Incorrect clinic password. Please try again.');
    }
    var token = Utilities.getUuid();
    var ver = getAuthTokenVersion_();
    try {
      CacheService.getScriptCache().put('AUTH_SESSION_' + ver + '_' + token, '1', 21600);
    } catch (e) {
      // ignore cache failure
    }
    storePersistentDeviceToken_(token, ver);
    _requestSessionUnlocked = true;
    return { token: token };
  }

  function validateSessionToken(token) {
    if (!token) return false;
    var clean = String(token).trim();
    if (!clean) return false;
    var ver = getAuthTokenVersion_();
    try {
      if (CacheService.getScriptCache().get('AUTH_SESSION_' + ver + '_' + clean) === '1') {
        _requestSessionUnlocked = true;
        return true;
      }
    } catch (e) {
      // ignore
    }
    if (hasPersistentDeviceToken_(clean, ver)) {
      try {
        CacheService.getScriptCache().put('AUTH_SESSION_' + ver + '_' + clean, '1', 21600);
      } catch (e) {
        // ignore
      }
      _requestSessionUnlocked = true;
      return true;
    }
    return false;
  }

  function assertSessionUnlockedForWeb() {
    if (_requestSessionUnlocked) return true;
    if (!isPasswordRequired()) return true;
    var activeEmail = getActiveUserEmail();
    if (activeEmail) return true; // Signed-in Google account session (e.g. unit tests / Workspace)
    throw new Error('AUTH_REQUIRED: Please enter the clinic password to continue.');
  }

  function clearRequestSession() {
    _requestSessionUnlocked = false;
  }

  function sanitizePublicSettings(settingsMap) {
    var out = {};
    var hasGemini = !!(settingsMap && String(settingsMap.gemini_api_key || '').trim());
    if (!hasGemini) {
      try {
        hasGemini = !!String(PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY') || '').trim();
      } catch (e) {
        hasGemini = false;
      }
    }
    for (var k in settingsMap) {
      if (settingsMap.hasOwnProperty(k) && k !== 'clinic_access_password' && k !== 'gemini_api_key') {
        out[k] = settingsMap[k];
      }
    }
    out.gemini_configured = hasGemini ? 'true' : 'false';
    return out;
  }

  return {
    getUserContext: getUserContext,
    requirePermission: requirePermission,
    redactClinicalFieldsIfRestricted: redactClinicalFieldsIfRestricted,
    logAudit: logAudit,
    checkPaymentIdempotency: checkPaymentIdempotency,
    cacheIdempotencyResult: cacheIdempotencyResult,
    isPasswordRequired: isPasswordRequired,
    verifyClinicPassword: verifyClinicPassword,
    validateSessionToken: validateSessionToken,
    revokeAllDeviceTokens: revokeAllDeviceTokens,
    clearRequestSession: clearRequestSession,
    assertSessionUnlockedForWeb: assertSessionUnlockedForWeb,
    sanitizePublicSettings: sanitizePublicSettings
  };
})();
