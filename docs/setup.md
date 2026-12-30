⬅️ [Back to Documentation Homepage](README.md)

---

# Development Setup Guide

## 1. Clone the repository

```bash
git clone https://github.com/andrei-akopian/UofTExplorer.git
cd UofTExplorer
```

## 2. Install dependencies

Install Node dependencies in both the project root and frontend:

```bash
npm install
cd frontend
npm install
cd ..
```

Install Python dependencies:

```bash
python -m pip install -r requirements.txt
```

## 3. Install VS Code extensions

Install the recommended extensions from `.vscode/extensions.json` for automatic code formatting.

## 4. Run locally

Start backend (Flask):

```bash
python -m server.server
```

Start frontend (Vite):

```bash
cd frontend
npm run dev
```

If the backend prints a URL on a port other than `5000`, set
`VITE_API_PROXY_TARGET` to that URL before starting Vite.

Open `/scheduler` in UofTExplorer to use the Scheduler. The standalone Flask
GUI is also available from the repository root:

```bash
python -m schedule_builder.app
```

The interactive CLI can be started with:

```bash
python -m schedule_builder
```

For deployment see [Deploy](./deploy.md).
