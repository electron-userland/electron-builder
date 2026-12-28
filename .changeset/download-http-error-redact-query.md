---
"builder-util-runtime": patch
---

fix: a download that fails with a status of 400 or above rejects with an `HttpError` carrying `statusCode` and `code: "HTTP_ERROR_<status>"`, and its message names the URL without its query string and hash
