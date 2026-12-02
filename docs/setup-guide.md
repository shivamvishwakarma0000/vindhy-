# Google Sheets Setup Guide — Vindhy Clinic Management

Follow these steps to create and connect your clinic's private Google Spreadsheet.

## Step 1: Create Your Central Google Spreadsheet
1. Open [Google Sheets](https://sheets.google.com) while signed into your clinic Google account.
2. Click **Blank spreadsheet**.
3. Rename the spreadsheet to: `Vindhy Clinic Management - Database`.
4. **Keep sharing private** ("Restricted"). Never make this spreadsheet public ("Anyone with the link").

## Step 2: Copy Your Spreadsheet ID
Look at the URL in your browser:
```text
https://docs.google.com/spreadsheets/d/1A2B3C4D5E6F7G8H9I0J_EXAMPLE_ID/edit
```
The **Spreadsheet ID** is the long string between `/d/` and `/edit` (e.g. `1A2B3C4D5E6F7G8H9I0J_EXAMPLE_ID`).
*(You can also paste the entire URL directly into the in-app setup screen — it extracts the ID automatically.)*

## Step 3: Connect the Spreadsheet (Choose Either Option)

### Option A — In-App Setup Screen (Easiest)
1. Open your deployed Apps Script Web App URL.
2. On the **Connect Google Sheets Database** screen, paste your **Spreadsheet ID** (or full Google Sheets URL).
3. Click **Connect & Initialize Database**.
4. The app automatically creates all 10 tabs, formats headers, sets default clinic settings (`INR ₹`, `Asia/Kolkata`), and validates every column.

### Option B — Apps Script Editor + Script Properties
1. Open your Apps Script project (`script.google.com` or `clasp open`).
2. Click **Project Settings** (gear icon on the left).
3. Scroll to **Script Properties** → click **Add script property**:
   - **Property**: `SPREADSHEET_ID`
   - **Value**: `<your_spreadsheet_id>`
4. Click **Save script properties**.
5. Open `Database.gs` in the editor, select `setupDatabase` from the function dropdown at the top, and click **Run**.
6. Approve the Google permissions prompt when asked.

## Step 4: Verify Setup
- Open your Spreadsheet and confirm these tabs exist with navy headers:
  - `Patients`, `Appointments`, `Attendance`, `Payments`, `Charges`, `Patient_Packages`, `Treatment_Records`, `Settings`, `Payment_Allocations`, `Audit_Logs`.
- Running `setupDatabase()` again at any time is **100% safe** — it only adds missing tabs/columns and **never deletes existing patient or financial data**.

## Step 5: Configure Staff Access (Optional)
1. In the app, go to **Settings → Clinic, Payment & Staff Access Settings**.
2. Add receptionist/staff Google email addresses under **Staff Google Emails** (comma-separated).
3. Add doctor/owner emails under **Admin Google Emails**.
4. Click **Save Settings**.
