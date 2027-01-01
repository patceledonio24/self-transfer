# self-transfer

Self Transfer sends photos and videos from your iPhones to your own PC, and shows them in a private gallery. Nothing goes through a cloud service.

- Resumable uploads with progress, automatic retries, pause and cancel
- SHA-256 check of every file after it is stored, with no compression
- Duplicate detection by content, for uploads and USB imports
- Separate password-protected libraries for family members
- Gallery by date, with video playback, Live Photos and ZIP downloads

## Guides

- [Set up the Windows PC](docs/windows-setup.md)
- [Send photos from an iPhone](docs/iphone-guide.md)

## Development

Needs Node 22 or later.

```sh
npm install
npm run cli -- create-admin pat
npm run dev
```

Open <http://localhost:5173>. Development files go in `.dev-data`. Previews of HEIC photos and videos need `heif-convert` and `ffmpeg`, which the container includes.

| Command | Purpose |
| --- | --- |
| `npm run typecheck` | Check types |
| `npm test` | Server tests |
| `npm run build && npm run test:e2e` | Browser tests (first run: `npx playwright install chromium webkit`) |

## How it works

- `server/src/library/ingest.ts` is the only way into the library. Uploads and USB imports both go through it.
- `server/src/uploads` handles resumable uploads with the [tus](https://tus.io) protocol.
- `web/src/upload/uploader.ts` hashes, sends and retries files in the browser.
- Originals are stored as `library/<user>/<phone>/<year>/<month>/<name>`. The SQLite database, thumbnails and partial uploads are in the `data` volume.

Not included: deleting, albums, favorites, search and a map.
