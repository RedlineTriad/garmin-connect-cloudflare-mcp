# Source notices

Garmin Connect is an unofficial integration in this project. Endpoint knowledge, token shapes, and
the SSO/OAuth sequence in `src/garmin-client.ts` were adapted from these MIT-licensed projects:

- `garth`, copyright 2020 Matin Tamizi and contributors:
  https://github.com/matin/garth
- `garmin-connect`, copyright 2020 Oskar Bernberg and contributors:
  https://github.com/Pythe1337N/garmin-connect
- `python-garminconnect`, copyright 2020-2026 Ron Klinkien and contributors, for the current widget
  MFA continuation and code-delivery behavior:
  https://github.com/cyberjunky/python-garminconnect

Each project is distributed under the MIT License. This project reimplements the necessary pieces
with Cloudflare Worker Web APIs and does not include those packages as runtime dependencies.
