# Google Sheets Database Schema — Vindhy Clinic Management

The spreadsheet is the single source of truth. All dates use `Asia/Kolkata` (`YYYY-MM-DD`), all monetary figures are stored with 2-decimal precision (`INR ₹`), and all IDs are generated inside `LockService`.

## Tabs

### 1. `Patients`
- `Patient_ID` (Unique ID, e.g., `VPH0001`)
- `Patient_Name`, `Phone_Number`, `Alternate_Phone`, `Age`, `Date_of_Birth`, `Gender`, `Address`
- `Registration_Date`, `First_Visit_Date` *(blank until first actual Present attendance)*
- `Patient_Status` (`Active` | `Completed` | `Paused` | `Inactive`)
- `Primary_Reason`, `Diagnosis`, `Treatment_Plan`
- `Fee_Type` (`Per-session` | `Monthly` | `Advance/Package`), `Agreed_Fee`
- `Preferred_Frequency`, `Total_Planned_Sessions`, `Next_Followup_Date`, `General_Notes`
- `Created_At`, `Updated_At`

### 2. `Appointments`
- `Appointment_ID` (`APT00001`)
- `Patient_ID` → `Patients.Patient_ID`
- `Appointment_Date`, `Appointment_Type` (`Regular follow-up` | `New patient appointment` | `Walk-in` | `Rescheduled`)
- `Appointment_Status` (`Scheduled` | `Present` | `Absent` | `Cancelled` | `Rescheduled`)
- `Created_At`, `Updated_At`, `Notes`

### 3. `Attendance`
- `Attendance_ID` (`ATT00001`)
- `Patient_ID`, `Appointment_ID`
- `Visit_Date`, `Arrival_Time`, `Attendance_Status` (`Present` | `Absent` | `Pending`)
- `Visit_Type` (`New` on first-ever Present visit, `Existing` thereafter)
- `Session_Number` (sequential completed session count)
- `Session_Notes`, `Followup_Date`, `Created_At`, `Updated_At`, `Corrected_By`, `Correction_Reason`

### 4. `Payments`
- `Transaction_ID` (`TXN000001`)
- `Patient_ID`, `Transaction_Date`, `Transaction_Type` (`Payment` | `Advance Deposit` | `Refund` | `Adjustment`)
- `Amount`, `Payment_Mode` (`Cash` | `UPI` | `Card` | `Bank Transfer` | `Other`)
- `Related_Charge_ID`, `Notes`, `Created_At`, `Recorded_By`, `Correction_Status`, `Idempotency_Key`

### 5. `Charges`
- `Charge_ID` (`CHG00001`)
- `Patient_ID`, `Charge_Date`, `Charge_Type` (`Per-session` | `Monthly` | `Package` | `Other agreed fee`)
- `Related_Attendance_ID`, `Billing_Period` (`YYYY-MM` for Monthly uniqueness), `Description`
- `Gross_Amount`, `Discount`, `Net_Amount`, `Amount_Paid`, `Remaining_Due`, `Charge_Status` (`Paid` | `Partially Paid` | `Due` | `Cancelled`), `Created_At`

### 6. `Patient_Packages`
- `Package_ID` (`PKG00001`)
- `Patient_ID`, `Package_Name`, `Start_Date`, `Expiry_Date`
- `Total_Sessions`, `Sessions_Used`, `Sessions_Remaining`
- `Package_Amount`, `Amount_Paid`, `Balance_Amount`, `Package_Status` (`Active` | `Completed` | `Expired` | `Cancelled`), `Notes`

### 7. `Treatment_Records`
- `Treatment_Record_ID` (`TRT00001`), `Patient_ID`, `Attendance_ID`, `Record_Date`
- `Reason_For_Visit`, `Treatment_Provided`, `Exercise_Notes`, `Progress_Notes`, `Next_Plan`, `Created_At`, `Updated_At`

### 8. `Settings`
- `Setting_Key`, `Setting_Value`, `Setting_Group`, `Description`, `Updated_At`, `Updated_By`

### 9. `Payment_Allocations` *(Traceable Charge Settlement)*
- `Allocation_ID` (`ALC00001`), `Patient_ID`, `Transaction_ID`, `Charge_ID`, `Source_Type` (`Direct Payment` | `Advance Credit` | `Adjustment`), `Amount`, `Created_At`, `Notes`

### 10. `Audit_Logs`
- `Audit_ID` (`AUD000001`), `Timestamp`, `User_Email`, `User_Role`, `Entity_Type`, `Entity_ID`, `Action`, `Details`, `Previous_Value`, `New_Value`
