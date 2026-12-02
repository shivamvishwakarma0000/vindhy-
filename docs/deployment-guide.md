# Deployment & GitHub Sync Guide — Vindhy Clinic Management

## Architecture Overview
- **Source Code Repository**: GitHub (stores `src/`, `tests/`, `docs/` — **never** patient data or credentials).
- **Production Runtime**: Google Apps Script Web App (`doGet` → `Index.html` → `google.script.run`).
- **Database**: Private Google Spreadsheet (ID stored in Apps Script `PropertiesService`).

---

## 1. Local Setup & Push to GitHub
```bash
git init
git add .
git commit -m "Initial commit: Vindhy Clinic Management System"
git branch -M main
git remote add origin https://github.com/<your-username>/vindhy-clinic-management.git
git push -u origin main
```

---

## 2. Deploy to Google Apps Script Using `clasp`

### Install & Authenticate `clasp`
```bash
npm install -g @google/clasp
clasp login
```
*(In Google Account → Apps Script Settings at `https://script.google.com/home/usersettings`, turn ON **Google Apps Script API** before running `clasp` commands.)*

### Option A: Create a New Standalone Apps Script Project
```bash
clasp create --type webapp --title "Vindhy Clinic Management" --rootDir src
```
This generates a local `.clasp.json` file (already git-ignored by `.gitignore`).

### Option B: Bind to an Existing Apps Script Project
Copy `.clasp.json.example` to `.clasp.json` and replace `REPLACE_WITH_YOUR_GOOGLE_APPS_SCRIPT_ID` with your project's Script ID:
```bash
cp .clasp.json.example .clasp.json
```

### Push Code to Apps Script
```bash
clasp push
```

---

## 3. Publish as a Web App (Production URL)
1. Open the project in the browser:
   ```bash
   clasp open
   ```
2. Click **Deploy → New deployment**.
3. Click the gear icon next to **Select type** → choose **Web app**.
4. Set:
   - **Description**: `v1.0 Production`
   - **Execute as**: `Me (your clinic Google account)`
   - **Who has access**:
     - Choose **Only myself** if only one clinic Google account will open the app, OR
     - Choose **Anyone with Google account** (and configure `admin_emails` / `staff_emails` in Settings so `Security.gs` restricts access exclusively to your authorized clinic staff!).
     - *(Do NOT choose "Anyone" anonymous without Google sign-in for patient data.)*
5. Click **Deploy** and authorize permissions.
6. Copy the **Web app URL** (`https://script.google.com/macros/s/.../exec`) and bookmark it on clinic computers/tablets.

---

## 4. Updating the Deployed Application
When you make code updates in GitHub:
1. Run tests locally:
   ```bash
   npm test
   ```
2. Push updated files to Apps Script:
   ```bash
   clasp push
   ```
3. In Apps Script Editor, click **Deploy → Manage deployments → Edit (pencil icon) → Version: New version → Deploy**.
   *(Updating the existing deployment keeps the exact same Web App URL!)*

---

## 5. Optional Automated Deployment via GitHub Actions
The included workflow [ci-deploy.yml](file:///Users/college/Desktop/vindhy/.github/workflows/ci-deploy.yml) automatically runs all tests on every push and pull request.
To also enable automatic `clasp push` from GitHub when pushing to `main`:
1. In your GitHub repo, go to **Settings → Secrets and variables → Actions**.
2. Add two repository secrets:
   - `APPS_SCRIPT_ID`: Your Apps Script project's Script ID.
   - `CLASP_CLASPRC`: The JSON contents of your local `~/.clasprc.json` after running `clasp login`.
3. Never paste tokens or Spreadsheet IDs directly into committed code.
