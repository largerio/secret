---
"@largerio/secret-sdk": minor
---

With `maxRetries`, every call waits for a busy instance. One that has no room in memory for a request answers `503` `server_busy`, having done nothing of it: the SDK sends the request again after the wait the instance asks for, creates and reads included. After any other failure, these are still never retried.

`retryBackoffMs` gets the error as a second argument, and can return `undefined` to give up.
