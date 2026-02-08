# Word Forge

Word Forge is a fully offline, single-page etymology exploration game.

## Run

Option A (no server):
- Open `index.html` directly (works via `file://`).

Option B (local server, optional):
```bash
python3 -m http.server 8000
```
Then open `http://localhost:8000`.

## Notes

- No frameworks, no build step, no CDNs, no external APIs.
- All content is stored locally in `data.js`.
- Progress and personalization are stored in `localStorage`.

