---
"@largerio/secret-sdk": patch
---

With `maxRetries`, an upload in chunks gets through a connection lost without the instance knowing, such as a change of network. The instance still waits for the rest of the chunk, and answers `409` `chunk_in_flight` to the one sent again: the SDK took that answer for a final refusal, and the whole upload failed. It now sends the chunk again, within `maxRetries`, until the instance has given up on the first one.
