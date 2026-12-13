/**
 * Settings.gs
 * Clinic configuration stored in the Settings sheet tab with safe defaults and caching.
 */

var SettingsService = (function () {
  var _cacheMap = null;
  var _loadingMap = false;

  var DEFAULT_SETTINGS = [
    { key: 'clinic_name', value: CONFIG.CLINIC_NAME, group: 'Clinic', desc: 'Official clinic name displayed in headers and reports' },
    { key: 'clinic_tagline', value: CONFIG.CLINIC_TAGLINE, group: 'Clinic', desc: 'Clinic tagline' },
    { key: 'timezone', value: CONFIG.DEFAULT_TIMEZONE, group: 'System', desc: 'Clinic timezone (default Asia/Kolkata)' },
    { key: 'currency_code', value: CONFIG.DEFAULT_CURRENCY, group: 'Finance', desc: 'Currency code (INR)' },
    { key: 'currency_symbol', value: CONFIG.DEFAULT_CURRENCY_SYMBOL, group: 'Finance', desc: 'Currency symbol (₹)' },
    { key: 'default_session_fee', value: '200', group: 'Finance', desc: 'Default per-session physiotherapy fee' },
    { key: 'default_appointment_duration_mins', value: '45', group: 'Attendance', desc: 'Default appointment duration in minutes' },
    { key: 'day_close_cutoff_time', value: '20:00', group: 'Attendance', desc: 'Daily cutoff time in 24h HH:MM IST (e.g. 20:00 = 8:00 PM) after which Pending patients auto-mark Absent in End-of-Day Summary' },
    { key: 'auto_close_day_enabled', value: 'true', group: 'Attendance', desc: 'Automatically mark remaining Pending patients Absent after daily cutoff time' },
    { key: 'payment_modes', value: 'Cash,UPI,Card,Bank Transfer,Other', group: 'Finance', desc: 'Enabled payment modes (comma-separated)' },
    { key: 'allow_multiple_sessions_per_day', value: 'false', group: 'Attendance', desc: 'Allow marking the same patient present multiple times on one date' },
    { key: 'inactive_days_threshold', value: '14', group: 'Follow-ups', desc: 'Days without a visit before flagging patient in No Recent Visits' },
    { key: 'patient_id_prefix', value: CONFIG.DEFAULT_PATIENT_ID_PREFIX, group: 'Patients', desc: 'Prefix for generated Patient IDs (e.g., VPH)' },
    { key: 'allow_advance_auto_deduct', value: 'true', group: 'Packages', desc: 'Automatically apply available advance balance to per-session charges' },
    { key: 'allow_advance_for_monthly', value: 'false', group: 'Monthly', desc: 'Allow applying advance balance toward monthly fees when requested' },
    { key: 'monthly_auto_charge_on_visit', value: 'true', group: 'Monthly', desc: 'Ensure one monthly charge exists for the billing month when a monthly patient attends' },
    { key: 'admin_emails', value: '', group: 'Security', desc: 'Comma-separated Google emails with Admin access (owner always has Admin)' },
    { key: 'staff_emails', value: '', group: 'Security', desc: 'Comma-separated Google emails with Staff access' },
    { key: 'staff_can_view_clinical_notes', value: 'true', group: 'Security', desc: 'Allow Staff users to view diagnosis and treatment notes' },
    { key: 'staff_can_export_data', value: 'true', group: 'Security', desc: 'Allow Staff users to export CSV reports' },
    { key: 'staff_can_correct_attendance', value: 'false', group: 'Security', desc: 'Allow Staff users to edit/correct historical attendance' },
    { key: 'staff_can_refund', value: 'false', group: 'Security', desc: 'Allow Staff users to issue payment refunds' },
    { key: 'require_clinic_password', value: 'true', group: 'Security', desc: 'Require clinic passcode when opening the Web App' },
    { key: 'clinic_access_password', value: 'vindhy', group: 'Security', desc: 'Clinic Web App access passcode (default: vindhy)' },
    { key: 'gemini_api_key', value: '', group: 'AI', desc: 'Optional Google Gemini API key (free from Google AI Studio) for conversational Clinic AI answers' },
    { key: 'backup_retention_count', value: '10', group: 'Backup', desc: 'Maximum number of automated/manual backup spreadsheets retained in Drive' },
    { key: 'scheduled_backup_enabled', value: 'true', group: 'Backup', desc: 'Whether automatic daily 11:50 PM IST essential backup trigger is active' },
    { key: 'scheduled_backup_frequency_days', value: '1', group: 'Backup', desc: 'How often scheduled backups run (1 = daily, 7 = weekly)' },
    { key: 'last_backup_at', value: '', group: 'Backup', desc: 'Timestamp of the most recent successful backup' },
    { key: 'last_backup_status', value: 'Not run yet', group: 'Backup', desc: 'Status of the most recent backup' }
  ];

  function invalidateCache() {
    _cacheMap = null;
    try {
      var sid = (typeof Database !== 'undefined' && Database.getSpreadsheetId) ? Database.getSpreadsheetId() : '';
      var cache = CacheService.getScriptCache();
      cache.put('SETTINGS_MAP_' + sid, '', 1);
      cache.put('SETTINGS_LIST_' + sid, '', 1);
      cache.put('CLINIC_PASS_CACHE', '', 1);
      cache.put('PASS_REQ_CACHE', '', 1);
    } catch (e) {
      // ignore cache errors
    }
  }

  function ensureDefaultSettings() {
    var existingRows = Database.readSheetObjects(CONFIG.SHEETS.SETTINGS);
    var existingKeys = {};
    for (var i = 0; i < existingRows.length; i++) {
      existingKeys[String(existingRows[i].Setting_Key || '').trim()] = true;
    }

    var now = Validation.nowTimestampIST();
    var userEmail = 'system';
    try {
      userEmail = Session.getEffectiveUser().getEmail() || 'system';
    } catch (e) {
      // ignore
    }

    var toAdd = [];
    for (var j = 0; j < DEFAULT_SETTINGS.length; j++) {
      var def = DEFAULT_SETTINGS[j];
      if (!existingKeys[def.key]) {
        toAdd.push({
          Setting_Key: def.key,
          Setting_Value: def.value,
          Setting_Group: def.group,
          Description: def.desc,
          Updated_At: now,
          Updated_By: userEmail
        });
      }
    }

    if (toAdd.length > 0) {
      Database.appendRowsObjects(CONFIG.SHEETS.SETTINGS, toAdd);
      invalidateCache();
    }
    return { added: toAdd.length };
  }

  function peekCachedSetting(key, fallback) {
    if (_cacheMap && _cacheMap.hasOwnProperty(key) && _cacheMap[key] !== '') {
      return _cacheMap[key];
    }
    return fallback;
  }

  function getAllSettingsMapSafe() {
    if (_cacheMap) return _cacheMap;
    var map = {};
    for (var i = 0; i < DEFAULT_SETTINGS.length; i++) {
      map[DEFAULT_SETTINGS[i].key] = DEFAULT_SETTINGS[i].value;
    }
    if (_loadingMap || !Database.isConfigured()) {
      return map;
    }
    var sid = Database.getSpreadsheetId();
    try {
      var cachedRaw = CacheService.getScriptCache().get('SETTINGS_MAP_' + sid);
      if (cachedRaw) {
        _cacheMap = JSON.parse(cachedRaw);
        return _cacheMap;
      }
    } catch (e) {
      // ignore cache read issues
    }
    _loadingMap = true;
    try {
      var rows = Database.readSheetObjects(CONFIG.SHEETS.SETTINGS);
      for (var r = 0; r < rows.length; r++) {
        var k = String(rows[r].Setting_Key || '').trim();
        if (k) {
          map[k] = rows[r].Setting_Value !== undefined && rows[r].Setting_Value !== null
            ? String(rows[r].Setting_Value)
            : '';
        }
      }
      if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(String(map.day_close_cutoff_time || ''))) {
        map.day_close_cutoff_time = '20:00';
      }
      _cacheMap = map;
      try {
        CacheService.getScriptCache().put('SETTINGS_MAP_' + sid, JSON.stringify(map), 600);
      } catch (e) {
        // ignore cache write issues
      }
    } finally {
      _loadingMap = false;
    }
    return map;
  }

  function getCachedSetting(key, fallback) {
    var map = getAllSettingsMapSafe();
    if (map.hasOwnProperty(key) && map[key] !== '') {
      return map[key];
    }
    return fallback;
  }

  function getSettingsList() {
    var map = getAllSettingsMapSafe();
    var rows = Database.isConfigured() ? Database.readSheetObjects(CONFIG.SHEETS.SETTINGS) : [];
    var rowMeta = {};
    for (var i = 0; i < rows.length; i++) {
      rowMeta[rows[i].Setting_Key] = rows[i];
    }
    return DEFAULT_SETTINGS.map(function (def) {
      var meta = rowMeta[def.key] || {};
      return {
        key: def.key,
        value: map.hasOwnProperty(def.key) ? map[def.key] : def.value,
        group: def.group,
        description: def.desc,
        updatedAt: meta.Updated_At || '',
        updatedBy: meta.Updated_By || ''
      };
    });
  }

  function saveSettings(updatesMap) {
    if (!updatesMap || typeof updatesMap !== 'object') {
      throw new Error('Invalid settings payload.');
    }

    return Database.withLock(function () {
      ensureDefaultSettings();
      var ctx = Security.requirePermission('settings.write');
      var now = Validation.nowTimestampIST();
      var existingRows = Database.readSheetObjects(CONFIG.SHEETS.SETTINGS);
      var existingKeyMap = {};
      for (var i = 0; i < existingRows.length; i++) {
        existingKeyMap[existingRows[i].Setting_Key] = existingRows[i];
      }

      var changed = {};
      for (var key in updatesMap) {
        if (!updatesMap.hasOwnProperty(key)) continue;
        var val = updatesMap[key] === null || updatesMap[key] === undefined ? '' : String(updatesMap[key]).trim();

        // Validate key-specific constraints
        if (key === 'default_session_fee') {
          val = String(Validation.assertNonNegativeMoney(val, 'Default session fee'));
        } else if (key === 'backup_retention_count') {
          var ret = parseInt(val, 10);
          if (isNaN(ret) || ret < 1 || ret > 100) {
            throw new Error('Backup retention count must be between 1 and 100.');
          }
          val = String(ret);
        } else if (key === 'inactive_days_threshold') {
          var days = parseInt(val, 10);
          if (isNaN(days) || days < 1 || days > 365) {
            throw new Error('Inactive days threshold must be between 1 and 365.');
          }
          val = String(days);
        } else if (key === 'patient_id_prefix') {
          if (!/^[A-Za-z]{2,6}$/.test(val)) {
            throw new Error('Patient ID prefix must be 2 to 6 letters (e.g., VPH).');
          }
          val = val.toUpperCase();
        } else if (key === 'day_close_cutoff_time') {
          if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(val)) {
            throw new Error('Day close cutoff time must be in 24-hour HH:MM format (e.g., 20:00 or 21:00).');
          }
        } else if (key === 'clinic_access_password') {
          if (val === '') {
            continue; // Leave existing password unchanged if left blank in UI
          }
          if (val.length < 3 || val.length > 64) {
            throw new Error('Clinic access password must be 3 to 64 characters.');
          }
          try {
            PropertiesService.getScriptProperties().setProperty('CLINIC_ACCESS_PASSWORD', val);
            CacheService.getScriptCache().put('CLINIC_PASS_CACHE', val, 600);
            if (typeof Security !== 'undefined' && Security.revokeAllDeviceTokens) {
              Security.revokeAllDeviceTokens();
            }
          } catch (e) {
            // ignore
          }
        } else if (key === 'require_clinic_password') {
          val = val === 'false' ? 'false' : 'true';
          try {
            PropertiesService.getScriptProperties().setProperty('REQUIRE_CLINIC_PASSWORD', val);
            CacheService.getScriptCache().put('PASS_REQ_CACHE', val, 600);
          } catch (e) {}
        } else if (key === 'gemini_api_key') {
          if (val === '__CLEAR__') {
            val = '';
            try { PropertiesService.getScriptProperties().deleteProperty('GEMINI_API_KEY'); } catch (e) {}
          } else if (val === '') {
            continue; // Leave existing Gemini key unchanged unless explicitly cleared
          } else {
            try { PropertiesService.getScriptProperties().setProperty('GEMINI_API_KEY', val); } catch (e) {}
          }
        }

        if (existingKeyMap[key]) {
          var prevVal = String(existingKeyMap[key].Setting_Value || '');
          if (prevVal !== val) {
            Database.updateRowById(CONFIG.SHEETS.SETTINGS, 'Setting_Key', key, {
              Setting_Value: val,
              Updated_At: now,
              Updated_By: ctx.email
            });
            changed[key] = { from: prevVal, to: val };
          }
        } else {
          Database.appendRowObject(CONFIG.SHEETS.SETTINGS, {
            Setting_Key: key,
            Setting_Value: val,
            Setting_Group: 'Custom',
            Description: '',
            Updated_At: now,
            Updated_By: ctx.email
          });
          changed[key] = { from: '', to: val };
        }
      }

      invalidateCache();
      if (Object.keys(changed).length > 0) {
        Security.logAudit('Settings', 'CLINIC_SETTINGS', 'UPDATE_SETTINGS', 'Updated clinic settings', null, changed);
      }

      return {
        updatedCount: Object.keys(changed).length,
        settings: getAllSettingsMapSafe()
      };
    });
  }

  function updateSystemSettingInternal(key, value) {
    if (!Database.isConfigured()) return;
    var now = Validation.nowTimestampIST();
    var rows = Database.readSheetObjects(CONFIG.SHEETS.SETTINGS);
    var exists = rows.some(function (r) { return r.Setting_Key === key; });
    if (exists) {
      Database.updateRowById(CONFIG.SHEETS.SETTINGS, 'Setting_Key', key, {
        Setting_Value: String(value),
        Updated_At: now,
        Updated_By: 'system'
      });
    } else {
      Database.appendRowObject(CONFIG.SHEETS.SETTINGS, {
        Setting_Key: key,
        Setting_Value: String(value),
        Setting_Group: 'Backup',
        Description: '',
        Updated_At: now,
        Updated_By: 'system'
      });
    }
    invalidateCache();
  }

  return {
    DEFAULT_SETTINGS: DEFAULT_SETTINGS,
    invalidateCache: invalidateCache,
    ensureDefaultSettings: ensureDefaultSettings,
    getAllSettingsMapSafe: getAllSettingsMapSafe,
    getCachedSetting: getCachedSetting,
    peekCachedSetting: peekCachedSetting,
    getSettingsList: getSettingsList,
    saveSettings: saveSettings,
    updateSystemSettingInternal: updateSystemSettingInternal
  };
})();
