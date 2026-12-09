/**
 * Validation.gs
 * Decimal-safe monetary helpers, Asia/Kolkata date utilities, input validation,
 * and spreadsheet formula-injection sanitization.
 */

var Validation = (function () {
  var FORMULA_PREFIX_REGEX = /^[=+\-@\t\r]/;

  function getTimeZone() {
    try {
      if (typeof SettingsService !== 'undefined' && SettingsService.peekCachedSetting) {
        return SettingsService.peekCachedSetting('timezone', CONFIG.DEFAULT_TIMEZONE);
      }
    } catch (e) {
      // fallback to default
    }
    return CONFIG.DEFAULT_TIMEZONE;
  }

  /**
   * Formats a Date object in Asia/Kolkata as yyyy-MM-dd.
   */
  function formatDateIST(dateObj) {
    if (!dateObj) return '';
    if (typeof dateObj === 'string') {
      var trimmed = dateObj.trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
      var parsed = new Date(trimmed);
      if (isNaN(parsed.getTime())) return '';
      return Utilities.formatDate(parsed, getTimeZone(), 'yyyy-MM-dd');
    }
    if (Object.prototype.toString.call(dateObj) === '[object Date]' && !isNaN(dateObj.getTime())) {
      return Utilities.formatDate(dateObj, getTimeZone(), 'yyyy-MM-dd');
    }
    return '';
  }

  /**
   * Returns current date in Asia/Kolkata as yyyy-MM-dd.
   */
  function todayIST() {
    return Utilities.formatDate(new Date(), getTimeZone(), 'yyyy-MM-dd');
  }

  /**
   * Returns current time in Asia/Kolkata as HH:mm:ss.
   */
  function currentTimeIST() {
    return Utilities.formatDate(new Date(), getTimeZone(), 'HH:mm:ss');
  }

  /**
   * Returns current timestamp in Asia/Kolkata as yyyy-MM-dd HH:mm:ss.
   */
  function nowTimestampIST() {
    return Utilities.formatDate(new Date(), getTimeZone(), 'yyyy-MM-dd HH:mm:ss');
  }

  /**
   * Returns yyyy-MM for a given yyyy-MM-dd date string (or today).
   */
  function monthKeyFromDate(dateStr) {
    var normalized = isValidDateString(dateStr) ? dateStr : todayIST();
    return normalized.substring(0, 7);
  }

  /**
   * Adds N days to a yyyy-MM-dd date safely in IST without UTC midnight shift.
   */
  function addDaysIST(dateStr, days) {
    if (!isValidDateString(dateStr)) {
      throw new Error('Invalid date format. Expected YYYY-MM-DD.');
    }
    var parts = dateStr.split('-');
    // Use 12:00 UTC on that calendar date to avoid any DST/timezone boundary shift
    var d = new Date(Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]), 12, 0, 0));
    d.setUTCDate(d.getUTCDate() + Number(days));
    var y = d.getUTCFullYear();
    var m = String(d.getUTCMonth() + 1).padStart(2, '0');
    var day = String(d.getUTCDate()).padStart(2, '0');
    return y + '-' + m + '-' + day;
  }

  function isValidDateString(dateStr) {
    if (typeof dateStr !== 'string') return false;
    var trimmed = dateStr.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return false;
    var parts = trimmed.split('-').map(Number);
    var y = parts[0], m = parts[1], d = parts[2];
    if (m < 1 || m > 12 || d < 1 || d > 31) return false;
    var test = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
    return test.getUTCFullYear() === y && (test.getUTCMonth() + 1) === m && test.getUTCDate() === d;
  }

  function assertValidDate(dateStr, fieldName) {
    if (!isValidDateString(dateStr)) {
      throw new Error((fieldName || 'Date') + ' must be a valid date in YYYY-MM-DD format.');
    }
    return dateStr.trim();
  }

  function assertOptionalDate(dateStr, fieldName) {
    if (dateStr === null || dateStr === undefined || String(dateStr).trim() === '') {
      return '';
    }
    return assertValidDate(String(dateStr).trim(), fieldName);
  }

  /**
   * Decimal-safe conversion to integer paise (2 decimal places).
   */
  function toPaise(amount) {
    if (amount === null || amount === undefined || amount === '') return 0;
    var num = typeof amount === 'number' ? amount : Number(String(amount).replace(/[,₹\s]/g, ''));
    if (!isFinite(num)) {
      throw new Error('Invalid monetary amount: ' + amount);
    }
    return Math.round((num + Number.EPSILON) * 100);
  }

  function fromPaise(paise) {
    return Number((Number(paise || 0) / 100).toFixed(2));
  }

  function roundMoney(amount) {
    return fromPaise(toPaise(amount));
  }

  function assertNonNegativeMoney(amount, fieldName) {
    var paise = toPaise(amount);
    if (paise < 0) {
      throw new Error((fieldName || 'Amount') + ' cannot be negative.');
    }
    return fromPaise(paise);
  }

  function assertPositiveMoney(amount, fieldName) {
    var paise = toPaise(amount);
    if (paise <= 0) {
      throw new Error((fieldName || 'Amount') + ' must be greater than zero.');
    }
    return fromPaise(paise);
  }

  /**
   * Protects against Google Sheets / CSV formula injection (=, +, -, @, tab, CR).
   * Preserves numbers and empty values cleanly.
   */
  function sanitizeForSheet(value) {
    if (value === null || value === undefined) return '';
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    var str = String(value).trim();
    if (str === '') return '';
    if (FORMULA_PREFIX_REGEX.test(str)) {
      return "'" + str;
    }
    return str;
  }

  /**
   * Removes leading apostrophe added solely for sheet text-escaping when reading strings back.
   */
  function unsanitizeFromSheet(value) {
    if (value === null || value === undefined) return '';
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    var str = String(value);
    if (str.length > 1 && str.charAt(0) === "'" && FORMULA_PREFIX_REGEX.test(str.charAt(1))) {
      return str.substring(1);
    }
    return str;
  }

  /**
   * Escapes a cell for RFC-4180 CSV export while guarding against spreadsheet formula injection.
   */
  function csvCell(value) {
    var raw = value === null || value === undefined ? '' : String(value);
    if (FORMULA_PREFIX_REGEX.test(raw)) {
      raw = "'" + raw;
    }
    if (/[",\r\n]/.test(raw)) {
      return '"' + raw.replace(/"/g, '""') + '"';
    }
    return raw;
  }

  function cleanText(val, maxLen) {
    if (val === null || val === undefined) return '';
    var s = String(val).replace(/\s+/g, ' ').trim();
    if (maxLen && s.length > maxLen) {
      s = s.substring(0, maxLen);
    }
    return s;
  }

  function cleanMultilineText(val, maxLen) {
    if (val === null || val === undefined) return '';
    var s = String(val).trim();
    if (maxLen && s.length > maxLen) {
      s = s.substring(0, maxLen);
    }
    return s;
  }

  /**
   * Normalizes phone number digits for duplicate checking and search.
   * Keeps last 10 digits for Indian mobile matching when length >= 10.
   */
  function normalizePhoneDigits(phone) {
    if (!phone) return '';
    var digits = String(phone).replace(/\D/g, '');
    if (digits.length > 10 && (digits.indexOf('91') === 0 || digits.indexOf('0') === 0)) {
      return digits.slice(-10);
    }
    return digits;
  }

  function validatePhoneOptional(phone, label) {
    var clean = cleanText(phone, 25);
    if (!clean) return '';
    var digits = clean.replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 15) {
      throw new Error((label || 'Phone number') + ' must contain 7 to 15 digits.');
    }
    return clean;
  }

  function assertEnum(value, allowed, fieldName) {
    if (allowed.indexOf(value) === -1) {
      throw new Error('Invalid ' + (fieldName || 'value') + ': "' + value + '". Allowed: ' + allowed.join(', '));
    }
    return value;
  }

  function computeAgeFromDob(dobStr, refDateStr) {
    if (!isValidDateString(dobStr)) return '';
    var ref = isValidDateString(refDateStr) ? refDateStr : todayIST();
    var b = dobStr.split('-').map(Number);
    var r = ref.split('-').map(Number);
    var age = r[0] - b[0];
    if (r[1] < b[1] || (r[1] === b[1] && r[2] < b[2])) {
      age--;
    }
    return age >= 0 ? age : '';
  }

  return {
    getTimeZone: getTimeZone,
    formatDateIST: formatDateIST,
    todayIST: todayIST,
    currentTimeIST: currentTimeIST,
    nowTimestampIST: nowTimestampIST,
    monthKeyFromDate: monthKeyFromDate,
    addDaysIST: addDaysIST,
    isValidDateString: isValidDateString,
    assertValidDate: assertValidDate,
    assertOptionalDate: assertOptionalDate,
    toPaise: toPaise,
    fromPaise: fromPaise,
    roundMoney: roundMoney,
    assertNonNegativeMoney: assertNonNegativeMoney,
    assertPositiveMoney: assertPositiveMoney,
    sanitizeForSheet: sanitizeForSheet,
    unsanitizeFromSheet: unsanitizeFromSheet,
    csvCell: csvCell,
    cleanText: cleanText,
    cleanMultilineText: cleanMultilineText,
    normalizePhoneDigits: normalizePhoneDigits,
    validatePhoneOptional: validatePhoneOptional,
    assertEnum: assertEnum,
    computeAgeFromDob: computeAgeFromDob
  };
})();
