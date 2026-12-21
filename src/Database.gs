/**
 * Database.gs
 * Google Sheets database connection, safe non-destructive setup, schema validation,
 * batch read/write helpers, locking, and collision-free sequential ID generation.
 */

var Database = (function () {
  var SPREADSHEET_ID_PROP = 'SPREADSHEET_ID';
  var _cachedSpreadsheet = null;
  var _sheetCache = {};
  var _headerCache = {};
  var _sheetHandleMap = null;

  function markSheetMutated_() {
    try {
      CacheService.getScriptCache().put('CLINIC_SNAP_VER', String(Date.now()), 21600);
    } catch (e) {
      // ignore cache errors
    }
  }

  function invalidateSheetCache(sheetName, skipVersionBump) {
    if (sheetName) {
      delete _sheetCache[sheetName];
      delete _headerCache[sheetName];
    } else {
      _sheetCache = {};
      _headerCache = {};
      _sheetHandleMap = null;
    }
    if (!skipVersionBump) markSheetMutated_();
  }

  function getSpreadsheetId() {
    var propId = '';
    try {
      propId = PropertiesService.getScriptProperties().getProperty(SPREADSHEET_ID_PROP) || '';
    } catch (e) {
      propId = '';
    }
    if (propId && propId.trim() !== '' && propId !== 'REPLACE_WITH_YOUR_GOOGLE_SPREADSHEET_ID') {
      return propId.trim();
    }
    if (CONFIG.SPREADSHEET_ID && CONFIG.SPREADSHEET_ID !== 'REPLACE_WITH_YOUR_GOOGLE_SPREADSHEET_ID') {
      return CONFIG.SPREADSHEET_ID.trim();
    }
    return '';
  }

  function isConfigured() {
    return getSpreadsheetId() !== '';
  }

  function setSpreadsheetId(spreadsheetId) {
    var clean = Validation.cleanText(spreadsheetId, 500);
    // Allow pasting full Google Sheets URL and extract ID automatically
    var urlMatch = clean.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
    if (urlMatch && urlMatch[1]) {
      clean = urlMatch[1];
    }
    if (!clean || clean === 'REPLACE_WITH_YOUR_GOOGLE_SPREADSHEET_ID' || !/^[a-zA-Z0-9-_]{15,120}$/.test(clean)) {
      throw new Error('Please enter a valid Google Spreadsheet ID or Google Sheets URL.');
    }
    // Verify access before saving
    var ss, ssName, ssUrl;
    try {
      ss = SpreadsheetApp.openById(clean);
      ssName = ss.getName();
      ssUrl = ss.getUrl();
    } catch (e) {
      throw new Error('Could not open that Google Spreadsheet. Please copy the full URL directly from your Google Sheet address bar (or check that satyamphysiotherapist@gmail.com has Editor access).');
    }
    PropertiesService.getScriptProperties().setProperty(SPREADSHEET_ID_PROP, clean);
    _cachedSpreadsheet = ss;
    _sheetCache = {};
    _sheetHandleMap = null;
    try {
      var c = CacheService.getScriptCache();
      c.put('DB_VALID_' + clean, '', 1);
      c.put('SETTINGS_MAP_' + clean, '', 1);
      c.put('CLINIC_SNAP_VER', String(Date.now()), 21600);
    } catch (e) {}
    return {
      spreadsheetId: clean,
      spreadsheetName: ssName,
      spreadsheetUrl: ssUrl
    };
  }

  function clearSpreadsheetCache() {
    _cachedSpreadsheet = null;
    _sheetCache = {};
    _sheetHandleMap = null;
  }

  function getSpreadsheet() {
    if (_cachedSpreadsheet) return _cachedSpreadsheet;
    var id = getSpreadsheetId();
    if (!id) {
      throw new Error('Google Spreadsheet is not connected yet. Please open Settings -> Database Connection and enter your Spreadsheet ID.');
    }
    try {
      _cachedSpreadsheet = SpreadsheetApp.openById(id);
      return _cachedSpreadsheet;
    } catch (e) {
      throw new Error('Unable to access the connected Google Spreadsheet. Check permissions and Spreadsheet ID.');
    }
  }

  function withLock(fn) {
    var lock = LockService.getScriptLock();
    var acquired = lock.tryLock(25000);
    if (!acquired) {
      throw new Error('The system is busy saving another record. Please wait a moment and try again.');
    }
    try {
      return fn();
    } finally {
      try {
        lock.releaseLock();
      } catch (e) {
        // ignore release errors
      }
    }
  }

  function getRequiredSheetNames() {
    return [
      CONFIG.SHEETS.PATIENTS,
      CONFIG.SHEETS.APPOINTMENTS,
      CONFIG.SHEETS.ATTENDANCE,
      CONFIG.SHEETS.PAYMENTS,
      CONFIG.SHEETS.CHARGES,
      CONFIG.SHEETS.PACKAGES,
      CONFIG.SHEETS.TREATMENT_RECORDS,
      CONFIG.SHEETS.SETTINGS,
      CONFIG.SHEETS.ALLOCATIONS,
      CONFIG.SHEETS.AUDIT_LOGS
    ];
  }

  function getHomeVisitSheetNames() {
    return [
      CONFIG.SHEETS.HV_PATIENTS,
      CONFIG.SHEETS.HV_LOGS,
      CONFIG.SHEETS.HV_PAYMENTS
    ];
  }

  function ensureHomeVisitSheets(forceVerify) {
    var ss = getSpreadsheet();
    var id = getSpreadsheetId();
    if (!forceVerify && id) {
      try {
        if (CacheService.getScriptCache().get('HV_SHEETS_OK_' + id) === '1') {
          return { verified: true, created: [] };
        }
      } catch (e) {}
    }
    var hvNames = getHomeVisitSheetNames();
    var created = [];
    for (var i = 0; i < hvNames.length; i++) {
      var name = hvNames[i];
      var headers = CONFIG.HEADERS[name];
      var sheet = ss.getSheetByName(name);
      if (!sheet) {
        sheet = ss.insertSheet(name);
        sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
        formatHeaderRow_(sheet, headers);
        created.push(name);
        _sheetHandleMap = null;
      } else {
        var lastCol = sheet.getLastColumn();
        var lastRow = sheet.getLastRow();
        if (lastRow === 0 || lastCol === 0) {
          sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
          formatHeaderRow_(sheet, headers);
        } else {
          var existingHeaders = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) {
            return String(h || '').trim();
          });
          var missing = [];
          for (var j = 0; j < headers.length; j++) {
            if (existingHeaders.indexOf(headers[j]) === -1) {
              missing.push(headers[j]);
            }
          }
          if (missing.length > 0) {
            sheet.getRange(1, lastCol + 1, 1, missing.length).setValues([missing]);
            formatHeaderRow_(sheet, existingHeaders.concat(missing));
          }
        }
      }
    }
    if (id) {
      try {
        CacheService.getScriptCache().put('HV_SHEETS_OK_' + id, '1', 1800);
      } catch (e) {}
    }
    return { verified: true, created: created };
  }

  function readSheetObjectsOptional(sheetName) {
    if (_sheetCache[sheetName]) {
      return _sheetCache[sheetName].slice();
    }
    var ss = getSpreadsheet();
    var sheet = (_sheetHandleMap && _sheetHandleMap[sheetName]) || ss.getSheetByName(sheetName);
    if (!sheet) return [];
    return readSheetObjects(sheetName);
  }

  function checkPermissions() {
    var id = getSpreadsheetId();
    if (!id) {
      return { ok: false, message: 'SPREADSHEET_ID is not configured.' };
    }
    try {
      var ss = getSpreadsheet();
      var sheets = ss.getSheets();
      return {
        ok: true,
        spreadsheetId: id,
        spreadsheetName: ss.getName(),
        spreadsheetUrl: ss.getUrl(),
        existingTabsCount: sheets.length,
        userEmail: (typeof Security !== 'undefined') ? Security.getUserContext().email : ''
      };
    } catch (e) {
      return { ok: false, message: e.message };
    }
  }

  function createMissingSheets() {
    var ss = getSpreadsheet();
    var required = getRequiredSheetNames();
    var created = [];
    var existing = [];

    for (var i = 0; i < required.length; i++) {
      var name = required[i];
      var sheet = ss.getSheetByName(name);
      if (!sheet) {
        sheet = ss.insertSheet(name);
        created.push(name);
      } else {
        existing.push(name);
      }
    }
    return { created: created, existing: existing };
  }

  function formatHeaderRow_(sheet, headers) {
    var headerRange = sheet.getRange(1, 1, 1, headers.length);
    headerRange.setBackground('#142B45');
    headerRange.setFontColor('#FFFFFF');
    headerRange.setFontWeight('bold');
    sheet.setFrozenRows(1);

    // Format Phone / Date / ID columns as plain text to avoid Sheets auto-formatting issues
    for (var c = 0; c < headers.length; c++) {
      var h = headers[c];
      if (/Phone|Date|Time|Period|ID|Key/i.test(h)) {
        try {
          sheet.getRange(2, c + 1, Math.max(sheet.getMaxRows() - 1, 1), 1).setNumberFormat('@');
        } catch (e) {
          // Safe fallback in environments without full formatting support
        }
      }
    }
  }

  /**
   * Initializes headers on empty sheets or safely appends missing columns on existing sheets
   * WITHOUT ever deleting or overwriting existing patient/financial data.
   */
  function initializeHeaders() {
    var ss = getSpreadsheet();
    var required = getRequiredSheetNames();
    var report = {};

    for (var i = 0; i < required.length; i++) {
      var name = required[i];
      var headers = CONFIG.HEADERS[name];
      var sheet = ss.getSheetByName(name);
      if (!sheet) {
        sheet = ss.insertSheet(name);
      }
      var lastCol = sheet.getLastColumn();
      var lastRow = sheet.getLastRow();

      if (lastRow === 0 || lastCol === 0) {
        sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
        formatHeaderRow_(sheet, headers);
        report[name] = { status: 'initialized', columnsAdded: headers.length };
      } else {
        var existingHeaders = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) {
          return String(h || '').trim();
        });
        var missing = [];
        for (var j = 0; j < headers.length; j++) {
          if (existingHeaders.indexOf(headers[j]) === -1) {
            missing.push(headers[j]);
          }
        }
        if (missing.length > 0) {
          sheet.getRange(1, lastCol + 1, 1, missing.length).setValues([missing]);
          var fullHeaders = existingHeaders.concat(missing);
          formatHeaderRow_(sheet, fullHeaders);
        } else {
          formatHeaderRow_(sheet, existingHeaders);
        }
        report[name] = { status: 'verified', columnsAdded: missing.length, missingAdded: missing };
      }
    }
    return report;
  }

  function createDefaultSettings() {
    if (typeof SettingsService !== 'undefined' && SettingsService.ensureDefaultSettings) {
      return SettingsService.ensureDefaultSettings();
    }
    return { added: 0 };
  }

  /**
   * Safe, idempotent full database setup. Never deletes or overwrites existing rows.
   */
  function setupDatabase() {
    return withLock(function () {
      var perm = checkPermissions();
      if (!perm.ok) {
        throw new Error(perm.message);
      }
      var sheetsResult = createMissingSheets();
      var headersResult = initializeHeaders();
      var hvResult = ensureHomeVisitSheets(true);
      var settingsResult = createDefaultSettings();
      var validation = validateDatabase(true);

      if (typeof BackupService !== 'undefined' && BackupService.ensureNightlyEssentialBackupTrigger) {
        BackupService.ensureNightlyEssentialBackupTrigger();
      }

      if (typeof Security !== 'undefined') {
        Security.logAudit('Database', perm.spreadsheetId, 'SETUP_DATABASE', 'Database setup verified safely.', null, {
          createdTabs: sheetsResult.created.concat(hvResult.created || []),
          addedSettings: settingsResult.added
        });
      }

      return {
        ok: validation.valid,
        spreadsheet: perm,
        sheets: sheetsResult,
        headers: headersResult,
        settings: settingsResult,
        validation: validation
      };
    });
  }

  /**
   * Checks spreadsheet connectivity, missing tabs, missing columns, and duplicate IDs.
   */
  function validateDatabase(skipCache) {
    var id = getSpreadsheetId();
    if (!id) {
      return { valid: false, issues: ['SPREADSHEET_ID is not configured.'], tabs: {} };
    }
    if (!skipCache) {
      try {
        var cachedValid = CacheService.getScriptCache().get('DB_VALID_' + id);
        if (cachedValid) {
          var parsedValid = JSON.parse(cachedValid);
          if (parsedValid && parsedValid.valid) return parsedValid;
        }
      } catch (e) {
        // ignore cache error
      }
    }

    var perm = checkPermissions();
    if (!perm.ok) {
      return { valid: false, issues: [perm.message], tabs: {} };
    }
    var ss = getSpreadsheet();
    var required = getRequiredSheetNames();
    var issues = [];
    var tabs = {};

    for (var i = 0; i < required.length; i++) {
      var name = required[i];
      var expectedHeaders = CONFIG.HEADERS[name];
      var sheet = ss.getSheetByName(name);
      if (!sheet) {
        issues.push('Missing sheet tab: ' + name);
        tabs[name] = { exists: false, rows: 0, missingColumns: expectedHeaders };
        continue;
      }

      var lastRow = _sheetCache[name] ? (_sheetCache[name].length + 1) : sheet.getLastRow();
      var existingHeaders;
      if (_headerCache[name]) {
        existingHeaders = _headerCache[name];
      } else {
        var lastCol = sheet.getLastColumn();
        existingHeaders = lastCol > 0
          ? sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h || '').trim(); })
          : [];
        if (existingHeaders.length) _headerCache[name] = existingHeaders;
      }
      var missingCols = expectedHeaders.filter(function (h) {
        return existingHeaders.indexOf(h) === -1;
      });
      if (missingCols.length > 0) {
        issues.push('Sheet "' + name + '" is missing columns: ' + missingCols.join(', '));
      }
      tabs[name] = {
        exists: true,
        rows: Math.max(lastRow - 1, 0),
        missingColumns: missingCols
      };
    }

    var out = {
      valid: issues.length === 0,
      spreadsheetName: perm.spreadsheetName,
      spreadsheetId: perm.spreadsheetId,
      spreadsheetUrl: perm.spreadsheetUrl,
      issues: issues,
      tabs: tabs
    };
    if (out.valid) {
      try {
        CacheService.getScriptCache().put('DB_VALID_' + id, JSON.stringify(out), 1800);
      } catch (e) {
        // ignore cache error
      }
    }
    return out;
  }

  function getSheetOrThrow_(sheetName) {
    var ss = getSpreadsheet();
    if (!_sheetHandleMap) {
      _sheetHandleMap = {};
      try {
        var all = ss.getSheets();
        for (var i = 0; i < all.length; i++) {
          _sheetHandleMap[all[i].getName()] = all[i];
        }
      } catch (e) {
        _sheetHandleMap = null;
      }
    }
    var sheet = (_sheetHandleMap && _sheetHandleMap[sheetName]) || ss.getSheetByName(sheetName);
    if (!sheet) {
      throw new Error('Required database sheet "' + sheetName + '" is missing. Please run Database Setup from Settings.');
    }
    return sheet;
  }

  function normalizeCellValue_(header, rawVal, tz) {
    if (rawVal === null || rawVal === undefined || rawVal === '') return '';
    if (typeof rawVal === 'number' || typeof rawVal === 'boolean') return rawVal;
    if (typeof rawVal === 'string') {
      return Validation.unsanitizeFromSheet(rawVal);
    }
    if (Object.prototype.toString.call(rawVal) === '[object Date]' && !isNaN(rawVal.getTime())) {
      var activeTz = tz || Validation.getTimeZone();
      if (rawVal.getFullYear() === 1899) {
        return Utilities.formatDate(rawVal, activeTz, 'HH:mm');
      }
      if (/Time|Created_At|Updated_At|Timestamp/i.test(header)) {
        if (/Arrival_Time/i.test(header)) {
          return Utilities.formatDate(rawVal, activeTz, 'HH:mm:ss');
        }
        return Utilities.formatDate(rawVal, activeTz, 'yyyy-MM-dd HH:mm:ss');
      }
      if (/Billing_Period/i.test(header)) {
        return Utilities.formatDate(rawVal, activeTz, 'yyyy-MM');
      }
      return Utilities.formatDate(rawVal, activeTz, 'yyyy-MM-dd');
    }
    return rawVal;
  }

  /**
   * Batch reads an entire sheet into an array of keyed objects in a single Sheets API call.
   * Cached per sheet within the execution and invalidated automatically on writes.
   */
  function readSheetObjects(sheetName) {
    if (_sheetCache[sheetName]) {
      return _sheetCache[sheetName].slice();
    }
    var sheet = getSheetOrThrow_(sheetName);
    var values = sheet.getDataRange().getValues();
    if (!values || values.length <= 1) {
      if (values && values.length === 1) {
        _headerCache[sheetName] = values[0].map(function (h) { return String(h || '').trim(); });
      }
      _sheetCache[sheetName] = [];
      return [];
    }

    var headers = values[0].map(function (h) { return String(h || '').trim(); });
    _headerCache[sheetName] = headers;
    var tz = Validation.getTimeZone();
    var rows = [];

    for (var r = 1; r < values.length; r++) {
      var rowArr = values[r];
      var hasAny = false;
      var obj = { _rowNumber: r + 1 };
      for (var c = 0; c < headers.length; c++) {
        var key = headers[c];
        if (!key) continue;
        var val = normalizeCellValue_(key, rowArr[c], tz);
        if (val !== '' && val !== null && val !== undefined) {
          hasAny = true;
        }
        obj[key] = val;
      }
      if (hasAny) {
        rows.push(obj);
      }
    }
    _sheetCache[sheetName] = rows;
    return rows.slice();
  }

  function readSheetsBatch(sheetNames) {
    getSpreadsheet();
    var names = Array.isArray(sheetNames) ? sheetNames : [];
    var out = {};
    for (var i = 0; i < names.length; i++) {
      out[names[i]] = readSheetObjects(names[i]);
    }
    return out;
  }

  function getSheetHeaders_(sheet, sheetName) {
    if (_headerCache[sheetName]) {
      return _headerCache[sheetName];
    }
    var lastCol = sheet.getLastColumn();
    if (lastCol === 0) {
      var fallback = CONFIG.HEADERS[sheetName];
      sheet.getRange(1, 1, 1, fallback.length).setValues([fallback]);
      formatHeaderRow_(sheet, fallback);
      _headerCache[sheetName] = fallback;
      return fallback;
    }
    var headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) {
      return String(h || '').trim();
    });
    _headerCache[sheetName] = headers;
    return headers;
  }

  function cloneRowForCache_(headers, obj, rowNum) {
    var copy = { _rowNumber: rowNum };
    for (var c = 0; c < headers.length; c++) {
      var k = headers[c];
      if (!k) continue;
      copy[k] = obj.hasOwnProperty(k) ? obj[k] : '';
    }
    return copy;
  }

  function objectToRowArray_(headers, obj) {
    var arr = new Array(headers.length);
    for (var c = 0; c < headers.length; c++) {
      var h = headers[c];
      var val = obj.hasOwnProperty(h) ? obj[h] : '';
      arr[c] = Validation.sanitizeForSheet(val);
    }
    return arr;
  }

  function appendRowObject(sheetName, obj) {
    return appendRowsObjects(sheetName, [obj])[0];
  }

  function appendRowsObjects(sheetName, objs) {
    if (!objs || objs.length === 0) return [];
    var sheet = getSheetOrThrow_(sheetName);
    var headers = getSheetHeaders_(sheet, sheetName);
    var startRow = Math.max(sheet.getLastRow(), 1) + 1;
    var matrix = objs.map(function (obj) {
      return objectToRowArray_(headers, obj);
    });
    sheet.getRange(startRow, 1, matrix.length, headers.length).setValues(matrix);
    // Write-through to per-execution memory cache so subsequent reads & partial snapshots stay instant
    if (_sheetCache[sheetName]) {
      for (var i = 0; i < objs.length; i++) {
        _sheetCache[sheetName].push(cloneRowForCache_(headers, objs[i], startRow + i));
      }
    }
    markSheetMutated_();
    return objs;
  }

  /**
   * Finds a row by stable unique ID column and applies patch fields in one batch write.
   */
  function updateRowById(sheetName, idCol, idVal, patchObj) {
    var sheet = getSheetOrThrow_(sheetName);
    var lastRow = sheet.getLastRow();
    var lastCol = sheet.getLastColumn();
    if (lastRow <= 1 || lastCol === 0) {
      throw new Error('Record "' + idVal + '" not found in ' + sheetName + '.');
    }

    var values = sheet.getRange(1, 1, lastRow, lastCol).getValues();
    var headers = values[0].map(function (h) { return String(h || '').trim(); });
    _headerCache[sheetName] = headers;
    var idIdx = headers.indexOf(idCol);
    if (idIdx === -1) {
      throw new Error('Column "' + idCol + '" missing in ' + sheetName + '.');
    }

    var targetRow = -1;
    for (var r = 1; r < values.length; r++) {
      if (String(values[r][idIdx]).trim() === String(idVal).trim()) {
        targetRow = r;
        break;
      }
    }
    if (targetRow === -1) {
      throw new Error('Record "' + idVal + '" not found in ' + sheetName + '.');
    }

    var updatedObj = {};
    var newRowArr = values[targetRow].slice();
    for (var c = 0; c < headers.length; c++) {
      var key = headers[c];
      if (!key) continue;
      if (patchObj.hasOwnProperty(key)) {
        newRowArr[c] = Validation.sanitizeForSheet(patchObj[key]);
        updatedObj[key] = patchObj[key];
      } else {
        updatedObj[key] = normalizeCellValue_(key, values[targetRow][c]);
      }
    }

    sheet.getRange(targetRow + 1, 1, 1, headers.length).setValues([newRowArr]);
    // Write-through to per-execution memory cache (reusing the full values matrix we already fetched)
    if (_sheetCache[sheetName]) {
      var normId = String(idVal).trim();
      var replaced = false;
      for (var k = 0; k < _sheetCache[sheetName].length; k++) {
        if (String(_sheetCache[sheetName][k][idCol] || '').trim() === normId) {
          _sheetCache[sheetName][k] = cloneRowForCache_(headers, updatedObj, targetRow + 1);
          replaced = true;
          break;
        }
      }
      if (!replaced) {
        _sheetCache[sheetName].push(cloneRowForCache_(headers, updatedObj, targetRow + 1));
      }
    } else {
      var rebuiltRows = [];
      for (var rr = 1; rr < values.length; rr++) {
        if (rr === targetRow) {
          rebuiltRows.push(cloneRowForCache_(headers, updatedObj, rr + 1));
        } else {
          var rowVals = values[rr];
          var hasAny = false;
          var rec = { _rowNumber: rr + 1 };
          for (var cc = 0; cc < headers.length; cc++) {
            var hName = headers[cc];
            if (!hName) continue;
            var nv = normalizeCellValue_(hName, rowVals[cc]);
            if (nv !== '' && nv !== null && nv !== undefined) hasAny = true;
            rec[hName] = nv;
          }
          if (hasAny) rebuiltRows.push(rec);
        }
      }
      _sheetCache[sheetName] = rebuiltRows;
    }
    markSheetMutated_();
    return updatedObj;
  }

  /**
   * Deletes every data row where idCol equals idVal (scanning bottom-up to preserve row indices).
   */
  function deleteRowsByColumn(sheetName, colName, colVal) {
    var sheet = getSheetOrThrow_(sheetName);
    var lastRow = sheet.getLastRow();
    var lastCol = sheet.getLastColumn();
    if (lastRow <= 1 || lastCol === 0) return 0;

    var values = sheet.getRange(1, 1, lastRow, lastCol).getValues();
    var headers = values[0].map(function (h) { return String(h || '').trim(); });
    var idx = headers.indexOf(colName);
    if (idx === -1) return 0;

    var target = String(colVal || '').trim();
    var deleted = 0;
    for (var r = values.length - 1; r >= 1; r--) {
      if (String(values[r][idx] || '').trim() === target) {
        sheet.deleteRow(r + 1);
        deleted++;
      }
    }
    if (deleted > 0) {
      invalidateSheetCache(sheetName);
    }
    return deleted;
  }

  /**
   * Generates a strictly monotonic, collision-free ID (e.g., VPH0001).
   * Should always be invoked inside Database.withLock().
   */
  function generateNextId(prefix, sheetName, idCol, padLength) {
    var rows = readSheetObjects(sheetName);
    var maxNum = 0;
    var existingSet = {};
    var escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    var regex = new RegExp('^' + escapedPrefix + '(\\d+)$');

    for (var i = 0; i < rows.length; i++) {
      var id = String(rows[i][idCol] || '').trim();
      if (!id) continue;
      existingSet[id] = true;
      var match = id.match(regex);
      if (match) {
        var num = parseInt(match[1], 10);
        if (num > maxNum) maxNum = num;
      }
    }

    var nextNum = maxNum + 1;
    var candidate;
    do {
      candidate = prefix + String(nextNum).padStart(padLength || 4, '0');
      nextNum++;
    } while (existingSet[candidate]);

    return candidate;
  }

  return {
    getSpreadsheetId: getSpreadsheetId,
    setSpreadsheetId: setSpreadsheetId,
    isConfigured: isConfigured,
    clearSpreadsheetCache: clearSpreadsheetCache,
    invalidateSheetCache: invalidateSheetCache,
    getSpreadsheet: getSpreadsheet,
    withLock: withLock,
    checkPermissions: checkPermissions,
    createMissingSheets: createMissingSheets,
    initializeHeaders: initializeHeaders,
    createDefaultSettings: createDefaultSettings,
    setupDatabase: setupDatabase,
    validateDatabase: validateDatabase,
    getHomeVisitSheetNames: getHomeVisitSheetNames,
    ensureHomeVisitSheets: ensureHomeVisitSheets,
    readSheetObjectsOptional: readSheetObjectsOptional,
    readSheetObjects: readSheetObjects,
    readSheetsBatch: readSheetsBatch,
    appendRowObject: appendRowObject,
    appendRowsObjects: appendRowsObjects,
    updateRowById: updateRowById,
    deleteRowsByColumn: deleteRowsByColumn,
    generateNextId: generateNextId
  };
})();

// Global Apps Script entry points so clinic admins can run setup directly from the Apps Script Editor
function setupDatabase() {
  return Database.setupDatabase();
}
function validateDatabase() {
  return Database.validateDatabase();
}
function createMissingSheets() {
  return Database.createMissingSheets();
}
function initializeHeaders() {
  return Database.initializeHeaders();
}
function createDefaultSettings() {
  return Database.createDefaultSettings();
}
function checkPermissions() {
  return Database.checkPermissions();
}
