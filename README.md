# Vindhy Clinic Management

**Official Clinic:** VINDHY PHYSIOTHERAPY AND REHAB CENTER  
**Tagline:** *MOVE BETTER • FEEL BETTER • LIVE BETTER*

A lightweight, production-ready internal patient registration, attendance, follow-up, and payment management system built on **HTML5/CSS3/Vanilla JS**, **Google Apps Script**, and **Google Sheets**.

---

## Key Capabilities
- **Patient Registration & Search**: Auto-generated collision-free IDs (`VPH0001`), duplicate phone/name detection, partial case-insensitive search by name, phone, or ID, and optional-phone support.
- **Accurate New vs Existing Classification**: Determined strictly from first actual `Present` attendance (`First_Visit_Date`), never merely from registration date.
- **Daily Attendance & Walk-ins**: `PRESENT` / `ABSENT` / `PENDING` workflow, walk-in registration & search, end-of-day **Close Day**, duplicate attendance guard, and traceable historical corrections.
- **Three Fee Arrangements**:
  - **Per-session**: Auto-charges agreed fee on attendance, supports full/partial payments & unpaid reasons.
  - **Monthly**: Unique `(Patient_ID, Billing_Period)` charge enforcement across repeated visits, supports instalments & adjustments.
  - **Advance & Session Packages**: Monetary advance ledger (deducted only on eligible attended sessions, never on absences) and session-count packages.
- **Follow-up Management**: Today, Tomorrow, Upcoming, Overdue, Missed appointments, No recent visits, and history-preserving rescheduling.
- **Patient Profiles & Treatment Notes**: Complete visit history, treatment records, charges, payment ledger, and CSV summary export.
- **Reports**: Historical date selector on Dashboard, Daily Reports, and Monthly/Date-Range Reports clearly separating Money Collected, Charges Generated, Outstanding Receivables, Advance Deposits, and Refunds (Printable + CSV Export).
- **Security & Backups**: Server-side RBAC (`Admin` / `Staff`), `LockService` concurrency protection, idempotency keys preventing double-submit payments, formula-injection sanitization, Audit Logs, and Google Drive backups with retention.

---

## Architecture

```text
Frontend (Index.html + Styles.html + JavaScript.html)
   │  google.script.run
   ▼
Google Apps Script Backend (src/*.gs)
   │  LockService + RBAC + Decimal-safe Paise Math
   ▼
Private Google Spreadsheet (10 structured tabs) + Google Drive Backups
```

- **GitHub** stores source code, tests, and documentation (never patient data or credentials).
- **Google Apps Script Web App** serves the live clinic application.

---

## Quick Start

1. **Setup Google Sheets**: Follow [docs/setup-guide.md](docs/setup-guide.md).
2. **Deploy Apps Script Web App**: Follow [docs/deployment-guide.md](docs/deployment-guide.md).
3. **Database Schema**: See [docs/database-schema.md](docs/database-schema.md).
4. **Daily Operations**: See [docs/user-guide.md](docs/user-guide.md).

### Running Automated Tests Locally
All 20 core workflows and security/financial edge cases are tested against the actual `src/*.gs` production code using a Node GAS runtime harness (`node >= 20`):

```bash
npm run lint:syntax
npm run test:verbose
```

---

## Project Structure

```text
vindhy-clinic-management/
├── .clasp.json.example
├── .gitignore
├── package.json
├── README.md
├── .github/workflows/ci-deploy.yml
├── docs/
│   ├── setup-guide.md
│   ├── deployment-guide.md
│   ├── database-schema.md
│   └── user-guide.md
├── src/
│   ├── appsscript.json
│   ├── Config.gs
│   ├── Validation.gs
│   ├── Security.gs
│   ├── Database.gs
│   ├── Settings.gs
│   ├── Charges.gs
│   ├── Packages.gs
│   ├── Payments.gs
│   ├── Patients.gs
│   ├── Appointments.gs
│   ├── Attendance.gs
│   ├── Reports.gs
│   ├── Backup.gs
│   ├── Code.gs
│   ├── Index.html
│   ├── Styles.html
│   ├── Components.html
│   └── JavaScript.html
└── tests/
    ├── gas-mock.js
    ├── database-tests.test.js
    ├── attendance-tests.test.js
    ├── payment-tests.test.js
    └── security-report-tests.test.js
```
