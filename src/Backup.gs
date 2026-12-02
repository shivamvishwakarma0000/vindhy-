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
      if (f.getName().indexOf('Vindhy_Clinic_Backup_') === 0) {
        files.push({ file: f, created: f.getDateCreated().getTime() });
      }
    }
    files.sort(function (a, b) { return b.created - a.created; });
    for (var i = retentionCount; i < files.length; i++) {
      // Only trash old backup files in the dedicated backup folder; never touch the primary sheet
      files[i].file.setTrashed(true);
    }
  }

  function createManualBackup(isScheduled) {
    return Database.withLock(function () {
      if (!isScheduled) {
        Security.requirePermission('backup.run');
      }
      var primarySs = Database.getSpreadsheet();
      var primaryId = primarySs.getId();
      var timestamp = Utilities.formatDate(new Date(), Validation.getTimeZone(), 'yyyy-MM-dd_HH-mm-ss');
      var backupName = 'Vindhy_Clinic_Backup_' + timestamp;

      var folder = getOrCreateBackupFolder_();
      var primaryFile = DriveApp.getFileById(primaryId);
      var backupFile = primaryFile.makeCopy(backupName, folder);

      var retention = parseInt(SettingsService.getCachedSetting('backup_retention_count', '10'), 10) || 10;
      enforceRetention_(folder, retention);

      var nowDisplay = Validation.nowTimestampIST();
      SettingsService.updateSystemSettingInternal('last_backup_at', nowDisplay);
      SettingsService.updateSystemSettingInternal('last_backup_status', 'Success (' + backupName + ')');

      Security.logAudit('Backup', backupFile.getId(), isScheduled ? 'SCHEDULED_BACKUP' : 'MANUAL_BACKUP',
        'Created backup ' + backupName + ' in Drive folder ' + folder.getName(), null, {
          backupUrl: backupFile.getUrl(),
          retentionLimit: retention
        });

      return {
        ok: true,
        backupName: backupName,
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
        .atHour(22)
        .create();
    }

    SettingsService.updateSystemSettingInternal('scheduled_backup_enabled', enabled ? 'true' : 'false');
    SettingsService.updateSystemSettingInternal('scheduled_backup_frequency_days', String(days));

    Security.logAudit('Backup', 'SCHEDULE', 'CONFIGURE_SCHEDULED_BACKUP',
      enabled ? ('Enabled every ' + days + ' day(s)') : 'Disabled scheduled backups', null, {
        enabled: !!enabled,
        frequencyDays: days
      });

    return { enabled: !!enabled, frequencyDays: days };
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
    exportAllSheetsCsv: exportAllSheetsCsv
  };
})();

function runScheduledBackup() {
  return BackupService.createManualBackup(true);
}
