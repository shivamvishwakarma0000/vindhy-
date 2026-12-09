/**
 * Config.gs
 * Central configuration, sheet schema definitions, constants, and clinic defaults.
 *
 * IMPORTANT:
 * Do NOT commit a real Spreadsheet ID to public GitHub.
 * Either set SPREADSHEET_ID in Apps Script Project Settings -> Script Properties,
 * or configure it via the in-app Setup screen (stored securely in Script Properties).
 */

var CONFIG = {
  // Replace this placeholder only in a private Script Property (recommended)
  // or locally before pushing with clasp if not using Script Properties.
  SPREADSHEET_ID: 'REPLACE_WITH_YOUR_GOOGLE_SPREADSHEET_ID',

  APP_NAME: 'Vindhy Clinic Management',
  CLINIC_NAME: 'VINDHY PHYSIOTHERAPY AND REHAB CENTER',
  CLINIC_TAGLINE: 'MOVE BETTER • FEEL BETTER • LIVE BETTER',
  DEFAULT_TIMEZONE: 'Asia/Kolkata',
  DEFAULT_CURRENCY: 'INR',
  DEFAULT_CURRENCY_SYMBOL: '₹',
  DEFAULT_SESSION_FEE: 200,
  DEFAULT_PATIENT_ID_PREFIX: 'VPH',
  BACKUP_FOLDER_NAME: 'Vindhy_Clinic_Backups',

  SHEETS: {
    PATIENTS: 'Patients',
    APPOINTMENTS: 'Appointments',
    ATTENDANCE: 'Attendance',
    PAYMENTS: 'Payments',
    CHARGES: 'Charges',
    PACKAGES: 'Patient_Packages',
    TREATMENT_RECORDS: 'Treatment_Records',
    SETTINGS: 'Settings',
    ALLOCATIONS: 'Payment_Allocations',
    AUDIT_LOGS: 'Audit_Logs'
  },

  HEADERS: {
    Patients: [
      'Patient_ID',
      'Patient_Name',
      'Phone_Number',
      'Alternate_Phone',
      'Age',
      'Date_of_Birth',
      'Gender',
      'Address',
      'Registration_Date',
      'First_Visit_Date',
      'Patient_Status',
      'Primary_Reason',
      'Diagnosis',
      'Treatment_Plan',
      'Fee_Type',
      'Agreed_Fee',
      'Preferred_Frequency',
      'Total_Planned_Sessions',
      'Next_Followup_Date',
      'General_Notes',
      'Created_At',
      'Updated_At'
    ],
    Appointments: [
      'Appointment_ID',
      'Patient_ID',
      'Appointment_Date',
      'Appointment_Type',
      'Appointment_Status',
      'Created_At',
      'Updated_At',
      'Notes'
    ],
    Attendance: [
      'Attendance_ID',
      'Patient_ID',
      'Appointment_ID',
      'Visit_Date',
      'Arrival_Time',
      'Attendance_Status',
      'Visit_Type',
      'Session_Number',
      'Session_Notes',
      'Followup_Date',
      'Created_At',
      'Updated_At',
      'Corrected_By',
      'Correction_Reason'
    ],
    Payments: [
      'Transaction_ID',
      'Patient_ID',
      'Transaction_Date',
      'Transaction_Type',
      'Amount',
      'Payment_Mode',
      'Related_Charge_ID',
      'Notes',
      'Created_At',
      'Recorded_By',
      'Correction_Status',
      'Idempotency_Key'
    ],
    Charges: [
      'Charge_ID',
      'Patient_ID',
      'Charge_Date',
      'Charge_Type',
      'Related_Attendance_ID',
      'Billing_Period',
      'Description',
      'Gross_Amount',
      'Discount',
      'Net_Amount',
      'Amount_Paid',
      'Remaining_Due',
      'Charge_Status',
      'Created_At'
    ],
    Patient_Packages: [
      'Package_ID',
      'Patient_ID',
      'Package_Name',
      'Start_Date',
      'Expiry_Date',
      'Total_Sessions',
      'Sessions_Used',
      'Sessions_Remaining',
      'Package_Amount',
      'Amount_Paid',
      'Balance_Amount',
      'Package_Status',
      'Notes'
    ],
    Treatment_Records: [
      'Treatment_Record_ID',
      'Patient_ID',
      'Attendance_ID',
      'Record_Date',
      'Reason_For_Visit',
      'Treatment_Provided',
      'Exercise_Notes',
      'Progress_Notes',
      'Next_Plan',
      'Created_At',
      'Updated_At'
    ],
    Settings: [
      'Setting_Key',
      'Setting_Value',
      'Setting_Group',
      'Description',
      'Updated_At',
      'Updated_By'
    ],
    Payment_Allocations: [
      'Allocation_ID',
      'Patient_ID',
      'Transaction_ID',
      'Charge_ID',
      'Source_Type',
      'Amount',
      'Created_At',
      'Notes'
    ],
    Audit_Logs: [
      'Audit_ID',
      'Timestamp',
      'User_Email',
      'User_Role',
      'Entity_Type',
      'Entity_ID',
      'Action',
      'Details',
      'Previous_Value',
      'New_Value'
    ]
  },

  ENUMS: {
    PATIENT_STATUS: ['Active', 'Completed', 'Dropped', 'Paused', 'Inactive'],
    FEE_TYPES: ['Per-session', 'Monthly', 'Advance/Package'],
    APPOINTMENT_TYPES: ['Regular follow-up', 'New patient appointment', 'Walk-in', 'Rescheduled'],
    APPOINTMENT_STATUS: ['Scheduled', 'Present', 'Absent', 'Cancelled', 'Rescheduled'],
    ATTENDANCE_STATUS: ['Present', 'Absent', 'Pending'],
    TRANSACTION_TYPES: ['Payment', 'Advance Deposit', 'Refund', 'Adjustment'],
    PAYMENT_MODES: ['Cash', 'UPI', 'Card', 'Bank Transfer', 'Other'],
    CHARGE_TYPES: ['Per-session', 'Monthly', 'Package', 'Other agreed fee'],
    CHARGE_STATUS: ['Paid', 'Partially Paid', 'Due', 'Cancelled'],
    PACKAGE_STATUS: ['Active', 'Completed', 'Expired', 'Cancelled'],
    UNPAID_REASONS: ['Payment not done (Due)', 'Will pay tomorrow', 'Financial difficulty', 'Forgot money', 'Partial payment', 'Other']
  }
};
