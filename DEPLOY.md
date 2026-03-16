# Deploy Guide

## Option 1: Render (Recommended)

1. Push this project to GitHub.
2. Go to Render and choose New -> Blueprint.
3. Select your repository.
4. Render will read `render.yaml` and deploy automatically.
5. After deploy, open your public URL.

Health check endpoint used by Render:
- `/health`

## Option 2: Railway

1. Push to GitHub.
2. In Railway, create New Project -> Deploy from GitHub repo.
3. Railway auto-detects Node.js.
4. Start command: `npm start`.

## Local verify before deploy

```bash
npm install
npm start
```

Open:
- `http://localhost:3000`

## Notes

- This app is a server-rendered/static Node + Socket.IO app, so no frontend build step is required.
- Keep both players on the same deployed URL for multiplayer rooms.
