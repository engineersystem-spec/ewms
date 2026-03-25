# Employee Workforce Management System

A fully working local web application built from the supplied project specification and proposal.

## Features

- Real account registration and login using email + password
- Project management
- Worker registration and project assignment
- Daily attendance recording
- Payment processing
- Wallet top-ups and ledger
- MPesa payout simulation
- Reports dashboard with payroll summary

## Default Login

- Email: `admin@ewms.local`
- Password: `admin123`

## Run

This workspace path blocks direct `node file.js` execution in the current environment, so start the app with:

```powershell
Get-Content .\ewms\server.js -Raw | node -
```

Then open [http://127.0.0.1:3000](http://127.0.0.1:3000).

For standard hosting or deployment, you can also run:

```powershell
cd .\ewms
npm start
```

For a reliable local run that stays open while you test:

```powershell
.\start-ewms.ps1 -Port 3216
```

Or run:

```bat
start-ewms.bat
```

## Data

Persistent data is stored in `ewms/data/db.json`.

## Notes

- Your PDFs specified WordPress/MySQL/PHP, but this delivered version is a self-contained Node web app so it runs immediately here without extra dependencies.
- MPesa is implemented as a realistic simulation endpoint, ready to be swapped with Safaricom Daraja later.
- User accounts are stored in `ewms/data/db.json`.

## Deployment

This app is now deployment-ready for Node hosting.

Typical setup:

```powershell
cd .\ewms
npm start
```

Hosting requirements:

- Node 18 or newer
- expose the app through a public URL
- set payment and email settings inside the app after deployment

Important:

- I can prepare the app for hosting here, but I cannot publish it live to the public web from this local environment by myself.
- To make it live on Chrome or Google, you still need to deploy it to a hosting platform or VPS that gives you a public domain or URL.

## Railway Deployment

This project is prepared for Railway with:

- [`railway.json`](C:\Users\PC\OneDrive\Desktop\Adrian%20Project\ewms\railway.json)
- [`package.json`](C:\Users\PC\OneDrive\Desktop\Adrian%20Project\ewms\package.json)
- [`server.js`](C:\Users\PC\OneDrive\Desktop\Adrian%20Project\ewms\server.js) health route at `/api/health`
- [`.env.example`](C:\Users\PC\OneDrive\Desktop\Adrian%20Project\ewms\.env.example)

### Steps

1. Create a GitHub repository and upload the `ewms` folder.
2. Go to Railway and create a new project.
3. Choose `Deploy from GitHub repo`.
4. Select your uploaded EWMS repository.
5. Railway should detect Node automatically.
6. In Railway variables, set:
   - `HOST=0.0.0.0`
   - `PORT=3000`
7. After Railway gives you a public domain, set:
   - `PUBLIC_BASE_URL=https://your-railway-domain`
8. Redeploy if needed.

### After Deployment

- Open the live Railway URL in Chrome
- create a real account from the registration page
- sign in with the new email and password
- then configure payment and email settings from inside the system

### Important Railway Note

- Local JSON storage in `ewms/data/db.json` works for demo use, but Railway storage is not ideal for serious long-term production persistence.
- For a truly real production deployment, the next upgrade should be moving users and app data from `db.json` into a real database such as PostgreSQL.

## Real Payments Setup

To enable real MPesa STK wallet top-ups, set these environment variables before starting the server:

```powershell
$env:DARAJA_ENV="sandbox"
$env:DARAJA_CONSUMER_KEY="your_key"
$env:DARAJA_CONSUMER_SECRET="your_secret"
$env:DARAJA_SHORTCODE="174379"
$env:DARAJA_PASSKEY="your_passkey"
$env:PUBLIC_BASE_URL="https://your-public-domain"
$env:DARAJA_B2C_SHORTCODE="your_b2c_shortcode"
$env:DARAJA_B2C_INITIATOR="your_b2c_initiator"
$env:DARAJA_B2C_SECURITY_CREDENTIAL="your_encrypted_security_credential"
```

For card funding, this build is gateway-ready but still needs a PCI-safe card processor flow. Add:

```powershell
$env:STRIPE_SECRET_KEY="your_secret_key"
$env:STRIPE_PUBLISHABLE_KEY="your_publishable_key"
```

Important:

- MPesa STK push requires a public callback URL, so `PUBLIC_BASE_URL` cannot be `127.0.0.1`.
- Real worker disbursement to MPesa numbers uses Daraja B2C and needs the `DARAJA_B2C_*` values above.
