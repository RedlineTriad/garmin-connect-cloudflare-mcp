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

The Garmin course request template is adapted from `garminconnect-js`,
copyright 2026 Ivan Ficko, under the MIT License.
MIT License

Copyright (c) 2026 Ivan Ficko

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
