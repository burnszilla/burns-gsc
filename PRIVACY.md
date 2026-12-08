# Privacy

burns-gsc runs on your own computer, or on a server you deploy yourself with `burns-gsc serve`. The author does not operate any service for it and receives no data from it.

## What it accesses

- **Google APIs, with your credentials:** the Search Console API (reads, and sitemap submits if you turn writes on), the Web Search Indexing API (only `submit_urls` and `get_url_submission_status`), Google sign-in, Google Drive (only if you turn on Drive storage), and the Google Analytics Data and Admin APIs (read-only, only if you connect GA4).
- **Bing Webmaster Tools API** (`ssl.bing.com`), only if you set a Bing API key: reads, and `bing_submit_urls` if you turn writes on.
- **Chrome UX Report API** (`chromeuxreport.googleapis.com`), only if you set a CrUX API key: it receives the page URLs you check.
- **Your own sites:** before submitting a sitemap, burns-gsc fetches that sitemap URL to check it. It refuses private and local network addresses.
- **GitHub:** only when you run it from a git clone, it checks the public repository for updates every 6 hours (turn off with `BURNS_GSC_UPDATE_CHECK=off`). npm and Claude Desktop installs do not.

## What it stores, and where

All on your computer:

- **Your Bing API key** stays wherever you put it (an environment variable or the extension's secret setting). burns-gsc never writes it to disk or logs.
- **Your Google login** (`~/.config/burns-gsc/credentials.json`, file mode 600), if you sign in. Delete the file to sign out, and revoke access at https://myaccount.google.com/permissions.
- **Audit logs** of write attempts and a URL-inspection quota counter (`~/.burns-gsc/`).
- **Saved history** only if you turn on storage, in a local folder or a Google shared drive you choose.

## Hosted servers you deploy

`burns-gsc serve` stores OAuth client registrations and SHA-256 hashes of access and refresh tokens in its data directory. It keeps no request logs beyond what your hosting provider records. The person who deploys it controls its Google credentials and approves every connection.

## What it sends to anyone else

Nothing. There is no analytics, telemetry, or crash reporting. The AI client you use (for example Claude) sees the tool results you ask for, under that client's own privacy terms.

## Contact

Open an issue at https://github.com/burnszilla/burns-gsc/issues.
