/**
 * Backup.gs
 * Non-destructive Google Drive backup creation with retention management,
 * optional scheduled trigger setup, and full-database CSV export bundle.
 */

var BackupService = (function () {
  function getOrCreateBackupFolder_() {
    var folderName = CONFIG.BACKUP_FOLDER_NAME;
    var folders = DriveApp.getFoldersByName(folderName);
    if (folders.hasNext()) {
      return folders.next();
    }
    return DriveApp.createFolder(folderName);
  }

  function enforceRetention_(folder, retentionCount) {
    var files = [];
    var iter = folder.getFiles();
    while (iter.hasNext()) {
      var f = iter.next();
      var nm = f.getName();
      if (nm.indexOf('Vindhy_Clinic_Backup_') === 0 || nm.indexOf('Vindhy_Essential_Backup_') === 0) {
        files.push({ file: f, created: f.getDateCreated().getTime() });
      }
    }
    files.sort(function (a, b) { return b.created - a.created; });
    for (var i = retentionCount; i < files.length; i++) {
      // Only trash old backup files in the dedicated backup folder; never touch the primary sheet
      files[i].file.setTrashed(true);
    }
  }

  function trimNonEssentialBackupTabs_(backupSpreadsheetId) {
    try {
      var ss = SpreadsheetApp.openById(backupSpreadsheetId);
      var essentialNames = {};
      var keys = [
        CONFIG.SHEETS.PATIENTS, CONFIG.SHEETS.APPOINTMENTS, CONFIG.SHEETS.ATTENDANCE,
        CONFIG.SHEETS.CHARGES, CONFIG.SHEETS.PAYMENTS, CONFIG.SHEETS.ALLOCATIONS,
        CONFIG.SHEETS.PACKAGES, CONFIG.SHEETS.TREATMENT_RECORDS, CONFIG.SHEETS.SETTINGS,
        CONFIG.SHEETS.HV_PATIENTS, CONFIG.SHEETS.HV_LOGS, CONFIG.SHEETS.HV_PAYMENTS
      ];
      for (var k = 0; k < keys.length; k++) essentialNames[keys[k]] = true;
      var sheets = ss.getSheets();
      for (var s = sheets.length - 1; s >= 0; s--) {
        if (!essentialNames[sheets[s].getName()] && ss.getSheets().length > 1) {
          ss.deleteSheet(sheets[s]);
        }
      }
    } catch (e) {}
  }

  function createManualBackup(isScheduled, options) {
    return Database.withLock(function () {
      if (!isScheduled) {
        Security.requirePermission('backup.run');
      }
      var essentialOnly = Boolean((options && options.essentialOnly) || isScheduled);
      var primarySs = Database.getSpreadsheet();
      var primaryId = primarySs.getId();
      var timestamp = Utilities.formatDate(new Date(), Validation.getTimeZone(), 'yyyy-MM-dd_HH-mm-ss');
      var backupName = (essentialOnly ? 'Vindhy_Essential_Backup_' : 'Vindhy_Clinic_Backup_') + timestamp;

      var folder = getOrCreateBackupFolder_();
      var primaryFile = DriveApp.getFileById(primaryId);
      var backupFile = primaryFile.makeCopy(backupName, folder);
      if (essentialOnly) {
        trimNonEssentialBackupTabs_(backupFile.getId());
      }

      var retention = parseInt(SettingsService.getCachedSetting('backup_retention_count', '10'), 10) || 10;
      enforceRetention_(folder, retention);

      var nowDisplay = Validation.nowTimestampIST();
      SettingsService.updateSystemSettingInternal('last_backup_at', nowDisplay);
      SettingsService.updateSystemSettingInternal('last_backup_status', 'Success (' + backupName + ')');

      Security.logAudit('Backup', backupFile.getId(), isScheduled ? 'SCHEDULED_ESSENTIAL_BACKUP' : 'MANUAL_BACKUP',
        'Created backup ' + backupName + ' in Drive folder ' + folder.getName(), null, {
          backupUrl: backupFile.getUrl(),
          essentialOnly: essentialOnly,
          retentionLimit: retention
        });

      return {
        ok: true,
        backupName: backupName,
        essentialOnly: essentialOnly,
        backupFileId: backupFile.getId(),
        backupUrl: backupFile.getUrl(),
        folderName: folder.getName(),
        timestamp: nowDisplay,
        retentionLimit: retention
      };
    });
  }

  function configureScheduledBackup(enabled, frequencyDays) {
    Security.requirePermission('settings.write');
    var triggers = ScriptApp.getProjectTriggers();
    for (var i = 0; i < triggers.length; i++) {
      if (triggers[i].getHandlerFunction() === 'runScheduledBackup') {
        ScriptApp.deleteTrigger(triggers[i]);
      }
    }

    var days = parseInt(frequencyDays || 1, 10);
    if (isNaN(days) || days < 1) days = 1;

    if (enabled) {
      ScriptApp.newTrigger('runScheduledBackup')
        .timeBased()
        .everyDays(days)
        .atHour(23)
        .nearMinute(50)
        .create();
    }

    SettingsService.updateSystemSettingInternal('scheduled_backup_enabled', enabled ? 'true' : 'false');
    SettingsService.updateSystemSettingInternal('scheduled_backup_frequency_days', String(days));

    Security.logAudit('Backup', 'SCHEDULE', 'CONFIGURE_SCHEDULED_BACKUP',
      enabled ? ('Enabled daily 11:50 PM essential backup every ' + days + ' day(s)') : 'Disabled scheduled backups', null, {
        enabled: !!enabled,
        frequencyDays: days,
        scheduledTimeIST: '23:50'
      });

    return { enabled: !!enabled, frequencyDays: days, scheduledTimeIST: '23:50' };
  }

  function ensureNightlyEssentialBackupTrigger() {
    try {
      var props = (typeof PropertiesService !== 'undefined' && PropertiesService.getScriptProperties)
        ? PropertiesService.getScriptProperties()
        : null;
      var migrated = props ? props.getProperty('NIGHTLY_2350_MIGRATED') === '1' : true;
      var existingSetting = SettingsService.getCachedSetting('scheduled_backup_enabled', 'true');
      if (!migrated) {
        SettingsService.updateSystemSettingInternal('scheduled_backup_enabled', 'true');
        if (props) props.setProperty('NIGHTLY_2350_MIGRATED', '1');
        existingSetting = 'true';
        // Replace any old 10 PM trigger with the 11:50 PM IST essential backup trigger
        var oldTrigs = ScriptApp.getProjectTriggers();
        for (var oi = 0; oi < oldTrigs.length; oi++) {
          if (oldTrigs[oi].getHandlerFunction() === 'runScheduledBackup') {
            ScriptApp.deleteTrigger(oldTrigs[oi]);
          }
        }
      }
      if (existingSetting === 'false') return false;
      var triggers = ScriptApp.getProjectTriggers();
      for (var i = 0; i < triggers.length; i++) {
        if (triggers[i].getHandlerFunction() === 'runScheduledBackup') return true;
      }
      var days = parseInt(SettingsService.getCachedSetting('scheduled_backup_frequency_days', '1'), 10) || 1;
      ScriptApp.newTrigger('runScheduledBackup')
        .timeBased()
        .everyDays(days)
        .atHour(23)
        .nearMinute(50)
        .create();
      return true;
    } catch (e) {
      return false;
    }
  }

  /**
   * Exports all important sheets as CSV files (for local archival download from the browser).
   */
  function exportAllSheetsCsv() {
    Security.requirePermission('reports.export');
    var tabNames = [
      CONFIG.SHEETS.PATIENTS,
      CONFIG.SHEETS.APPOINTMENTS,
      CONFIG.SHEETS.ATTENDANCE,
      CONFIG.SHEETS.PAYMENTS,
      CONFIG.SHEETS.CHARGES,
      CONFIG.SHEETS.PACKAGES,
      CONFIG.SHEETS.TREATMENT_RECORDS,
      CONFIG.SHEETS.SETTINGS
    ];

    var dateStamp = Validation.todayIST();
    var files = [];
    for (var i = 0; i < tabNames.length; i++) {
      var name = tabNames[i];
      var headers = CONFIG.HEADERS[name];
      var rows = Database.readSheetObjects(name);
      var lines = [headers.map(Validation.csvCell).join(',')];
      for (var r = 0; r < rows.length; r++) {
        var obj = rows[r];
        var cells = headers.map(function (h) {
          return Validation.csvCell(obj[h] !== undefined ? obj[h] : '');
        });
        lines.push(cells.join(','));
      }
      files.push({
        sheetName: name,
        filename: 'vindhy-' + name.toLowerCase() + '-' + dateStamp + '.csv',
        csvContent: lines.join('\r\n'),
        rowCount: rows.length
      });
    }

    return {
      exportedAt: Validation.nowTimestampIST(),
      files: files
    };
  }

  return {
    createManualBackup: createManualBackup,
    configureScheduledBackup: configureScheduledBackup,
    ensureNightlyEssentialBackupTrigger: ensureNightlyEssentialBackupTrigger,
    exportAllSheetsCsv: exportAllSheetsCsv
  };
})();

function runScheduledBackup() {
  return BackupService.createManualBackup(true, { essentialOnly: true });
}
