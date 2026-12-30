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

To run the standalone Scheduler GUI from the repository root, use:

```bash
python -m schedule_builder.app
```

To run the interactive CLI instead:

```bash
python -m schedule_builder
```

For deployment see [Deploy](./deploy.md).
