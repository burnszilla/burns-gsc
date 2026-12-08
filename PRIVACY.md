# Privacy

burns-gsc runs on your own computer (or your own server). The author does not operate any service for it and receives no data from it.

## What it accesses

- **Google APIs, with your credentials:** the Search Console API (reads, and sitemap submits if you turn writes on), the Web Search Indexing API (only `submit_urls` and `get_url_submission_status`), Google sign-in, and Google Drive (only if you turn on Drive storage).
- **Your own sites:** before submitting a sitemap, burns-gsc fetches that sitemap URL to check it. It refuses private and local network addresses.
- **GitHub:** only when you run it from a git clone, it checks the public repository for updates every 6 hours (turn off with `BURNS_GSC_UPDATE_CHECK=off`). npm and Claude Desktop installs do not.

## What it stores, and where

All on your computer:

- **Your Google login** (`~/.config/burns-gsc/credentials.json`, file mode 600), if you sign in. Delete the file to sign out, and revoke access at https://myaccount.google.com/permissions.
- **Audit logs** of write attempts and a URL-inspection quota counter (`~/.burns-gsc/`).
- **Saved history** only if you turn on storage, in a local folder or a Google shared drive you choose.

## What it sends to anyone else

Nothing. There is no analytics, telemetry, or crash reporting. The AI client you use (for example Claude) sees the tool results you ask for, under that client's own privacy terms.

## Contact

Open an issue at https://github.com/burnszilla/burns-gsc/issues.
