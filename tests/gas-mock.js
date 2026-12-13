const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

class MockRange {
  constructor(sheet, row, col, numRows, numCols) {
    this.sheet = sheet;
    this.row = row;
    this.col = col;
    this.numRows = numRows;
    this.numCols = numCols;
  }
  getValues() {
    const out = [];
    for (let r = 0; r < this.numRows; r++) {
      const rowData = [];
      const rowArr = this.sheet._data[this.row - 1 + r] || [];
      for (let c = 0; c < this.numCols; c++) {
        const val = rowArr[this.col - 1 + c];
        rowData.push(val === undefined ? '' : val);
      }
      out.push(rowData);
    }
    return out;
  }
  setValues(matrix) {
    for (let r = 0; r < matrix.length; r++) {
      const targetRow = this.row - 1 + r;
      while (this.sheet._data.length <= targetRow) {
        this.sheet._data.push([]);
      }
      for (let c = 0; c < matrix[r].length; c++) {
        const targetCol = this.col - 1 + c;
        this.sheet._data[targetRow][targetCol] = matrix[r][c];
      }
    }
    return this;
  }
  setBackground() { return this; }
  setFontColor() { return this; }
  setFontWeight() { return this; }
  setNumberFormat() { return this; }
}

class MockSheet {
  constructor(name) {
    this.name = name;
    this._data = [];
    this._frozenRows = 0;
  }
  getName() { return this.name; }
  getLastRow() {
    for (let r = this._data.length - 1; r >= 0; r--) {
      if (this._data[r] && this._data[r].some(v => v !== '' && v !== undefined && v !== null)) {
        return r + 1;
      }
    }
    return 0;
  }
  getLastColumn() {
    let maxCol = 0;
    for (let r = 0; r < this._data.length; r++) {
      if (this._data[r] && this._data[r].length > maxCol) {
        maxCol = this._data[r].length;
      }
    }
    return maxCol;
  }
  getMaxRows() { return Math.max(this._data.length, 100); }
  setFrozenRows(n) { this._frozenRows = n; }
  deleteRow(rowNum) {
    if (rowNum >= 1 && rowNum <= this._data.length) {
      this._data.splice(rowNum - 1, 1);
    }
  }
  getRange(row, col, numRows = 1, numCols = 1) {
    return new MockRange(this, row, col, numRows, numCols);
  }
  getDataRange() {
    const lr = this.getLastRow();
    const lc = this.getLastColumn();
    if (lr === 0 || lc === 0) {
      return { getValues: () => [] };
    }
    return this.getRange(1, 1, lr, lc);
  }
}

class MockSpreadsheet {
  constructor(id, name = 'Vindhy_Test_Spreadsheet') {
    this.id = id;
    this.name = name;
    this._sheets = new Map();
    this._sheets.set('Sheet1', new MockSheet('Sheet1'));
  }
  getId() { return this.id; }
  getName() { return this.name; }
  getUrl() { return `https://docs.google.com/spreadsheets/d/${this.id}/edit`; }
  getSheets() { return Array.from(this._sheets.values()); }
  getSheetByName(name) { return this._sheets.get(name) || null; }
  insertSheet(name) {
    const s = new MockSheet(name);
    this._sheets.set(name, s);
    return s;
  }
  deleteSheet(sheetObj) {
    if (!sheetObj) return;
    const nm = typeof sheetObj.getName === 'function' ? sheetObj.getName() : String(sheetObj);
    this._sheets.delete(nm);
  }
}

function formatDateInTZ(dateObj, tz, pattern) {
  // Use Intl to convert accurately to Asia/Kolkata (+05:30)
  const d = dateObj instanceof Date ? dateObj : new Date(dateObj);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz || 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(d);
  const map = {};
  for (const p of parts) map[p.type] = p.value;
  const hh = map.hour === '24' ? '00' : map.hour;
  if (pattern === 'yyyy-MM-dd') return `${map.year}-${map.month}-${map.day}`;
  if (pattern === 'yyyy-MM') return `${map.year}-${map.month}`;
  if (pattern === 'HH:mm:ss') return `${hh}:${map.minute}:${map.second}`;
  if (pattern === 'yyyy-MM-dd HH:mm:ss') return `${map.year}-${map.month}-${map.day} ${hh}:${map.minute}:${map.second}`;
  if (pattern === 'yyyy-MM-dd_HH-mm-ss') return `${map.year}-${map.month}-${map.day}_${hh}-${map.minute}-${map.second}`;
  return `${map.year}-${map.month}-${map.day}`;
}

function createGasTestEnv(options = {}) {
  const spreadsheets = new Map();
  const testSheetId = options.spreadsheetId || 'TEST_SPREADSHEET_1234567890';
  spreadsheets.set(testSheetId, new MockSpreadsheet(testSheetId));

  const scriptProps = new Map();
  if (options.autoConnect !== false) {
    scriptProps.set('SPREADSHEET_ID', testSheetId);
  }
  const scriptCache = new Map();

  let activeEmail = options.activeEmail !== undefined ? options.activeEmail : 'admin@vindhyclinic.com';
  let effectiveEmail = options.effectiveEmail !== undefined ? options.effectiveEmail : 'admin@vindhyclinic.com';
  const triggers = [];
  const driveFiles = new Map();
  driveFiles.set(testSheetId, {
    id: testSheetId,
    name: 'Vindhy_Test_Spreadsheet',
    makeCopy(newName) {
      const copyId = 'BACKUP_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
      const fileObj = {
        _trashed: false,
        _created: new Date(),
        getId: () => copyId,
        getName: () => newName,
        getUrl: () => `https://docs.google.com/spreadsheets/d/${copyId}`,
        getDateCreated: () => fileObj._created,
        setTrashed: (t) => { fileObj._trashed = !!t; }
      };
      const origSs = spreadsheets.get(this.id || testSheetId);
      if (origSs) {
        const clonedSs = new MockSpreadsheet(copyId, newName);
        clonedSs._sheets.clear();
        for (const sh of origSs.getSheets()) {
          const cs = new MockSheet(sh.getName());
          cs._data = sh._data.map(r => r.slice());
          clonedSs._sheets.set(sh.getName(), cs);
        }
        spreadsheets.set(copyId, clonedSs);
      }
      driveFiles.set(copyId, fileObj);
      return fileObj;
    }
  });

  const backupFolderFiles = [];
  const mockFolder = {
    getName: () => 'Vindhy_Clinic_Backups',
    getFiles: () => {
      let idx = 0;
      const active = backupFolderFiles.filter(f => !f._trashed);
      return {
        hasNext: () => idx < active.length,
        next: () => active[idx++]
      };
    }
  };

  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Number,
    String,
    Array,
    Object,
    RegExp,
    Error,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    Logger: { log: () => {} },
    Session: {
      getActiveUser: () => ({ getEmail: () => activeEmail }),
      getEffectiveUser: () => ({ getEmail: () => effectiveEmail })
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => scriptProps.get(k) || null,
        setProperty: (k, v) => { scriptProps.set(k, String(v)); }
      })
    },
    CacheService: {
      getScriptCache: () => ({
        get: (k) => scriptCache.get(k) || null,
        put: (k, v) => { scriptCache.set(k, String(v)); }
      })
    },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => true,
        releaseLock: () => {}
      })
    },
    Utilities: {
      formatDate: (d, tz, pat) => formatDateInTZ(d, tz, pat),
      getUuid: () => 'uuid-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10),
      base64Decode: (s) => Buffer.from(String(s || ''), 'base64'),
      newBlob: (bytes) => ({
        getDataAsString: (charset) => Buffer.from(bytes || []).toString(charset === 'UTF-8' ? 'utf8' : 'utf8')
      })
    },
    SpreadsheetApp: {
      openById: (id) => {
        if (!spreadsheets.has(id)) throw new Error('Spreadsheet not found: ' + id);
        return spreadsheets.get(id);
      }
    },
    DriveApp: {
      getFoldersByName: (name) => {
        let used = false;
        return {
          hasNext: () => !used && name === 'Vindhy_Clinic_Backups',
          next: () => { used = true; return mockFolder; }
        };
      },
      createFolder: () => mockFolder,
      getFileById: (id) => ({
        makeCopy: (name) => {
          const f = driveFiles.get(id).makeCopy(name);
          backupFolderFiles.push(f);
          return f;
        }
      })
    },
    ScriptApp: {
      getProjectTriggers: () => triggers.slice(),
      deleteTrigger: (t) => {
        const i = triggers.indexOf(t);
        if (i !== -1) triggers.splice(i, 1);
      },
      newTrigger: (fn) => ({
        timeBased: () => ({
          everyDays: (days) => ({
            atHour: (hr) => {
              const chain = {
                nearMinute: (min) => ({
                  create: () => { triggers.push({ getHandlerFunction: () => fn, everyDays: days, atHour: hr, nearMinute: min }); }
                }),
                create: () => { triggers.push({ getHandlerFunction: () => fn, everyDays: days, atHour: hr }); }
              };
              return chain;
            }
          })
        })
      })
    },
    HtmlService: {
      XFrameOptionsMode: { ALLOWALL: 'ALLOWALL', DEFAULT: 'DEFAULT' },
      createTemplateFromFile: () => ({
        evaluate: () => {
          const out = {
            setTitle: () => out,
            setFaviconUrl: () => out,
            setXFrameOptionsMode: () => out,
            addMetaTag: () => out
          };
          return out;
        }
      }),
      createHtmlOutputFromFile: () => ({ getContent: () => '' })
    },
    ContentService: {
      MimeType: { JSON: 'application/json', TEXT: 'text/plain', JAVASCRIPT: 'application/javascript' },
      createTextOutput: (txt) => {
        let mime = 'text/plain';
        const out = {
          setMimeType: (m) => { mime = m; return out; },
          getMimeType: () => mime,
          getContent: () => String(txt || '')
        };
        return out;
      }
    },
    __setActiveUserEmail: (email) => { activeEmail = email; },
    __setEffectiveUserEmail: (email) => { effectiveEmail = email; },
    __getSpreadsheet: () => spreadsheets.get(testSheetId),
    __getBackupFiles: () => backupFolderFiles
  };

  vm.createContext(sandbox);

  const srcDir = path.join(__dirname, '..', 'src');
  const loadOrder = [
    'Config.gs',
    'Validation.gs',
    'Security.gs',
    'Database.gs',
    'Settings.gs',
    'Charges.gs',
    'Packages.gs',
    'Payments.gs',
    'Patients.gs',
    'Appointments.gs',
    'Attendance.gs',
    'Reports.gs',
    'HomeVisit.gs',
    'Backup.gs',
    'Code.gs'
  ];

  for (const file of loadOrder) {
    const code = fs.readFileSync(path.join(srcDir, file), 'utf8');
    vm.runInContext(code, sandbox, { filename: file });
  }

  if (options.runSetup !== false) {
    sandbox.setupDatabase();
  }

  return sandbox;
}

module.exports = { createGasTestEnv };
